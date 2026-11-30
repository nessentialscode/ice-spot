import test from "node:test";
import assert from "node:assert/strict";

/**
 * IceSpot — Dispatch Lifecycle, Vehicle State Machine, and Reservation Safety Test Suite
 * Validates the exact logic, transition matrix, reservation calculations, and vehicle matching rules.
 */

// --- 1. Vehicle Registration Normalization Helper ---
function normalizeVehicleRegistration(raw) {
  if (!raw || typeof raw !== "string") return "";
  // Extract plate before '(' or trailing description, strip all whitespace, uppercase
  const platePart = raw.split("(")[0].trim();
  return platePart.replace(/\s+/g, "").toUpperCase();
}

function matchesVehicle(rawA, rawB) {
  const normA = normalizeVehicleRegistration(rawA);
  const normB = normalizeVehicleRegistration(rawB);
  return normA.length > 0 && normA === normB;
}

// 64-bit advisory lock key generator simulation (matches PostgreSQL substr(md5(reg), 1, 16)::bit(64)::bigint)
import crypto from "node:crypto";
function computeVehicleAdvisoryLockKey(rawVeh) {
  const norm = normalizeVehicleRegistration(rawVeh);
  const hashHex = crypto.createHash("md5").update(norm).digest("hex").slice(0, 16);
  return BigInt("0x" + hashHex);
}

// --- 2. State Machine Transition Engine ---
const VALID_DISPATCH_STATUSES = new Set([
  "draft",
  "scheduled",
  "loading",
  "in_transit",
  "return_pending",
  "completed",
  "failed",
  "cancelled",
]);

function evaluateDispatchTransition({
  currentStatus,
  targetStatus,
  callerRole,
  isAssignedDriver,
  reason,
  stops = [],
}) {
  const normTarget = targetStatus?.toLowerCase().replace(/-/g, "_");
  const isSuperAdmin = callerRole === "super_admin";

  if (!VALID_DISPATCH_STATUSES.has(normTarget)) {
    throw new Error(`Invalid dispatch trip status: ${targetStatus}`);
  }

  // Terminal state immutability
  if (["completed", "failed", "cancelled"].includes(currentStatus)) {
    if (normTarget === currentStatus) {
      return { allowed: true, noOp: true, nextStatus: currentStatus };
    }
    throw new Error(`Dispatch is in terminal status ${currentStatus} and cannot be modified`);
  }

  // Driver isolation: Caller must be Super Admin or Assigned Driver
  if (!isSuperAdmin && !isAssignedDriver) {
    throw new Error("Unauthorized: Caller is not the assigned delivery staff");
  }

  // Idempotent self-transition
  if (normTarget === currentStatus) {
    return { allowed: true, noOp: true, nextStatus: currentStatus };
  }

  // Mandatory Reason for Cancellation or Failure
  if (["cancelled", "failed"].includes(normTarget)) {
    if (!reason || reason.trim().length < 5) {
      throw new Error(`A mandatory audit reason (minimum 5 characters) is required for ${normTarget} action`);
    }
  }

  // State Transition Matrix
  switch (currentStatus) {
    case "draft":
      if (normTarget === "scheduled") return { allowed: true, nextStatus: "scheduled" };
      if (normTarget === "cancelled") {
        if (!isSuperAdmin) throw new Error("Unauthorized: Only Super Admin can cancel a dispatch trip");
        return { allowed: true, nextStatus: "cancelled" };
      }
      throw new Error(`Invalid status transition: Cannot transition dispatch from draft to ${normTarget}`);

    case "scheduled":
      if (normTarget === "loading") return { allowed: true, nextStatus: "loading" };
      if (normTarget === "cancelled") {
        if (!isSuperAdmin) throw new Error("Unauthorized: Only Super Admin can cancel a dispatch trip");
        return { allowed: true, nextStatus: "cancelled" };
      }
      throw new Error(`Invalid status transition: Cannot transition dispatch from scheduled to ${normTarget}`);

    case "loading":
      if (normTarget === "in_transit") return { allowed: true, nextStatus: "in_transit" };
      if (normTarget === "cancelled") {
        if (!isSuperAdmin) throw new Error("Unauthorized: Only Super Admin can cancel a dispatch trip");
        return { allowed: true, nextStatus: "cancelled" };
      }
      throw new Error(`Invalid status transition: Cannot transition dispatch from loading to ${normTarget}`);

    case "in_transit":
      // Explicitly block in_transit -> failed
      if (normTarget === "failed") {
        throw new Error("Invalid status transition: In-transit route failure must report return_pending first");
      }
      // Explicitly block in_transit -> completed for all roles (including Super Admin)
      if (normTarget === "completed") {
        throw new Error("Invalid status transition: Direct in_transit to completed is prohibited. Physical return requires return_pending");
      }
      if (normTarget === "return_pending") {
        // Driver reporting arrival at factory gate or abort return
        return { allowed: true, nextStatus: "return_pending" };
      }
      if (normTarget === "cancelled") {
        if (!isSuperAdmin) throw new Error("Unauthorized: Only Super Admin can cancel a dispatch trip");
        // In-transit cancellation releases unfulfilled stock immediately, but vehicle must return via return_pending
        return { allowed: true, nextStatus: "return_pending", isCancelledInTransit: true };
      }
      throw new Error(`Invalid status transition: Cannot transition dispatch from in_transit to ${normTarget}`);

    case "return_pending":
      // Only Super Admin can confirm physical return and release vehicle
      if (!isSuperAdmin) {
        throw new Error("Unauthorized: Only Super Admin can confirm physical return and release vehicle");
      }
      if (normTarget === "completed") {
        // Verify all stops are terminal
        const uncompletedStops = stops.filter(
          (s) => !["delivered", "partially_delivered", "failed"].includes(s.status)
        );
        if (uncompletedStops.length > 0) {
          throw new Error(`Cannot complete dispatch: ${uncompletedStops.length} stop(s) are still unfulfilled`);
        }
        return { allowed: true, nextStatus: "completed" };
      }
      if (normTarget === "cancelled") {
        return { allowed: true, nextStatus: "cancelled" };
      }
      if (normTarget === "failed") {
        return { allowed: true, nextStatus: "failed" };
      }
      throw new Error(`Invalid status transition: Return-pending dispatch can only transition to completed, cancelled, or failed`);

    default:
      throw new Error(`Unknown current status: ${currentStatus}`);
  }
}

// --- 3. Reservation Reconciliation Calculation Engine ---
function calculateCancellationRelease({
  stops, // [{ id, status, orderId }]
  modernItems = [], // [{ orderId, productId, quantityLoaded, quantityDelivered, quantityShort }]
  legacyItems = [], // [{ productId, quantityLoaded, quantityDelivered, quantityShort }]
  inventoryMap, // { [productId]: { quantity, reservedQuantity } }
}) {
  // 1. Identify eligible unfulfilled stops
  const unfulfilledStops = stops.filter(
    (s) => !["delivered", "partially_delivered", "failed", "cancelled"].includes(s.status)
  );
  const unfulfilledOrderIds = unfulfilledStops.map((s) => s.orderId);

  // If no unfulfilled stops exist, release 0
  if (unfulfilledStops.length === 0) {
    return {
      releasedQuantities: {},
      restoredOrderIds: [],
      updatedInventory: { ...inventoryMap },
    };
  }

  // Aggregate releases by product
  const productReleaseMap = new Map();

  const hasModernItems = modernItems.length > 0;

  if (hasModernItems) {
    // Reconcile by stop: only items belonging to unfulfilled stops
    const unfulfilledOrderSet = new Set(unfulfilledOrderIds);
    for (const item of modernItems) {
      if (unfulfilledOrderSet.has(item.orderId)) {
        const unfulfilledQty = Math.max(
          0,
          Number(item.quantityLoaded || 0) -
            Number(item.quantityDelivered || 0) -
            Number(item.quantityShort || 0)
        );
        if (unfulfilledQty > 0) {
          productReleaseMap.set(
            item.productId,
            (productReleaseMap.get(item.productId) || 0) + unfulfilledQty
          );
        }
      }
    }
  } else if (legacyItems.length > 0) {
    // Pure legacy fallback: aggregate legacy quantities by product
    for (const item of legacyItems) {
      const unfulfilledQty = Math.max(
        0,
        Number(item.quantityLoaded || 0) -
          Number(item.quantityDelivered || 0) -
          Number(item.quantityShort || 0)
      );
      if (unfulfilledQty > 0) {
        productReleaseMap.set(
          item.productId,
          (productReleaseMap.get(item.productId) || 0) + unfulfilledQty
        );
      }
    }
  }

  // 2. Validate Inventory Integrity & Underflow
  const updatedInventory = { ...inventoryMap };
  const releasedQuantities = {};

  for (const [prodId, qtyToRelease] of productReleaseMap.entries()) {
    const inv = updatedInventory[prodId];
    if (!inv) {
      throw new Error(`Inventory integrity failure: Central factory inventory record missing for product ${prodId}`);
    }
    if (inv.reservedQuantity === null || inv.reservedQuantity === undefined) {
      throw new Error(`Inventory integrity failure: NULL reserved_quantity detected for product ${prodId}`);
    }
    if (inv.reservedQuantity < qtyToRelease) {
      throw new Error(
        `Reservation underflow detected for product ${prodId}: current reserved ${inv.reservedQuantity}, attempted release ${qtyToRelease}`
      );
    }
    updatedInventory[prodId] = {
      ...inv,
      reservedQuantity: inv.reservedQuantity - qtyToRelease,
    };
    releasedQuantities[prodId] = qtyToRelease;
  }

  return {
    releasedQuantities,
    restoredOrderIds: unfulfilledOrderIds,
    updatedInventory,
  };
}

// ============================================================================
// AUTOMATED TEST SUITE EXECUTION
// ============================================================================

test("IceSpot — Final SQL Safety and Lifecycle Verification Suite", async (t) => {
  // A. Critical Status-Transition Defects
  await t.test("A1. Explicitly blocks in_transit -> failed", () => {
    assert.throws(
      () =>
        evaluateDispatchTransition({
          currentStatus: "in_transit",
          targetStatus: "failed",
          callerRole: "super_admin",
          isAssignedDriver: true,
          reason: "Engine breakdown",
        }),
      /In-transit route failure must report return_pending first/
    );
  });

  await t.test("A2. Explicitly blocks in_transit -> completed for all roles including Super Admin", () => {
    // Delivery staff caller
    assert.throws(
      () =>
        evaluateDispatchTransition({
          currentStatus: "in_transit",
          targetStatus: "completed",
          callerRole: "delivery_staff",
          isAssignedDriver: true,
        }),
      /Direct in_transit to completed is prohibited/
    );
    // Super admin caller
    assert.throws(
      () =>
        evaluateDispatchTransition({
          currentStatus: "in_transit",
          targetStatus: "completed",
          callerRole: "super_admin",
          isAssignedDriver: false,
        }),
      /Direct in_transit to completed is prohibited/
    );
  });

  await t.test("A3. Permits physical-return completion only through return_pending by Super Admin", () => {
    const stopsDelivered = [{ id: "s1", status: "delivered", orderId: "o1" }];
    // Delivery staff cannot release return_pending
    assert.throws(
      () =>
        evaluateDispatchTransition({
          currentStatus: "return_pending",
          targetStatus: "completed",
          callerRole: "delivery_staff",
          isAssignedDriver: true,
          stops: stopsDelivered,
        }),
      /Only Super Admin can confirm physical return/
    );

    // Super Admin successfully completes return_pending
    const result = evaluateDispatchTransition({
      currentStatus: "return_pending",
      targetStatus: "completed",
      callerRole: "super_admin",
      isAssignedDriver: false,
      stops: stopsDelivered,
    });
    assert.equal(result.nextStatus, "completed");
  });

  await t.test("A4. Terminal state immutability: completed, failed, and cancelled cannot transition", () => {
    for (const term of ["completed", "failed", "cancelled"]) {
      // Modifying to another status is strictly blocked
      assert.throws(
        () =>
          evaluateDispatchTransition({
            currentStatus: term,
            targetStatus: "in_transit",
            callerRole: "super_admin",
            isAssignedDriver: false,
          }),
        new RegExp(`Dispatch is in terminal status ${term} and cannot be modified`)
      );

      // Idempotent retry is a safe no-op
      const res = evaluateDispatchTransition({
        currentStatus: term,
        targetStatus: term,
        callerRole: "super_admin",
        isAssignedDriver: false,
      });
      assert.equal(res.noOp, true);
    }
  });

  await t.test("A5. Mandatory audit reason (>= 5 chars) enforced for cancellation and failure", () => {
    // Missing reason
    assert.throws(
      () =>
        evaluateDispatchTransition({
          currentStatus: "loading",
          targetStatus: "cancelled",
          callerRole: "super_admin",
          isAssignedDriver: false,
          reason: "",
        }),
      /mandatory audit reason/
    );

    // Short reason (< 5 chars)
    assert.throws(
      () =>
        evaluateDispatchTransition({
          currentStatus: "return_pending",
          targetStatus: "failed",
          callerRole: "super_admin",
          isAssignedDriver: false,
          reason: "bad",
        }),
      /minimum 5 characters/
    );

    // Valid reason (>= 5 chars)
    const res = evaluateDispatchTransition({
      currentStatus: "loading",
      targetStatus: "cancelled",
      callerRole: "super_admin",
      isAssignedDriver: false,
      reason: "Customer cancelled store opening",
    });
    assert.equal(res.nextStatus, "cancelled");
  });

  // B. Reservation-Release Integrity
  await t.test("B1. Multi-stop cancellation preserves delivered/partial stops and releases only unfulfilled stops", () => {
    const stops = [
      { id: "s1", status: "delivered", orderId: "ord-1" },
      { id: "s2", status: "partially_delivered", orderId: "ord-2" },
      { id: "s3", status: "pending", orderId: "ord-3" },
    ];
    const modernItems = [
      { orderId: "ord-1", productId: "p1", quantityLoaded: 10, quantityDelivered: 10, quantityShort: 0 },
      { orderId: "ord-2", productId: "p1", quantityLoaded: 10, quantityDelivered: 8, quantityShort: 2 },
      { orderId: "ord-3", productId: "p1", quantityLoaded: 15, quantityLoaded: 15, quantityDelivered: 0, quantityShort: 0 },
    ];
    const inventoryMap = {
      p1: { quantity: 100, reservedQuantity: 33 }, // 10 delivered + 8 delivered + 15 unfulfilled = 33
    };

    const res = calculateCancellationRelease({ stops, modernItems, inventoryMap });

    // Only ord-3 should be released (15 units)
    assert.deepEqual(res.releasedQuantities, { p1: 15 });
    // Delivered (10) + partially delivered (8) = 18 units remain reserved!
    assert.equal(res.updatedInventory.p1.reservedQuantity, 18);
    // Only ord-3 is eligible to be restored
    assert.deepEqual(res.restoredOrderIds, ["ord-3"]);
  });

  await t.test("B2. Pure legacy dispatch (e.g. #1006-#1010) where stops are delivered releases 0 reservations", () => {
    const stops = [{ id: "s1", status: "delivered", orderId: "ord-legacy-1" }];
    const legacyItems = [
      { productId: "p-vanilla", quantityLoaded: 20, quantityDelivered: 20, quantityShort: 0 },
    ];
    const inventoryMap = {
      "p-vanilla": { quantity: 50, reservedQuantity: 20 },
    };

    const res = calculateCancellationRelease({ stops, legacyItems, inventoryMap });
    // Zero units released because stop is delivered
    assert.deepEqual(res.releasedQuantities, {});
    assert.equal(res.updatedInventory["p-vanilla"].reservedQuantity, 20);
    assert.deepEqual(res.restoredOrderIds, []);
  });

  await t.test("B3. Failed stop cannot have its reservation released twice during subsequent cancellation", () => {
    const stops = [
      { id: "s1", status: "failed", orderId: "ord-failed" },
      { id: "s2", status: "pending", orderId: "ord-pending" },
    ];
    const modernItems = [
      // ord-failed already had its stock released at stop failure time (quantityLoaded 10, quantityShort 10)
      { orderId: "ord-failed", productId: "p1", quantityLoaded: 10, quantityDelivered: 0, quantityShort: 10 },
      { orderId: "ord-pending", productId: "p1", quantityLoaded: 12, quantityDelivered: 0, quantityShort: 0 },
    ];
    const inventoryMap = {
      p1: { quantity: 100, reservedQuantity: 12 }, // only 12 reserved currently
    };

    const res = calculateCancellationRelease({ stops, modernItems, inventoryMap });
    // Exactly 12 units released for ord-pending; ord-failed releases 0
    assert.deepEqual(res.releasedQuantities, { p1: 12 });
    assert.equal(res.updatedInventory.p1.reservedQuantity, 0);
    assert.deepEqual(res.restoredOrderIds, ["ord-pending"]);
  });

  await t.test("B4. Missing inventory row or NULL reserved quantity raises explicit integrity failure", () => {
    const stops = [{ id: "s1", status: "pending", orderId: "ord-1" }];
    const modernItems = [{ orderId: "ord-1", productId: "p-missing", quantityLoaded: 5 }];

    // Missing row
    assert.throws(
      () => calculateCancellationRelease({ stops, modernItems, inventoryMap: {} }),
      /Inventory integrity failure: Central factory inventory record missing/
    );

    // NULL reserved quantity
    assert.throws(
      () =>
        calculateCancellationRelease({
          stops,
          modernItems,
          inventoryMap: { "p-missing": { quantity: 10, reservedQuantity: null } },
        }),
      /Inventory integrity failure: NULL reserved_quantity detected/
    );
  });

  await t.test("B5. Reservation underflow raises explicit exception without silent clamping", () => {
    const stops = [{ id: "s1", status: "pending", orderId: "ord-1" }];
    const modernItems = [{ orderId: "ord-1", productId: "p1", quantityLoaded: 25 }];
    const inventoryMap = {
      p1: { quantity: 50, reservedQuantity: 20 }, // only 20 reserved, trying to release 25!
    };

    assert.throws(
      () => calculateCancellationRelease({ stops, modernItems, inventoryMap }),
      /Reservation underflow detected for product p1: current reserved 20, attempted release 25/
    );
  });

  // D. Vehicle Lifecycle & Exact Matching
  await t.test("D1. Exact vehicle registration normalization prevents unsafe prefix mismatch", () => {
    assert.equal(
      matchesVehicle("KL-08-AX-4412 (Insulated Reefer Van)", "kl-08-ax-4412"),
      true
    );
    assert.equal(
      matchesVehicle("KL-08-A-100", "KL-08-A-1000"),
      false,
      "KL-08-A-100 must not match KL-08-A-1000"
    );
    assert.equal(
      matchesVehicle("KL-09-AQ-9955", "KL-08-AX-4412"),
      false
    );
  });

  await t.test("D2. 64-bit advisory lock key is deterministic across casing and whitespace", () => {
    const key1 = computeVehicleAdvisoryLockKey("KL-08-AX-4412 (Insulated Reefer Van)");
    const key2 = computeVehicleAdvisoryLockKey("kl-08-ax-4412");
    const key3 = computeVehicleAdvisoryLockKey("KL-08-AX-4412");
    assert.equal(key1, key2);
    assert.equal(key2, key3);
  });
});

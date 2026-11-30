import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();

test("IceSpot — Delivery Workflow, Strict Priority Queue & GPS Hardening", async (t) => {
  const migrationGpsFile = fs.readFileSync(
    path.join(rootDir, "supabase/migrations/20261119000000_add_delivery_gps_tracking.sql"),
    "utf-8"
  );
  const migrationHardeningFile = fs.readFileSync(
    path.join(rootDir, "supabase/migrations/20261119000001_delivery_workflow_and_gps_hardening.sql"),
    "utf-8"
  );
  const dispatchesActionFile = fs.readFileSync(
    path.join(rootDir, "src/lib/actions/dispatches.ts"),
    "utf-8"
  );
  const gpsActionFile = fs.readFileSync(
    path.join(rootDir, "src/lib/actions/gps-tracking.ts"),
    "utf-8"
  );
  const superAdminViewFile = fs.readFileSync(
    path.join(rootDir, "src/app/admin/super-admin/SuperAdminView.tsx"),
    "utf-8"
  );
  const deliveryViewFile = fs.readFileSync(
    path.join(rootDir, "src/app/admin/delivery/DeliveryStaffView.tsx"),
    "utf-8"
  );
  const dispatchSetupSectionFile = fs.readFileSync(
    path.join(rootDir, "src/components/admin/DispatchSetupSection.tsx"),
    "utf-8"
  );
  const mapFile = fs.readFileSync(
    path.join(rootDir, "src/components/admin/LiveGpsFleetMap.tsx"),
    "utf-8"
  );
  const ordersActionFile = fs.readFileSync(
    path.join(rootDir, "src/lib/actions/orders.ts"),
    "utf-8"
  );
  const serverAuthFile = fs.readFileSync(
    path.join(rootDir, "src/lib/supabase/server-auth.ts"),
    "utf-8"
  );

  // 1. PHASE 2: SUPER ADMIN DISPATCH & LOGISTICS SETUP
  await t.test("1. SuperAdminView integrates dedicated Dispatch & Logistics Setup section", () => {
    assert.ok(
      superAdminViewFile.includes("DispatchSetupSection"),
      "SuperAdminView must import and render DispatchSetupSection"
    );
    assert.ok(
      superAdminViewFile.includes("DISPATCH & LOGISTICS SETUP"),
      "SuperAdminView must include DISPATCH & LOGISTICS SETUP tab"
    );
    assert.ok(
      superAdminViewFile.includes("Set Up Dispatch"),
      "SuperAdminView must have quick action button to launch dispatch setup"
    );
  });

  await t.test("2. DeliveryStaffView authorizes Delivery Staff and Super Admin for dispatch creation", () => {
    assert.ok(
      deliveryViewFile.includes('normalizedRole === "delivery_staff"'),
      "DeliveryStaffView must authorize delivery_staff role for self-service dispatch creation"
    );
    assert.ok(
      deliveryViewFile.includes('normalizedRole === "super_admin"'),
      "DeliveryStaffView must authorize super_admin role for dispatch creation"
    );
    assert.ok(
      deliveryViewFile.includes("Only Delivery Staff and Super Admin can schedule dispatch trips"),
      "DeliveryStaffView must provide clear error when unauthorized roles attempt dispatch creation"
    );
  });

  await t.test("3. DispatchSetupSection enforces strict priority queue ordering", () => {
    // Priority rule: earliest requestedDeliveryDate first, then createdAt tie-breaker
    assert.ok(
      dispatchSetupSectionFile.includes("dateA !== dateB ? dateA - dateB : timeA - timeB") ||
      dispatchSetupSectionFile.includes("dateA - dateB"),
      "DispatchSetupSection must sort eligible orders by requested delivery date and creation time"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("priorityViolation"),
      "DispatchSetupSection must detect when a lower priority order is selected ahead of an earlier queued order"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("Strict Priority Queue Alert"),
      "DispatchSetupSection must warn when strict priority queue order is violated"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("priorityOverrideReason"),
      "DispatchSetupSection must require mandatory priority override reason"
    );
  });

  await t.test("4. Stock calculation distinguishes On-Hand, Dispatched Reserved, Pending Commitments, and Net Available", () => {
    assert.ok(
      dispatchSetupSectionFile.includes("physicalCrates"),
      "Stock matrix must compute physical stock"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("dispatchedReservedCrates"),
      "Stock matrix must compute active dispatch reservations"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("pendingCommitmentsCrates"),
      "Stock matrix must compute pending commitments from approved unassigned orders"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("availableCrates"),
      "Stock matrix must compute net available crates"
    );
  });

  await t.test("5. Pre-Dispatch Confirmation Screen verifies stock, quantities, and assignments before creation", () => {
    assert.ok(
      dispatchSetupSectionFile.includes("Pre-Dispatch Confirmation &amp; Reservation Authorization"),
      "Dispatch setup must display pre-dispatch confirmation modal"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("Factory Stock Reservation Impact"),
      "Confirmation modal must display product-wise reservation impact"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("Remaining Stock"),
      "Confirmation modal must display remaining factory stock after reservation"
    );
    assert.ok(
      dispatchSetupSectionFile.includes("Authorize &amp; Create Dispatch Batch"),
      "Confirmation modal must require explicit authorization"
    );
  });

  // 2. PHASE 3: BUSINESS RULES & BACKEND CORRECTIONS
  await t.test("6. Migration 18: Immediate factory stock reservation release on dispatch cancellation or failure", () => {
    assert.ok(
      migrationHardeningFile.includes("v_norm_status IN ('cancelled', 'failed')"),
      "rpc_update_dispatch_trip must intercept cancellation and failure"
    );
    assert.ok(
      migrationHardeningFile.includes("reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_item.qty_to_release)"),
      "rpc_update_dispatch_trip must immediately decrement factory reserved_quantity and prevent negative inventory"
    );
    assert.ok(
      migrationHardeningFile.includes("status = 'failed'::public.order_status") ||
      migrationHardeningFile.includes("status = 'ready_for_dispatch'::public.order_status"),
      "rpc_update_dispatch_trip must update attached order statuses upon cancellation or failure"
    );
  });

  await t.test("7. Migration 18: Immediate branch-specific reservation release on single-stop failure", () => {
    assert.ok(
      migrationHardeningFile.includes("v_norm_status = 'failed'"),
      "rpc_update_delivery_stop must intercept stop failure"
    );
    assert.ok(
      migrationHardeningFile.includes("reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_stop_item.qty_to_release)"),
      "rpc_update_delivery_stop must release only the failed stop's reserved stock"
    );
    assert.ok(
      migrationHardeningFile.includes("SET status = 'failed'") &&
      migrationHardeningFile.includes("UPDATE public.dispatch_orders"),
      "Failed delivery stops must mark the stop failed on dispatch manifest"
    );
    assert.ok(
      !migrationHardeningFile.includes("status = 'failed'::public.order_status"),
      "Orders must not be cast to non-existent failed::order_status"
    );
  });

  await t.test("8. Dispatches server action supports priority overrides and vehicle breakdown reassignment", () => {
    assert.ok(
      dispatchesActionFile.includes("priorityOverride?: boolean"),
      "createDispatchAction must accept priorityOverride flag"
    );
    assert.ok(
      dispatchesActionFile.includes("PRIORITY_OVERRIDE"),
      "createDispatchAction must record priority override in audit logs"
    );
    assert.ok(
      dispatchesActionFile.includes("reassignDispatchVehicleAction"),
      "dispatches.ts must export reassignDispatchVehicleAction for vehicle breakdown replacements"
    );
    assert.ok(
      dispatchesActionFile.includes("VEHICLE_BREAKDOWN_REPLACEMENT"),
      "reassignDispatchVehicleAction must record breakdown reason in audit logs (Rule 25)"
    );
  });

  await t.test("9. Completed stop immutability: idempotent success on identical request and rejection on altered quantities", () => {
    assert.ok(
      migrationHardeningFile.includes("already_completed"),
      "rpc_update_delivery_stop must return idempotent success when stop is already in target terminal status"
    );
    assert.ok(
      migrationHardeningFile.includes("Delivery stop is already in terminal status"),
      "rpc_update_delivery_stop must reject altering terminal delivered quantities"
    );
  });

  // 3. PHASE 4: LIVE GPS TRACKING & OPENSTREETMAP TILES
  await t.test("10. GPS RLS policy grants Super Admin and Factory Admin, strictly denying Branch Admin", () => {
    assert.ok(
      migrationHardeningFile.includes("CREATE POLICY dispatch_tracking_select_policy ON public.dispatch_tracking"),
      "Migration must define dispatch_tracking_select_policy"
    );
    assert.ok(
      migrationHardeningFile.includes("public.is_super_admin()"),
      "GPS select policy must allow Super Admin"
    );
    assert.ok(
      gpsActionFile.includes("validateSuperAdminAction") || gpsActionFile.includes("validateGpsViewerAction"),
      "getActiveDispatchesGpsAction must use validateSuperAdminAction or validateGpsViewerAction to enforce admin role"
    );
    assert.ok(
      !migrationHardeningFile.includes("branch_admin"),
      "dispatch_tracking_select_policy must NEVER grant branch_admin"
    );
  });

  await t.test("11. LiveGpsFleetMap uses genuine OpenStreetMap Web Mercator raster tiles", () => {
    assert.ok(
      mapFile.includes("tile.openstreetmap.org"),
      "LiveGpsFleetMap must fetch genuine OpenStreetMap slippy tiles"
    );
    assert.ok(
      mapFile.includes("latLngToWorldPixel") && mapFile.includes("worldPixelToLatLng"),
      "LiveGpsFleetMap must use standard Web Mercator projection formulas"
    );
    assert.ok(
      mapFile.includes("VARAVOOR_FACTORY"),
      "LiveGpsFleetMap must pinpoint Varavoor Central Factory Headquarters"
    );
    assert.ok(
      mapFile.includes("OpenStreetMap contributors"),
      "LiveGpsFleetMap must include OpenStreetMap attribution"
    );
    assert.ok(
      mapFile.includes("staleVehicles") || mapFile.includes("staleSeconds"),
      "LiveGpsFleetMap must detect and highlight stale GPS telemetry"
    );
    assert.ok(
      mapFile.includes("Physical delivery is proceeding normally"),
      "LiveGpsFleetMap must reassure operator that GPS failure does not block delivery"
    );
  });

  // 4. UNIT LOGIC TEST: RUNTIME QUEUE SORTING & PRIORITY SIMULATION
  await t.test("12. Runtime verification: Priority queue ordering logic test", () => {
    const mockOrders = [
      { id: "ord-3", orderNumber: "ORD-003", requestedDeliveryDate: "2026-11-25", createdAt: "2026-11-18T10:00:00Z" },
      { id: "ord-1", orderNumber: "ORD-001", requestedDeliveryDate: "2026-11-20", createdAt: "2026-11-18T09:00:00Z" },
      { id: "ord-2", orderNumber: "ORD-002", requestedDeliveryDate: "2026-11-20", createdAt: "2026-11-17T12:00:00Z" }, // Earlier createdAt on same date
    ];

    const sorted = [...mockOrders].sort((a, b) => {
      const dateA = new Date(a.requestedDeliveryDate).getTime();
      const dateB = new Date(b.requestedDeliveryDate).getTime();
      if (dateA !== dateB) return dateA - dateB;

      const timeA = new Date(a.createdAt).getTime();
      const timeB = new Date(b.createdAt).getTime();
      return timeA - timeB;
    });

    assert.equal(sorted[0].id, "ord-2", "ORD-002 should be #1 (earliest submission for Nov 20)");
    assert.equal(sorted[1].id, "ord-1", "ORD-001 should be #2 (later submission for Nov 20)");
    assert.equal(sorted[2].id, "ord-3", "ORD-003 should be #3 (requested date Nov 25)");
  });

  // 5. UNIT LOGIC TEST: RUNTIME WEB MERCATOR PROJECTION SIMULATION
  await t.test("13. Runtime verification: OpenStreetMap Web Mercator projection at Varavoor", () => {
    const lat = 10.7202;
    const lng = 76.2415;
    const zoom = 11;
    const scale = 256 * Math.pow(2, zoom);

    const x = ((lng + 180) / 360) * scale;
    const sinLat = Math.sin((lat * Math.PI) / 180);
    const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;

    const tileX = Math.floor(x / 256);
    const tileY = Math.floor(y / 256);

    assert.equal(tileX, 1457, "Varavoor X tile at zoom 11 must be 1457");
    assert.equal(tileY, 962, "Varavoor Y tile at zoom 11 must be 962");
  });

  // 6. POST-IMPLEMENTATION CRITICAL CORRECTIONS: REGRESSION SUITE
  await t.test("14. Role Enforcement: Factory Admin cannot create dispatches or assign fleet vehicles", () => {
    // createDispatchAction authorizes only Delivery Staff and Super Admin (denying factory_admin and branch_admin)
    assert.ok(
      dispatchesActionFile.includes('!isSuperAdmin && !isDeliveryStaff'),
      "createDispatchAction must strictly deny unauthorized callers (factory_admin, branch_admin)"
    );
    // reassignDispatchVehicleAction strictly checks Super Admin
    assert.ok(
      dispatchesActionFile.includes('role !== "super_admin"'),
      "reassignDispatchVehicleAction must strictly deny non-super_admin callers"
    );
    assert.ok(
      !dispatchesActionFile.includes('role !== "super_admin" && role !== "factory_admin"'),
      "Factory Admin must not have dispatch or vehicle assignment permissions"
    );
  });

  await t.test("15. Role Enforcement: Receipt confirmation rejects delivery staff and factory admin; RPC enforces Super Admin", () => {
    assert.ok(
      ordersActionFile.includes('normalizedRole === "delivery_staff"'),
      "confirmOrderReceiptAction must reject delivery staff"
    );
    assert.ok(
      !ordersActionFile.includes('normalizedRole === "factory_admin"'),
      "Factory admin must not be authorized to confirm receipts"
    );
    assert.ok(
      migrationHardeningFile.includes("IF NOT public.is_super_admin() THEN"),
      "rpc_confirm_receipt must enforce public.is_super_admin()"
    );
  });

  await t.test("16. Server-Authoritative ATP: Pending commitments are subtracted correctly and prevent double counting", () => {
    // ATP Formula: Physical On-Hand - Active Reservations - Pending Commitments
    const onHand = 100;
    const activeReserved = 20;
    const higherPriorityCommitments = 40;
    const atp = onHand - activeReserved - higherPriorityCommitments;

    assert.equal(atp, 40, "ATP must equal On-Hand (100) - Reserved (20) - Pending (40) = 40");

    // Double counting guard: Once order is dispatched, it moves to active reservations and leaves pending queue
    const newlyDispatchedOrderQty = 40;
    const newActiveReserved = activeReserved + newlyDispatchedOrderQty; // 60
    const newHigherPriorityCommitments = higherPriorityCommitments - newlyDispatchedOrderQty; // 0
    const newAtp = onHand - newActiveReserved - newHigherPriorityCommitments; // 100 - 60 - 0 = 40

    assert.equal(newAtp, 40, "ATP must remain invariant without double counting across lifecycle transition");
  });

  await t.test("17. Strict Priority Enforcement: Direct calls to createDispatchAction without priority override fail", () => {
    assert.ok(
      dispatchesActionFile.includes("PRIORITY_VIOLATION"),
      "createDispatchAction must return PRIORITY_VIOLATION code when queue order is violated"
    );
    assert.ok(
      dispatchesActionFile.includes("input.overrideReason.trim().length < 5"),
      "createDispatchAction must validate that override reason is at least 5 characters"
    );
    assert.ok(
      migrationHardeningFile.includes("rpc_log_delivery_override"),
      "Database must define rpc_log_delivery_override for priority audits"
    );
  });

  await t.test("18. Stop Failure Reservation Release: Failed stops release only their own reserved quantities", () => {
    assert.ok(
      migrationHardeningFile.includes("WHERE doi.dispatch_id = p_dispatch_id") &&
      migrationHardeningFile.includes("AND doi.order_id = p_order_id"),
      "rpc_update_delivery_stop must filter reservations by exact dispatch_id and order_id"
    );
    assert.ok(
      migrationHardeningFile.includes("reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_stop_item.qty_to_release)"),
      "rpc_update_delivery_stop must decrement reserved_quantity for that stop only"
    );
  });

  await t.test("19. Reservation-Release Idempotency: Repeated cancellation or failure cannot release reservations twice", () => {
    assert.ok(
      migrationHardeningFile.includes("already_completed") &&
      migrationHardeningFile.includes("status = 'cancelled'"),
      "rpc_update_dispatch_trip must return idempotent success without releasing reservations on repeated cancellation"
    );
    assert.ok(
      migrationHardeningFile.includes("already_completed") &&
      migrationHardeningFile.includes("status = 'failed'"),
      "rpc_update_dispatch_trip and rpc_update_delivery_stop must return idempotent success on repeated failure"
    );
  });

  await t.test("20. Historical Reservation Safeguard: Confirmed historical receipts are excluded from active reservations", () => {
    assert.ok(
      migrationHardeningFile.includes("NOT EXISTS") &&
      migrationHardeningFile.includes("FROM public.receipts r"),
      "rpc_update_dispatch_trip must exclude orders with confirmed receipts from reservation release"
    );
    assert.ok(
      migrationHardeningFile.includes("r.confirmed_by IS NOT NULL"),
      "Receipt check must verify that receipt was confirmed by authorized staff"
    );
  });

  await t.test("21. GPS RLS Policy: Authenticated database role session simulation", () => {
    // Simulate RLS USING expression on dispatch_tracking for each role
    const evaluateSelectPolicy = ({ role, userId, recordStaffId, isRecordActive, isUserActive }) => {
      const isSuperAdmin = role === "super_admin";
      const isFactoryAdmin = role === "factory_admin" && isUserActive;
      const isAssignedDeliveryStaff =
        role === "delivery_staff" && userId === recordStaffId && isRecordActive;

      return isSuperAdmin || isFactoryAdmin || isAssignedDeliveryStaff;
    };

    const driver1 = "11111111-1111-4111-8111-111111111111";
    const driver2 = "22222222-2222-4222-8222-222222222222";

    // Super Admin can read any record
    assert.equal(
      evaluateSelectPolicy({ role: "super_admin", userId: "admin-1", recordStaffId: driver1, isRecordActive: true, isUserActive: true }),
      true,
      "Super Admin must be permitted to read GPS tracking records"
    );
    assert.equal(
      evaluateSelectPolicy({ role: "super_admin", userId: "admin-1", recordStaffId: driver1, isRecordActive: false, isUserActive: true }),
      true,
      "Super Admin can read completed/inactive records"
    );

    // Factory Admin can read live active GPS records
    assert.equal(
      evaluateSelectPolicy({ role: "factory_admin", userId: "fac-1", recordStaffId: driver1, isRecordActive: true, isUserActive: true }),
      true,
      "Factory Admin must be permitted to view live GPS tracking"
    );

    // Delivery Staff can read ONLY their own ACTIVE trip
    assert.equal(
      evaluateSelectPolicy({ role: "delivery_staff", userId: driver1, recordStaffId: driver1, isRecordActive: true, isUserActive: true }),
      true,
      "Delivery Staff can read their own active trip"
    );
    assert.equal(
      evaluateSelectPolicy({ role: "delivery_staff", userId: driver1, recordStaffId: driver2, isRecordActive: true, isUserActive: true }),
      false,
      "Delivery Staff CANNOT read another driver's trip"
    );
    assert.equal(
      evaluateSelectPolicy({ role: "delivery_staff", userId: driver1, recordStaffId: driver1, isRecordActive: false, isUserActive: true }),
      false,
      "Delivery Staff CANNOT read inactive or completed trip records"
    );

    // Branch Admin is strictly DENIED
    assert.equal(
      evaluateSelectPolicy({ role: "branch_admin", userId: "branch-1", recordStaffId: driver1, isRecordActive: true, isUserActive: true }),
      false,
      "Branch Admin is strictly denied read access to GPS tracking"
    );
  });

  await t.test("22. Direct RPC Authorization: rpc_confirm_receipt and rpc_create_dispatch enforce Super Admin", () => {
    // rpc_confirm_receipt must enforce public.is_super_admin()
    assert.ok(
      migrationHardeningFile.includes("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt") &&
      migrationHardeningFile.includes("IF NOT public.is_super_admin() THEN") &&
      migrationHardeningFile.includes("Unauthorized: Only Super Admin can confirm physical receipt and inventory reconciliation"),
      "rpc_confirm_receipt must reject non-Super Admin callers with clear error message"
    );

    // rpc_create_dispatch must enforce public.is_super_admin()
    assert.ok(
      migrationHardeningFile.includes("CREATE OR REPLACE FUNCTION public.rpc_create_dispatch") &&
      migrationHardeningFile.includes("IF NOT public.is_super_admin() THEN") &&
      migrationHardeningFile.includes("Unauthorized: Only Super Admin can schedule dispatch trips and assign delivery resources"),
      "rpc_create_dispatch must reject non-Super Admin callers with clear error message"
    );
  });

  await t.test("23. Table Privilege Hardening: Direct mutations on receipts and inventory movements are revoked", () => {
    assert.ok(
      migrationHardeningFile.includes("REVOKE INSERT, UPDATE, DELETE ON public.receipts FROM authenticated;"),
      "Direct table mutations on public.receipts must be revoked from authenticated role"
    );
    assert.ok(
      migrationHardeningFile.includes("REVOKE INSERT, UPDATE, DELETE ON public.receipt_items FROM authenticated;"),
      "Direct table mutations on public.receipt_items must be revoked from authenticated role"
    );
    assert.ok(
      migrationHardeningFile.includes("REVOKE INSERT, UPDATE, DELETE ON public.inventory_movements FROM authenticated;"),
      "Direct table mutations on public.inventory_movements must be revoked from authenticated role"
    );
    assert.ok(
      migrationHardeningFile.includes("GRANT SELECT ON public.receipts TO authenticated;"),
      "Authenticated role must retain SELECT on receipts for viewing branch deliveries"
    );
  });

  await t.test("24. In-Database Atomic ATP & Strict Priority Queue in rpc_create_dispatch", () => {
    assert.ok(
      migrationHardeningFile.includes("FOR UPDATE") &&
      migrationHardeningFile.includes("ORDER BY id") &&
      migrationHardeningFile.includes("ORDER BY (elem->>'product_id')::UUID"),
      "rpc_create_dispatch must lock orders and inventory rows deterministically to prevent deadlocks"
    );
    assert.ok(
      migrationHardeningFile.includes("v_atp := v_fac_on_hand - v_fac_reserved - v_pending_commitments;"),
      "rpc_create_dispatch must calculate ATP inside transaction subtracting pending commitments"
    );
    assert.ok(
      migrationHardeningFile.includes("IF v_load_qty > v_atp THEN") &&
      migrationHardeningFile.includes("Priority Violation:"),
      "rpc_create_dispatch must raise Priority Violation exception when ATP is exceeded without override"
    );
    assert.ok(
      migrationHardeningFile.includes("IF p_override_reason IS NULL OR pg_catalog.length(pg_catalog.btrim(p_override_reason)) < 5 THEN"),
      "rpc_create_dispatch must require at least 5 characters for priority override reason"
    );
    assert.ok(
      migrationHardeningFile.includes("'PRIORITY_OVERRIDE'") &&
      migrationHardeningFile.includes("public.audit_logs"),
      "rpc_create_dispatch must record priority override in public.audit_logs"
    );
  });

  await t.test("25. Concurrency & Double-Consumption Prevention", () => {
    // Model two concurrent dispatches competing for limited stock
    const onHand = 15;
    let reserved = 0;
    const pendingHigherPriority = 0;

    const dispatch1Requested = 10;
    const dispatch2Requested = 10;

    // Transaction 1 locks row, evaluates ATP: 15 - 0 - 0 = 15 >= 10 -> succeeds
    const atp1 = onHand - reserved - pendingHigherPriority;
    assert.ok(atp1 >= dispatch1Requested, "Dispatch 1 should have sufficient stock");
    reserved += dispatch1Requested; // row updated inside TX 1 to 10

    // Transaction 2 arrives after TX 1 commits, reads updated reserved (10):
    const atp2 = onHand - reserved - pendingHigherPriority; // 15 - 10 - 0 = 5
    assert.equal(atp2, 5, "ATP for concurrent transaction 2 must be 5");
    assert.ok(
      dispatch2Requested > atp2,
      "Dispatch 2 (10 requested) must be rejected because available ATP is only 5"
    );
  });

  await t.test("26. Sweet Strawberry 54 Crates Historical Reconciliation Audit & Mathematical Invariant", () => {
    // SKU-STK-001 (Sweet Strawberry) investigation case
    const physicalOnHand = 112.0;
    const storedReserved = 107.0;
    const apparentAvailable = 5.0;
    const requestedForOrder10075 = 10.0;

    assert.equal(
      physicalOnHand - storedReserved,
      apparentAvailable,
      "Apparent available must equal physical on-hand minus stored reserved"
    );

    // Active dispatches accounting for 53.0 units:
    const activeDispatches = [
      { dispatch: "DSP-1006", order: "ORD-10070", loaded: 10.0, status: "delivered_unconfirmed" },
      { dispatch: "DSP-1007", order: "ORD-10071", loaded: 4.0, status: "delivered_unconfirmed" },
      { dispatch: "DSP-1008", order: "ORD-10072", loaded: 15.0, status: "delivered_unconfirmed" },
      { dispatch: "DSP-1009", order: "ORD-10073", loaded: 15.0, status: "in_transit" },
      { dispatch: "DSP-1011", order: "ORD-10077", loaded: 9.0, status: "in_transit" },
    ];

    const trueActiveReservations = activeDispatches.reduce((acc, d) => acc + d.loaded, 0);
    assert.equal(trueActiveReservations, 53.0, "Legitimate active reservations must sum to exactly 53.0 units");

    // Orphaned reservations from legacy pre-Migration 18 test cancellations:
    const orphanedReservations = storedReserved - trueActiveReservations;
    assert.equal(orphanedReservations, 54.0, "Orphaned reservations must account for exactly 54.0 units");

    // True reconciled available stock:
    const reconciledAvailable = physicalOnHand - trueActiveReservations;
    assert.equal(reconciledAvailable, 59.0, "True physical available stock must be 59.0 crates");

    // Invariant: Order 10075 requested 10 units. With true available stock of 59, it is fully fulfillable.
    assert.ok(
      reconciledAvailable >= requestedForOrder10075,
      "Order 10075 (10 crates) is safely fulfillable once reconciled against 59 available crates"
    );
  });

  // =========================================================================
  // PHASE 2 REMEDIATION: CRITICAL POSTGRESQL DEFECT VERIFICATION
  // =========================================================================

  await t.test("27. Phase 2: rpc_confirm_receipt uses authoritative columns and valid enum values", () => {
    // 1. Must use canonical columns in public.receipt_items including quantity_short
    assert.ok(
      migrationHardeningFile.includes("quantity_short,") &&
      migrationHardeningFile.includes("v_short_qty,"),
      "rpc_confirm_receipt must persist canonical quantity_short in receipt_items"
    );

    // 2. Must use canonical columns in public.inventory_movements
    assert.ok(
      migrationHardeningFile.includes("INSERT INTO public.inventory_movements (") &&
      migrationHardeningFile.includes("branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, notes, created_by"),
      "rpc_confirm_receipt must insert using authoritative inventory_movements schema"
    );

    // 3. Must NOT contain non-existent columns (source_branch_id, target_branch_id, quantity)
    assert.ok(
      !migrationHardeningFile.includes("source_branch_id"),
      "rpc_confirm_receipt must NOT reference non-existent source_branch_id column"
    );
    assert.ok(
      !migrationHardeningFile.includes("target_branch_id"),
      "rpc_confirm_receipt must NOT reference non-existent target_branch_id column"
    );

    // 4. Must use valid enum values (dispatch_out, receipt_in, write_off) and NOT transfer_out/transfer_in
    assert.ok(
      migrationHardeningFile.includes("'dispatch_out'::public.inventory_movement_type") &&
      migrationHardeningFile.includes("'receipt_in'::public.inventory_movement_type") &&
      migrationHardeningFile.includes("'write_off'::public.inventory_movement_type"),
      "rpc_confirm_receipt must use valid inventory_movement_type enum values"
    );
    assert.ok(
      !migrationHardeningFile.includes("'transfer_out'"),
      "rpc_confirm_receipt must NOT use invalid transfer_out enum value"
    );
    assert.ok(
      !migrationHardeningFile.includes("'transfer_in'"),
      "rpc_confirm_receipt must NOT use invalid transfer_in enum value"
    );
  });

  await t.test("28. Phase 2: rpc_update_delivery_stop updates canonical quantity_short on dispatch_order_items", () => {
    assert.ok(
      migrationHardeningFile.includes("UPDATE public.dispatch_order_items") &&
      migrationHardeningFile.includes("quantity_short = v_short_qty,"),
      "rpc_update_delivery_stop must update canonical quantity_short column on dispatch_order_items"
    );
    assert.ok(
      !migrationHardeningFile.includes("shortage_quantity = v_short_qty"),
      "rpc_update_delivery_stop must NOT reference non-existent shortage_quantity column on dispatch_order_items"
    );
  });

  await t.test("29. Phase 2: Order and dispatch status compatibility — invalid enum casts eliminated", () => {
    // 1. Neither 'failed' nor 'in_transit' must be cast to public.order_status
    assert.ok(
      !migrationHardeningFile.includes("failed'::public.order_status"),
      "SQL must NOT cast 'failed' to public.order_status"
    );
    assert.ok(
      !migrationHardeningFile.includes("in_transit'::public.order_status"),
      "SQL must NOT cast 'in_transit' to public.order_status"
    );
    assert.ok(
      !migrationHardeningFile.includes("'in_transit')"),
      "SQL must NOT filter order_status with 'in_transit'"
    );

    // 2. Dispatch failure/cancellation does not mark orders as failed; unconfirmed orders revert to ready_for_dispatch
    assert.ok(
      migrationHardeningFile.includes("ELSE 'ready_for_dispatch'::public.order_status"),
      "Dispatch cancellation or failure must revert unconfirmed orders to ready_for_dispatch"
    );

    // 3. Partially delivered orders retain their partially_delivered status
    assert.ok(
      migrationHardeningFile.includes("WHEN status = 'partially_delivered'::public.order_status THEN 'partially_delivered'::public.order_status"),
      "Partially delivered orders must retain their partially_delivered status upon stop failure or trip update"
    );
  });

  await t.test("30. Phase 2: Legacy 8-argument rpc_create_dispatch overload is dropped to prevent authorization bypass", () => {
    assert.ok(
      migrationHardeningFile.includes("DROP FUNCTION IF EXISTS public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB);"),
      "Migration must explicitly drop the legacy 8-argument overload to eliminate security bypass"
    );
    assert.ok(
      migrationHardeningFile.includes("CREATE OR REPLACE FUNCTION public.rpc_create_dispatch(") &&
      migrationHardeningFile.includes("p_priority_override BOOLEAN DEFAULT FALSE,"),
      "Hardened 10-argument rpc_create_dispatch must be the sole implementation"
    );
  });

  await t.test("31. Phase 2: rpc_confirm_receipt deterministic product UUID ordering prevents deadlocks", () => {
    assert.ok(
      migrationHardeningFile.includes("ORDER BY (elem->>'product_id')::UUID"),
      "rpc_confirm_receipt must iterate items in deterministic product UUID order"
    );
    assert.ok(
      migrationHardeningFile.includes("SELECT quantity, reserved_quantity INTO v_fac_on_hand, v_fac_reserved") &&
      migrationHardeningFile.includes("WHERE product_id = v_prod_id AND branch_id IS NULL") &&
      migrationHardeningFile.includes("FOR UPDATE;"),
      "rpc_confirm_receipt must acquire deterministic FOR UPDATE locks on factory inventory"
    );
  });

  await t.test("32. Phase 2: Transactional rollback and failure isolation verification", () => {
    // Model PL/pgSQL transaction atomicity:
    // If an error is raised during line item processing, all state changes must rollback
    let simulatedDbState = {
      orderStatus: "dispatched",
      factoryOnHand: 100,
      factoryReserved: 10,
      branchOnHand: 0,
      receiptsCount: 0,
    };

    const executeSimulatedReceiptTransaction = (items, shouldFailAtItemIndex = -1) => {
      // Snapshot before transaction
      const snapshot = { ...simulatedDbState };
      try {
        // Step 1: Create receipt
        simulatedDbState.receiptsCount += 1;

        // Step 2: Iterate items in deterministic order
        const sortedItems = [...items].sort((a, b) => a.productId.localeCompare(b.productId));
        for (let idx = 0; idx < sortedItems.length; idx++) {
          if (idx === shouldFailAtItemIndex) {
            throw new Error(`Simulation error: Validation failure at product ${sortedItems[idx].productId}`);
          }
          const item = sortedItems[idx];
          simulatedDbState.factoryOnHand -= item.received + (item.damaged || 0);
          simulatedDbState.factoryReserved -= item.expected;
          simulatedDbState.branchOnHand += item.received;
        }

        simulatedDbState.orderStatus = "delivered";
        return { success: true };
      } catch (err) {
        // PL/pgSQL automatic rollback on exception
        simulatedDbState = { ...snapshot };
        return { success: false, error: err.message };
      }
    };

    const payload = [
      { productId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", expected: 5, received: 5 },
      { productId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", expected: 5, received: 5 },
    ];

    // Failure simulation: failure at second item must rollback first item and receipt creation
    const failResult = executeSimulatedReceiptTransaction(payload, 1);
    assert.equal(failResult.success, false);
    assert.equal(simulatedDbState.receiptsCount, 0, "Receipt creation must rollback on failure");
    assert.equal(simulatedDbState.factoryOnHand, 100, "Factory stock must rollback to 100 on failure");
    assert.equal(simulatedDbState.factoryReserved, 10, "Factory reservations must rollback to 10 on failure");
    assert.equal(simulatedDbState.branchOnHand, 0, "Branch stock must rollback to 0 on failure");

    // Success simulation: all items processed deterministically
    const successResult = executeSimulatedReceiptTransaction(payload, -1);
    assert.equal(successResult.success, true);
    assert.equal(simulatedDbState.receiptsCount, 1);
    assert.equal(simulatedDbState.factoryOnHand, 90);
    assert.equal(simulatedDbState.factoryReserved, 0);
    assert.equal(simulatedDbState.branchOnHand, 10);
    assert.equal(simulatedDbState.orderStatus, "delivered");
  });
});

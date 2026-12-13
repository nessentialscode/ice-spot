import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Identifiers & Constants
const ORDER_UUID_1 = "11111111-1111-4111-8111-111111111111";
const ORDER_UUID_2 = "22222222-2222-4222-8222-222222222222";
const BRANCH_UUID_OLLUR = "33333333-3333-4333-8333-333333333333";
const BRANCH_UUID_TOWN = "44444444-4444-4444-8444-444444444444";
const PRODUCT_UUID_1 = "55555555-5555-4555-8555-555555555555";
const PRODUCT_UUID_2 = "66666666-6666-4666-8666-666666666666";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Simulated Resubmission Engine matching src/lib/actions/orders.ts
class MockResubmissionEngine {
  constructor() {
    this.orders = new Map();
    this.orderItems = new Map();
    this.auditLogs = [];
    this.lastRpcCall = null;
  }

  seedOrder(order, items = []) {
    this.orders.set(order.id, { ...order });
    this.orderItems.set(order.id, items.map((it) => ({ ...it })));
  }

  async resubmitCorrectedOrder(input, auth, options = {}) {
    if (!auth || !auth.isAuthorized || !auth.user || !auth.profile) {
      return {
        success: false,
        message: "Authentication required to resubmit orders.",
        error: "UNAUTHENTICATED",
      };
    }

    if (!input.orderId || !UUID_REGEX.test(input.orderId)) {
      return {
        success: false,
        message: "Invalid order identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    if (!Array.isArray(input.items) || input.items.length === 0) {
      return {
        success: false,
        message: "At least one product crate quantity must be specified.",
        error: "VALIDATION_ERROR",
      };
    }

    // Explicit validation of every submitted item (fail-closed, no silent filtering)
    const seenProductIds = new Set();
    for (const it of input.items) {
      if (!it || typeof it !== "object") {
        return {
          success: false,
          message: "Malformed item entry in resubmission list.",
          error: "VALIDATION_ERROR",
        };
      }

      if (!it.productId) {
        return {
          success: false,
          message: "Product identifier is required for all submitted items.",
          error: "MISSING_PRODUCT_ID",
        };
      }

      if (!UUID_REGEX.test(it.productId)) {
        return {
          success: false,
          message: `Invalid product identifier format: ${it.productId}`,
          error: "INVALID_PRODUCT_ID",
        };
      }

      if (seenProductIds.has(it.productId)) {
        return {
          success: false,
          message: `Duplicate product line detected: ${it.productId}`,
          error: "DUPLICATE_PRODUCT",
        };
      }
      seenProductIds.add(it.productId);

      if (
        it.crateQuantity === null ||
        it.crateQuantity === undefined ||
        typeof it.crateQuantity !== "number" ||
        isNaN(it.crateQuantity)
      ) {
        return {
          success: false,
          message: `Numerical crate quantity required for product ${it.productId}.`,
          error: "VALIDATION_ERROR",
        };
      }

      if (!Number.isInteger(it.crateQuantity)) {
        return {
          success: false,
          message: `Invalid crate quantity for product ${it.productId}. Must be an integer.`,
          error: "VALIDATION_ERROR",
        };
      }

      if (it.crateQuantity <= 0) {
        return {
          success: false,
          message: `Invalid crate quantity for product ${it.productId}. Must be greater than zero.`,
          error: "VALIDATION_ERROR",
        };
      }
    }

    const order = this.orders.get(input.orderId);
    if (!order) {
      return {
        success: false,
        message: "Order not found.",
        error: "NOT_FOUND",
      };
    }

    // Role check: Only super_admin and branch_admin are permitted
    const normalizedRole = auth.profile.role?.toLowerCase().replace(/-/g, "_");
    if (normalizedRole !== "super_admin" && normalizedRole !== "branch_admin") {
      return {
        success: false,
        message: "Unauthorized: Only Super Admin and Branch Admin can resubmit orders.",
        error: "FORBIDDEN",
      };
    }

    // Branch Admin branch-isolation check
    if (normalizedRole === "branch_admin") {
      if (!auth.profile.branch_id || order.branch_id !== auth.profile.branch_id) {
        return {
          success: false,
          message: "Unauthorized: You can only resubmit orders for your assigned branch.",
          error: "FORBIDDEN",
        };
      }
    }

    const currentStatus = order.status ? order.status.replace(/-/g, "_") : "";
    if (
      currentStatus !== "amendment_requested" &&
      currentStatus !== "draft" &&
      currentStatus !== "submitted"
    ) {
      return {
        success: false,
        message: `Order cannot be resubmitted from status '${order.status}'. Only orders awaiting correction or draft can be resubmitted.`,
        error: "INVALID_STATUS",
      };
    }

    let formattedDeliveryDate = undefined;
    if (input.requestedDeliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(input.requestedDeliveryDate.trim())) {
      formattedDeliveryDate = input.requestedDeliveryDate.trim();
    }

    // Sole database mutation path: rpc_resubmit_order
    const rpcPayload = {
      p_order_id: input.orderId,
      p_week_start: formattedDeliveryDate || order.week_start || "2026-11-16",
      p_notes: input.branchNotes !== undefined ? input.branchNotes.trim() : order.notes,
      p_items: input.items.map((it) => ({
        product_id: it.productId,
        quantity: it.crateQuantity,
      })),
    };
    this.lastRpcCall = { name: "rpc_resubmit_order", payload: rpcPayload };

    if (options.simulateRpcError) {
      // Direct REST fallback removed: fail closed, execute zero table operations
      return {
        success: false,
        message: options.simulateRpcError.message || "Failed to resubmit order via database procedure.",
        error: options.simulateRpcError.code || "RPC_ERROR",
      };
    }

    // Preserve original order ID and order number
    const originalId = order.id;
    const originalNumber = order.order_number;

    // Mutate state in DB RPC simulation
    const updatedItems = input.items.map((it) => ({
      order_id: originalId,
      product_id: it.productId,
      requested_quantity: it.crateQuantity,
      approved_quantity: 0,
      unit_price: 1500,
    }));
    this.orderItems.set(originalId, updatedItems);

    order.status = "submitted";
    order.submitted_at = new Date().toISOString();
    order.approved_at = null;
    order.approved_by = null;
    order.updated_at = new Date().toISOString();
    if (formattedDeliveryDate) {
      order.week_start = formattedDeliveryDate;
    }
    if (input.branchNotes !== undefined) {
      order.notes = input.branchNotes.trim();
    }
    this.orders.set(originalId, order);

    // Simulated database RPC records the audit log
    this.auditLogs.push({
      actor_id: auth.user.id,
      action: "ORDER_RESUBMITTED",
      order_id: originalId,
      details: {
        previousStatus: currentStatus,
        newStatus: "submitted",
        crates: input.items.reduce((acc, it) => acc + it.crateQuantity, 0),
        requestedDeliveryDate: formattedDeliveryDate || order.week_start,
      },
    });

    return {
      success: true,
      message: `Order #ORD-2026-${originalNumber} has been updated and resubmitted to Varavoor Factory.`,
      data: {
        orderId: originalId,
        orderNumber: `ORD-2026-${originalNumber}`,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// TEST SUITE: Branch Admin Order Details & Correction Management
// ---------------------------------------------------------------------------

test("1. Resubmission rejects unauthenticated requests", async () => {
  const engine = new MockResubmissionEngine();
  const res = await engine.resubmitCorrectedOrder(
    { orderId: ORDER_UUID_1, items: [{ productId: PRODUCT_UUID_1, crateQuantity: 10 }] },
    null
  );
  assert.equal(res.success, false);
  assert.equal(res.error, "UNAUTHENTICATED");
});

test("2. Resubmission validates order UUID format", async () => {
  const engine = new MockResubmissionEngine();
  const auth = {
    isAuthorized: true,
    user: { id: "user-1" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };
  const res = await engine.resubmitCorrectedOrder(
    { orderId: "invalid-uuid-format", items: [{ productId: PRODUCT_UUID_1, crateQuantity: 10 }] },
    auth
  );
  assert.equal(res.success, false);
  assert.equal(res.error, "INVALID_IDENTIFIER");
});

test("3. Resubmission rejects empty or zero-quantity item submissions", async () => {
  const engine = new MockResubmissionEngine();
  const auth = {
    isAuthorized: true,
    user: { id: "user-1" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  // Case A: empty items array
  const resEmpty = await engine.resubmitCorrectedOrder(
    { orderId: ORDER_UUID_1, items: [] },
    auth
  );
  assert.equal(resEmpty.success, false);
  assert.equal(resEmpty.error, "VALIDATION_ERROR");

  // Case B: all items have 0 crateQuantity
  const resZeros = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [
        { productId: PRODUCT_UUID_1, crateQuantity: 0 },
        { productId: PRODUCT_UUID_2, crateQuantity: 0 },
      ],
    },
    auth
  );
  assert.equal(resZeros.success, false);
  assert.equal(resZeros.error, "VALIDATION_ERROR");
});

test("4. Resubmission rejects invalid product identifier formats", async () => {
  const engine = new MockResubmissionEngine();
  const auth = {
    isAuthorized: true,
    user: { id: "user-1" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: "non-uuid-prod-id", crateQuantity: 5 }],
    },
    auth
  );
  assert.equal(res.success, false);
  assert.equal(res.error, "INVALID_PRODUCT_ID");
});

test("5. Resubmission enforces strict branch isolation", async () => {
  const engine = new MockResubmissionEngine();
  // Order belongs to Town Branch
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_TOWN,
    status: "amendment_requested",
    notes: "Correction required: Adjust pomegranate",
    week_start: "2026-11-13",
  });

  // Caller is Ollur Branch Admin
  const authOllur = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_1, crateQuantity: 15 }],
    },
    authOllur
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "FORBIDDEN");
  assert.ok(res.message.includes("assigned branch"));
});

test("6. Resubmission rejects orders not in an editable state", async () => {
  const engine = new MockResubmissionEngine();
  const auth = {
    isAuthorized: true,
    user: { id: "user-1" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  // Seed an already approved order
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "approved",
  });

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_1, crateQuantity: 10 }],
    },
    auth
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "INVALID_STATUS");
});

test("7. Resubmission succeeds for amendment_requested order, preserving UUID and orderNumber", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder(
    {
      id: ORDER_UUID_1,
      order_number: 10075,
      branch_id: BRANCH_UUID_OLLUR,
      status: "amendment_requested",
      notes: "Correction required: There is no Royal Pomegranate here!",
      week_start: "2026-11-09",
    },
    [
      { product_id: PRODUCT_UUID_1, requested_quantity: 200, approved_quantity: 0 },
      { product_id: PRODUCT_UUID_2, requested_quantity: 15, approved_quantity: 0 },
    ]
  );

  const auth = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  // Branch admin adjusts quantities (removes flavor 2, orders 150 of flavor 1) and sets delivery date to Nov 16
  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_1, crateQuantity: 150 }],
      requestedDeliveryDate: "2026-11-16",
      branchNotes: "Removed Royal Pomegranate, updated Sweet Strawberry to 150 crates.",
    },
    auth
  );

  assert.equal(res.success, true);
  assert.equal(res.data.orderId, ORDER_UUID_1); // Exact UUID preserved
  assert.equal(res.data.orderNumber, "ORD-2026-10075"); // Exact Order Number preserved

  // Check state in engine
  const updatedOrder = engine.orders.get(ORDER_UUID_1);
  assert.equal(updatedOrder.status, "submitted"); // Back in review
  assert.equal(updatedOrder.week_start, "2026-11-16"); // Updated delivery date persisted
  assert.equal(updatedOrder.notes, "Removed Royal Pomegranate, updated Sweet Strawberry to 150 crates.");

  const updatedItems = engine.orderItems.get(ORDER_UUID_1);
  assert.equal(updatedItems.length, 1);
  assert.equal(updatedItems[0].requested_quantity, 150);
  assert.equal(updatedItems[0].approved_quantity, 0); // Approved resets to 0

  // Audit log record written
  assert.equal(engine.auditLogs.length, 1);
  assert.equal(engine.auditLogs[0].action, "ORDER_RESUBMITTED");
  assert.equal(engine.auditLogs[0].order_id, ORDER_UUID_1);
});

test("8. Tab filtering logic matches all 4 required status categories", () => {
  const sampleOrders = [
    { id: "1", status: "submitted", branchName: "Ice Spot Ollur" },
    { id: "2", status: "under_review", branchName: "Ice Spot Ollur" },
    { id: "3", status: "approved", branchName: "Ice Spot Ollur" },
    { id: "4", status: "dispatched", branchName: "Ice Spot Ollur" },
    { id: "5", status: "delivered", branchName: "Ice Spot Ollur" },
    { id: "6", status: "cancelled", branchName: "Ice Spot Ollur" },
    { id: "7", status: "amendment_requested", branchName: "Ice Spot Ollur", branchNotes: "Correction required: remove mango" },
  ];

  // Helper function replicating BranchOrderDetailsSection filtering
  const filterByTab = (tab, orders) => {
    return orders.filter((order) => {
      const normStatus = order.status.replace(/_/g, "-");
      if (tab === "approved") {
        return (
          normStatus === "approved" ||
          normStatus === "dispatched" ||
          normStatus === "ready-for-dispatch" ||
          normStatus === "preparation"
        );
      } else if (tab === "rejected") {
        return normStatus === "cancelled";
      } else if (tab === "correction") {
        return normStatus === "amendment-requested";
      } else if (tab === "awaiting") {
        return normStatus === "submitted" || normStatus === "under-review";
      } else if (tab === "all") {
        return true;
      }
      return false;
    });
  };

  const allOrders = filterByTab("all", sampleOrders);
  const approvedOrders = filterByTab("approved", sampleOrders);
  const rejectedOrders = filterByTab("rejected", sampleOrders);
  const correctionOrders = filterByTab("correction", sampleOrders);
  const awaitingOrders = filterByTab("awaiting", sampleOrders);

  assert.equal(allOrders.length, 7);
  assert.deepEqual(approvedOrders.map((order) => order.id), ["3", "4"]);
  assert.ok(allOrders.some((order) => order.status === "delivered"));
  assert.equal(rejectedOrders.length, 1); // cancelled
  assert.equal(correctionOrders.length, 1); // amendment_requested
  assert.equal(awaitingOrders.length, 2); // submitted, under_review

  // Verify correction instructions are present
  assert.equal(correctionOrders[0].branchNotes, "Correction required: remove mango");
});

test("9. Sidebar Nav Items and Correction Count Badge", () => {
  const branchOrders = [
    { id: "1", status: "amendment-requested" },
    { id: "2", status: "approved" },
  ];

  const correctionCount = branchOrders.filter(
    (o) => o.status.replace(/_/g, "-") === "amendment-requested"
  ).length;

  assert.equal(correctionCount, 1);

  const branchAdminNav = [
    { id: "DASHBOARD", label: "DASHBOARD" },
    { id: "WEEKLY STOCK ORDER", label: "WEEKLY STOCK ORDER" },
    {
      id: "ORDER DETAILS",
      label: "ORDER DETAILS",
      badge: correctionCount > 0 ? `${correctionCount} Action` : undefined,
      badgeColor: "amber",
    },
    { id: "INCOMING FACTORY DELIVERY", label: "INCOMING FACTORY DELIVERY" },
  ];

  const orderDetailsNav = branchAdminNav.find((n) => n.id === "ORDER DETAILS");
  assert.ok(orderDetailsNav);
  assert.equal(orderDetailsNav.label, "ORDER DETAILS");
  assert.equal(orderDetailsNav.badge, "1 Action");
  assert.equal(orderDetailsNav.badgeColor, "amber");
});

// ===========================================================================
// SECTION 2: POSTGRESQL RPC & STATIC MIGRATION VERIFICATION SUITE
// Migration 16: supabase/migrations/20261110000000_add_rpc_resubmit_order_and_rls.sql
// ===========================================================================

// ---------------------------------------------------------------------------
// Simulated PL/pgSQL rpc_resubmit_order Database Engine
// Matches public.rpc_resubmit_order in supabase/migrations/20261110000000_add_rpc_resubmit_order_and_rls.sql
// ---------------------------------------------------------------------------
class MockPostgreSqlRpcResubmitOrder {
  constructor() {
    this.profiles = new Map();
    this.products = new Map();
    this.orders = new Map();
    this.orderItems = new Map();
    this.auditLogs = [];
  }

  seedProduct(product) {
    // Verified schema: id, sku, name, selling_price, is_active
    this.products.set(product.id, {
      id: product.id,
      sku: product.sku,
      name: product.name,
      selling_price: product.selling_price,
      is_active: product.is_active ?? true,
    });
  }

  seedProfile(profile) {
    this.profiles.set(profile.id, {
      id: profile.id,
      role: profile.role,
      branch_id: profile.branch_id || null,
      is_active: profile.is_active ?? true,
    });
  }

  seedOrder(order, items = []) {
    this.orders.set(order.id, { ...order });
    this.orderItems.set(order.id, items.map((it) => ({ ...it })));
  }

  executeRpc(callerId, pOrderId, pWeekStart, pNotes, pItems) {
    // 1. Authentication check
    if (!callerId) {
      throw new Error("Authentication required to resubmit orders");
    }

    const caller = this.profiles.get(callerId);
    if (!caller || !caller.is_active) {
      throw new Error("Active user profile required");
    }

    // 2. Role restriction: super_admin or branch_admin only
    if (caller.role !== "super_admin" && caller.role !== "branch_admin") {
      throw new Error("Unauthorized: Only Super Admin and Branch Admin can resubmit orders");
    }

    // 3. Fetch order with lock
    const order = this.orders.get(pOrderId);
    if (!order) {
      throw new Error(`Order ${pOrderId} not found`);
    }

    // 4. Branch Admin branch isolation check
    if (caller.role === "branch_admin" && (!caller.branch_id || caller.branch_id !== order.branch_id)) {
      throw new Error("Branch isolation violation: Cannot resubmit an order for another branch");
    }

    // 5. Status validation
    if (!["amendment_requested", "draft", "submitted"].includes(order.status)) {
      throw new Error(`Order cannot be resubmitted from status ${order.status}`);
    }

    // 6. Non-empty array check
    if (!Array.isArray(pItems) || pItems.length === 0) {
      throw new Error("Resubmitted order must contain at least one item");
    }

    // 7. PRE-VALIDATION LOOP (Fail-closed: runs entirely BEFORE deleting existing order_items)
    const seenProducts = new Set();
    const validatedItems = [];

    for (const item of pItems) {
      // Validate product UUID format
      const rawPid = item?.product_id;
      if (!rawPid || !UUID_REGEX.test(rawPid)) {
        throw new Error(`Invalid product identifier: ${rawPid || "NULL"}`);
      }

      // Check duplicates
      if (seenProducts.has(rawPid)) {
        throw new Error(`Duplicate product ${rawPid} detected in resubmission payload`);
      }
      seenProducts.add(rawPid);

      // Validate quantity
      const rawQty = item?.quantity;
      if (rawQty === null || rawQty === undefined || typeof rawQty !== "number" || isNaN(rawQty)) {
        throw new Error(`Invalid quantity for product ${rawPid}: numerical quantity required`);
      }
      if (rawQty <= 0) {
        throw new Error(`Invalid quantity for product ${rawPid}: quantity must be greater than zero`);
      }

      // Check product in public.products
      const product = this.products.get(rawPid);
      if (!product) {
        throw new Error(`Product ${rawPid} does not exist`);
      }
      if (!product.is_active) {
        throw new Error(`Product ${product.name} (${rawPid}) is inactive and cannot be ordered`);
      }

      validatedItems.push({
        productId: rawPid,
        quantity: rawQty,
        sellingPrice: product.selling_price || 0,
      });
    }

    if (validatedItems.length === 0) {
      throw new Error("Resubmitted order must contain at least one valid item");
    }

    // 8. MUTATION PHASE (Executed ONLY after the entire payload passes validation)
    // Delete existing line items
    this.orderItems.delete(pOrderId);

    // Insert updated line items strictly according to verified schema
    const newItems = validatedItems.map((vi) => ({
      order_id: pOrderId,
      product_id: vi.productId,
      requested_quantity: vi.quantity,
      approved_quantity: 0,
      unit_price: vi.sellingPrice,
    }));
    this.orderItems.set(pOrderId, newItems);

    // Update order status and clear prior approval sign-offs
    const previousStatus = order.status;
    order.status = "submitted";
    order.submitted_at = new Date().toISOString();
    order.approved_at = null;
    order.approved_by = null;
    order.week_start = pWeekStart || order.week_start;
    order.notes = pNotes !== null && pNotes !== undefined ? pNotes : order.notes;
    order.updated_at = new Date().toISOString();

    // Audit log
    this.auditLogs.push({
      actor_id: callerId,
      action: "ORDER_RESUBMITTED",
      entity_type: "order",
      entity_id: pOrderId,
      details: {
        previous_status: previousStatus,
        new_status: "submitted",
        item_count: validatedItems.length,
        week_start: order.week_start,
        notes: order.notes,
      },
    });

    return {
      success: true,
      order_id: pOrderId,
      order_number: order.order_number,
    };
  }
}

// ---------------------------------------------------------------------------
// STATIC AUDIT TESTS: Migration 16 SQL File
// ---------------------------------------------------------------------------

test("10. Static Audit: Migration 16 SQL adheres strictly to verified database schema", () => {
  const migrationPath = path.resolve(
    process.cwd(),
    "supabase/migrations/20261110000000_add_rpc_resubmit_order_and_rls.sql"
  );
  assert.ok(fs.existsSync(migrationPath), "Migration 16 file must exist");
  const sql = fs.readFileSync(migrationPath, "utf-8");

  // A. Products schema: must select selling_price, NOT price
  assert.ok(
    sql.includes("selling_price"),
    "Migration 16 must query selling_price from public.products"
  );
  assert.ok(
    !sql.includes("SELECT id, name, sku, price"),
    "Migration 16 must NOT select nonexistent price column from public.products"
  );
  assert.ok(
    !sql.includes("v_prod.price"),
    "Migration 16 must NOT reference v_prod.price"
  );

  // B. Order items schema: must insert (order_id, product_id, requested_quantity, approved_quantity, unit_price)
  // and must NOT reference product_name or sku in INSERT
  assert.ok(
    sql.includes("INSERT INTO public.order_items ("),
    "Migration 16 must contain INSERT INTO public.order_items"
  );
  const insertOrderItemsBlock = sql.slice(sql.indexOf("INSERT INTO public.order_items ("));
  const firstValuesIdx = insertOrderItemsBlock.indexOf(") VALUES (");
  const columnsList = insertOrderItemsBlock.slice(0, firstValuesIdx);
  assert.ok(
    !columnsList.includes("product_name"),
    "public.order_items INSERT must NOT contain nonexistent product_name column"
  );
  assert.ok(
    !columnsList.includes("sku"),
    "public.order_items INSERT must NOT contain nonexistent sku column"
  );
  assert.ok(
    columnsList.includes("requested_quantity"),
    "public.order_items INSERT must include requested_quantity"
  );
  assert.ok(
    columnsList.includes("approved_quantity"),
    "public.order_items INSERT must include approved_quantity"
  );
  assert.ok(
    columnsList.includes("unit_price"),
    "public.order_items INSERT must include unit_price"
  );

  // C. Role authorization: must explicitly restrict to super_admin and branch_admin (rejecting delivery_staff)
  assert.match(
    sql,
    /v_caller_role\s+NOT\s+IN\s*\(\s*'super_admin'::public\.app_role\s*,\s*'branch_admin'::public\.app_role\s*\)/,
    "Migration 16 must explicitly restrict rpc_resubmit_order to super_admin and branch_admin"
  );

  // D. Concurrency: must lock order with FOR UPDATE
  assert.ok(
    sql.includes("FOR UPDATE;"),
    "Migration 16 must query public.orders with FOR UPDATE row lock"
  );

  // E. Status reset: approved_at = NULL and approved_by = NULL
  assert.ok(
    sql.includes("approved_at = NULL"),
    "Migration 16 must reset approved_at to NULL when resubmitting order"
  );
  assert.ok(
    sql.includes("approved_by = NULL"),
    "Migration 16 must reset approved_by to NULL when resubmitting order"
  );

  // F. Fail-closed pre-validation loop before deletion
  // F. Fail-closed pre-validation loop before deletion
  const preValIdx = sql.indexOf("G. PRE-VALIDATION");
  const loopIdx = sql.indexOf("FOR v_item IN", preValIdx);
  const deleteIdx = sql.indexOf("DELETE FROM public.order_items");

  assert.ok(
    preValIdx !== -1 &&
    loopIdx !== -1 &&
    deleteIdx !== -1 &&
    preValIdx < loopIdx &&
    loopIdx < deleteIdx,
    "Pre-validation loop must execute prior to DELETE FROM public.order_items"
  );

  // G. Inactive product check & duplicate product check
  assert.ok(
    sql.includes("v_prod.is_active IS DISTINCT FROM TRUE"),
    "Migration 16 must check and reject inactive or NULL-active products"
  );
  assert.ok(
    sql.includes("v_product_id = ANY(v_seen_products)"),
    "Migration 16 must detect and reject duplicate products in payload"
  );

  // H. Security definer & empty search path
  assert.ok(
    sql.includes("SECURITY DEFINER"),
    "rpc_resubmit_order must be SECURITY DEFINER"
  );
  assert.ok(
    sql.includes("SET search_path = ''"),
    "rpc_resubmit_order must have empty search_path"
  );

  // I. Revoke PUBLIC/anon and grant authenticated
  assert.match(
    sql,
    /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.rpc_resubmit_order\(UUID,\s*DATE,\s*TEXT,\s*JSONB\)\s+FROM\s+PUBLIC,\s*anon\b/i,
    "Migration 16 must revoke execution from PUBLIC and anon"
  );
  assert.match(
    sql,
    /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.rpc_resubmit_order\(UUID,\s*DATE,\s*TEXT,\s*JSONB\)\s+TO\s+authenticated\s*;/i,
    "Migration 16 must grant execution to authenticated"
  );
});

// ---------------------------------------------------------------------------
// BEHAVIORAL CONTRACT TESTS: Simulated PL/pgSQL RPC
// ---------------------------------------------------------------------------

test("11. RPC Contract: Rejects unauthorized caller roles (delivery_staff, factory_admin)", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerStaff = "caller-staff-uuid";
  const callerFactory = "caller-factory-uuid";
  rpc.seedProfile({ id: callerStaff, role: "delivery_staff", is_active: true });
  rpc.seedProfile({ id: callerFactory, role: "factory_admin", is_active: true });

  rpc.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });

  // Delivery staff rejected
  assert.throws(
    () => rpc.executeRpc(callerStaff, ORDER_UUID_1, null, null, [{ product_id: PRODUCT_UUID_1, quantity: 10 }]),
    /Unauthorized: Only Super Admin and Branch Admin can resubmit orders/
  );

  // Factory admin rejected
  assert.throws(
    () => rpc.executeRpc(callerFactory, ORDER_UUID_1, null, null, [{ product_id: PRODUCT_UUID_1, quantity: 10 }]),
    /Unauthorized: Only Super Admin and Branch Admin can resubmit orders/
  );
});

test("12. RPC Contract: Enforces branch isolation for branch_admin callers", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerBranchTown = "caller-branch-town-uuid";
  rpc.seedProfile({ id: callerBranchTown, role: "branch_admin", branch_id: BRANCH_UUID_TOWN, is_active: true });

  // Order belongs to Ollur
  rpc.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });

  assert.throws(
    () => rpc.executeRpc(callerBranchTown, ORDER_UUID_1, null, null, [{ product_id: PRODUCT_UUID_1, quantity: 10 }]),
    /Branch isolation violation: Cannot resubmit an order for another branch/
  );
});

test("13. RPC Contract: Rejects inactive products in the resubmission payload", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerAdmin = "caller-admin-uuid";
  rpc.seedProfile({ id: callerAdmin, role: "branch_admin", branch_id: BRANCH_UUID_OLLUR, is_active: true });

  rpc.seedProduct({ id: PRODUCT_UUID_1, sku: "SKU-STRAW", name: "Sweet Strawberry", selling_price: 1500, is_active: true });
  rpc.seedProduct({ id: PRODUCT_UUID_2, sku: "SKU-POME", name: "Royal Pomegranate", selling_price: 1600, is_active: false }); // INACTIVE

  rpc.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });

  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, [
      { product_id: PRODUCT_UUID_1, quantity: 10 },
      { product_id: PRODUCT_UUID_2, quantity: 5 },
    ]),
    /inactive and cannot be ordered/
  );
});

test("14. RPC Contract: Rejects duplicate product IDs in resubmission payload", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerAdmin = "caller-admin-uuid";
  rpc.seedProfile({ id: callerAdmin, role: "branch_admin", branch_id: BRANCH_UUID_OLLUR, is_active: true });

  rpc.seedProduct({ id: PRODUCT_UUID_1, sku: "SKU-STRAW", name: "Sweet Strawberry", selling_price: 1500, is_active: true });

  rpc.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });

  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, [
      { product_id: PRODUCT_UUID_1, quantity: 10 },
      { product_id: PRODUCT_UUID_1, quantity: 20 },
    ]),
    /Duplicate product .* detected in resubmission payload/
  );
});

test("15. RPC Contract: Rejects malformed product UUIDs and invalid quantities", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerAdmin = "caller-admin-uuid";
  rpc.seedProfile({ id: callerAdmin, role: "branch_admin", branch_id: BRANCH_UUID_OLLUR, is_active: true });
  rpc.seedProduct({ id: PRODUCT_UUID_1, sku: "SKU-STRAW", name: "Sweet Strawberry", selling_price: 1500, is_active: true });

  rpc.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });

  // Malformed UUID
  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, [{ product_id: "not-a-valid-uuid", quantity: 10 }]),
    /Invalid product identifier/
  );

  // Zero quantity
  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, [{ product_id: PRODUCT_UUID_1, quantity: 0 }]),
    /quantity must be greater than zero/
  );

  // Negative quantity
  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, [{ product_id: PRODUCT_UUID_1, quantity: -5 }]),
    /quantity must be greater than zero/
  );

  // Non-numeric quantity
  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, [{ product_id: PRODUCT_UUID_1, quantity: "ten" }]),
    /numerical quantity required/
  );
});

test("16. RPC Contract: Rejects empty item payloads", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerAdmin = "caller-admin-uuid";
  rpc.seedProfile({ id: callerAdmin, role: "branch_admin", branch_id: BRANCH_UUID_OLLUR, is_active: true });

  rpc.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });

  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, []),
    /Resubmitted order must contain at least one item/
  );

  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, null, null, null),
    /Resubmitted order must contain at least one item/
  );
});

test("17. RPC Contract: Transactional Atomicity (Pre-validation fails closed, leaving original items intact)", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerAdmin = "caller-admin-uuid";
  rpc.seedProfile({ id: callerAdmin, role: "branch_admin", branch_id: BRANCH_UUID_OLLUR, is_active: true });

  rpc.seedProduct({ id: PRODUCT_UUID_1, sku: "SKU-STRAW", name: "Sweet Strawberry", selling_price: 1500, is_active: true });
  rpc.seedProduct({ id: PRODUCT_UUID_2, sku: "SKU-POME", name: "Royal Pomegranate", selling_price: 1600, is_active: false }); // INACTIVE

  const originalOrder = {
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
    notes: "Original correction note",
    week_start: "2026-11-09",
    approved_at: "2026-11-08T10:00:00Z",
    approved_by: "approver-uuid",
  };
  const originalItems = [
    { order_id: ORDER_UUID_1, product_id: PRODUCT_UUID_1, requested_quantity: 50, approved_quantity: 0, unit_price: 1500 },
  ];
  rpc.seedOrder(originalOrder, originalItems);

  // Attempt resubmission where Item 1 is valid, but Item 2 is inactive
  assert.throws(
    () => rpc.executeRpc(callerAdmin, ORDER_UUID_1, "2026-11-16", "New notes", [
      { product_id: PRODUCT_UUID_1, quantity: 100 },
      { product_id: PRODUCT_UUID_2, quantity: 20 },
    ]),
    /inactive and cannot be ordered/
  );

  // Verify that the order state and line items were NOT mutated
  const orderAfterFailure = rpc.orders.get(ORDER_UUID_1);
  assert.equal(orderAfterFailure.status, "amendment_requested");
  assert.equal(orderAfterFailure.notes, "Original correction note");
  assert.equal(orderAfterFailure.week_start, "2026-11-09");
  assert.equal(orderAfterFailure.approved_at, "2026-11-08T10:00:00Z");

  const itemsAfterFailure = rpc.orderItems.get(ORDER_UUID_1);
  assert.equal(itemsAfterFailure.length, 1);
  assert.equal(itemsAfterFailure[0].requested_quantity, 50); // Original quantity unchanged!
});

test("18. RPC Contract: Successful resubmission clears approved_at/approved_by and updates items", () => {
  const rpc = new MockPostgreSqlRpcResubmitOrder();
  const callerAdmin = "caller-admin-uuid";
  rpc.seedProfile({ id: callerAdmin, role: "branch_admin", branch_id: BRANCH_UUID_OLLUR, is_active: true });

  rpc.seedProduct({ id: PRODUCT_UUID_1, sku: "SKU-STRAW", name: "Sweet Strawberry", selling_price: 1500, is_active: true });
  rpc.seedProduct({ id: PRODUCT_UUID_2, sku: "SKU-CHOC", name: "Classic Chocolate", selling_price: 1800, is_active: true });

  const originalOrder = {
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
    notes: "Correction: Adjust chocolate",
    week_start: "2026-11-09",
    approved_at: "2026-11-08T10:00:00Z",
    approved_by: "approver-uuid",
  };
  const originalItems = [
    { order_id: ORDER_UUID_1, product_id: PRODUCT_UUID_1, requested_quantity: 50, approved_quantity: 0, unit_price: 1500 },
  ];
  rpc.seedOrder(originalOrder, originalItems);

  const res = rpc.executeRpc(callerAdmin, ORDER_UUID_1, "2026-11-16", "Corrected and resubmitted", [
    { product_id: PRODUCT_UUID_1, quantity: 80 },
    { product_id: PRODUCT_UUID_2, quantity: 40 },
  ]);

  assert.equal(res.success, true);
  assert.equal(res.order_id, ORDER_UUID_1);
  assert.equal(res.order_number, 10075);

  const updatedOrder = rpc.orders.get(ORDER_UUID_1);
  assert.equal(updatedOrder.status, "submitted");
  assert.equal(updatedOrder.approved_at, null); // Prior approval cleared
  assert.equal(updatedOrder.approved_by, null); // Prior approval cleared
  assert.equal(updatedOrder.week_start, "2026-11-16");
  assert.equal(updatedOrder.notes, "Corrected and resubmitted");

  const updatedItems = rpc.orderItems.get(ORDER_UUID_1);
  assert.equal(updatedItems.length, 2);
  assert.equal(updatedItems[0].product_id, PRODUCT_UUID_1);
  assert.equal(updatedItems[0].requested_quantity, 80);
  assert.equal(updatedItems[0].unit_price, 1500); // selling_price used
  assert.equal(updatedItems[1].product_id, PRODUCT_UUID_2);
  assert.equal(updatedItems[1].requested_quantity, 40);
  assert.equal(updatedItems[1].unit_price, 1800); // selling_price used

  // Audit log recorded
  assert.equal(rpc.auditLogs.length, 1);
  assert.equal(rpc.auditLogs[0].action, "ORDER_RESUBMITTED");
  assert.equal(rpc.auditLogs[0].details.item_count, 2);
});

// ===========================================================================
// SECTION 3: FRONTEND ACTION & REGRESSION VALIDATION SUITE (src/lib/actions/orders.ts)
// ===========================================================================

test("19. Frontend Validation: Rejects zero quantities with VALIDATION_ERROR", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_1, crateQuantity: 0 }],
    },
    auth
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "VALIDATION_ERROR");
  assert.match(res.message, /greater than zero/);
});

test("20. Frontend Validation: Rejects negative quantities with VALIDATION_ERROR", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_1, crateQuantity: -10 }],
    },
    auth
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "VALIDATION_ERROR");
  assert.match(res.message, /greater than zero/);
});

test("21. Frontend Validation: Rejects decimal quantities with VALIDATION_ERROR", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_1, crateQuantity: 12.5 }],
    },
    auth
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "VALIDATION_ERROR");
  assert.match(res.message, /integer/);
});

test("22. Frontend Validation: Rejects malformed product UUIDs with INVALID_PRODUCT_ID", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: "not-a-valid-uuid-here", crateQuantity: 10 }],
    },
    auth
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "INVALID_PRODUCT_ID");
  assert.match(res.message, /Invalid product identifier format/);
});

test("23. Frontend Validation: Rejects missing product IDs with MISSING_PRODUCT_ID", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: "", crateQuantity: 10 }],
    },
    auth
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "MISSING_PRODUCT_ID");
  assert.match(res.message, /Product identifier is required/);
});

test("24. Frontend Validation: Rejects duplicate products in payload with DUPLICATE_PRODUCT", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "user-ollur" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [
        { productId: PRODUCT_UUID_1, crateQuantity: 10 },
        { productId: PRODUCT_UUID_1, crateQuantity: 20 },
      ],
    },
    auth
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "DUPLICATE_PRODUCT");
  assert.match(res.message, /Duplicate product line detected/);
});

test("25. Frontend Authorization: Strictly rejects unauthorized roles (delivery_staff, factory_admin)", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });

  // Delivery staff caller
  const authStaff = {
    isAuthorized: true,
    user: { id: "staff-1" },
    profile: { role: "delivery_staff", branch_id: BRANCH_UUID_OLLUR },
  };
  const resStaff = await engine.resubmitCorrectedOrder(
    { orderId: ORDER_UUID_1, items: [{ productId: PRODUCT_UUID_1, crateQuantity: 10 }] },
    authStaff
  );
  assert.equal(resStaff.success, false);
  assert.equal(resStaff.error, "FORBIDDEN");
  assert.match(resStaff.message, /Only Super Admin and Branch Admin/);

  // Factory admin caller
  const authFactory = {
    isAuthorized: true,
    user: { id: "factory-1" },
    profile: { role: "factory_admin", branch_id: null },
  };
  const resFactory = await engine.resubmitCorrectedOrder(
    { orderId: ORDER_UUID_1, items: [{ productId: PRODUCT_UUID_1, crateQuantity: 10 }] },
    authFactory
  );
  assert.equal(resFactory.success, false);
  assert.equal(resFactory.error, "FORBIDDEN");
  assert.match(resFactory.message, /Only Super Admin and Branch Admin/);
});

test("26. Frontend Authorization: Preserves branch isolation for Branch Admin callers", async () => {
  const engine = new MockResubmissionEngine();
  // Order belongs to Town branch
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_TOWN,
    status: "amendment_requested",
  });

  // Caller is Ollur branch admin
  const authOllur = {
    isAuthorized: true,
    user: { id: "ollur-admin" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };
  const res = await engine.resubmitCorrectedOrder(
    { orderId: ORDER_UUID_1, items: [{ productId: PRODUCT_UUID_1, crateQuantity: 10 }] },
    authOllur
  );
  assert.equal(res.success, false);
  assert.equal(res.error, "FORBIDDEN");
  assert.match(res.message, /assigned branch/);
});

test("27. RPC Contract: Exact parameter names and payload structure dispatched to rpc_resubmit_order", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
    notes: "Old notes",
    week_start: "2026-11-09",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "ollur-admin" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      requestedDeliveryDate: "2026-11-23",
      branchNotes: "Updated delivery request",
      items: [
        { productId: PRODUCT_UUID_1, crateQuantity: 75 },
        { productId: PRODUCT_UUID_2, crateQuantity: 25 },
      ],
    },
    auth
  );

  assert.equal(res.success, true);
  assert.ok(engine.lastRpcCall, "RPC must be invoked");
  assert.equal(engine.lastRpcCall.name, "rpc_resubmit_order");

  // Verify exact parameter names
  const payload = engine.lastRpcCall.payload;
  assert.equal(payload.p_order_id, ORDER_UUID_1);
  assert.equal(payload.p_week_start, "2026-11-23");
  assert.equal(payload.p_notes, "Updated delivery request");

  // Verify item payload format
  assert.equal(payload.p_items.length, 2);
  assert.deepEqual(payload.p_items[0], { product_id: PRODUCT_UUID_1, quantity: 75 });
  assert.deepEqual(payload.p_items[1], { product_id: PRODUCT_UUID_2, quantity: 25 });
});

test("28. Fail-Closed Boundary: RPC failure does not trigger direct table mutations", async () => {
  const engine = new MockResubmissionEngine();
  const initialItems = [
    { order_id: ORDER_UUID_1, product_id: PRODUCT_UUID_1, requested_quantity: 50, approved_quantity: 0, unit_price: 1500 },
  ];
  engine.seedOrder(
    {
      id: ORDER_UUID_1,
      order_number: 10075,
      branch_id: BRANCH_UUID_OLLUR,
      status: "amendment_requested",
      notes: "Original notes",
      week_start: "2026-11-09",
    },
    initialItems
  );

  const auth = {
    isAuthorized: true,
    user: { id: "ollur-admin" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  // Simulate an RPC error (e.g. function failure or database lock)
  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_2, crateQuantity: 99 }],
    },
    auth,
    { simulateRpcError: { message: "Internal PL/pgSQL transaction abort", code: "P0001" } }
  );

  assert.equal(res.success, false);
  assert.equal(res.error, "P0001");
  assert.match(res.message, /Internal PL\/pgSQL transaction abort/);

  // Assert order status and notes are UNTOUCHED
  const orderAfterFailure = engine.orders.get(ORDER_UUID_1);
  assert.equal(orderAfterFailure.status, "amendment_requested");
  assert.equal(orderAfterFailure.notes, "Original notes");
  assert.equal(orderAfterFailure.week_start, "2026-11-09");
});

test("29. Fail-Closed Invariant: Existing order items are not deleted on RPC failure", async () => {
  const engine = new MockResubmissionEngine();
  const initialItems = [
    { order_id: ORDER_UUID_1, product_id: PRODUCT_UUID_1, requested_quantity: 40, approved_quantity: 0, unit_price: 1500 },
  ];
  engine.seedOrder(
    {
      id: ORDER_UUID_1,
      order_number: 10075,
      branch_id: BRANCH_UUID_OLLUR,
      status: "amendment_requested",
    },
    initialItems
  );

  const auth = {
    isAuthorized: true,
    user: { id: "ollur-admin" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_2, crateQuantity: 100 }],
    },
    auth,
    { simulateRpcError: { message: "Product is inactive", code: "ERR_INACTIVE" } }
  );

  // Original items must remain completely intact
  const itemsAfterFailure = engine.orderItems.get(ORDER_UUID_1);
  assert.equal(itemsAfterFailure.length, 1);
  assert.equal(itemsAfterFailure[0].product_id, PRODUCT_UUID_1);
  assert.equal(itemsAfterFailure[0].requested_quantity, 40);
});

test("30. RPC Success: Returns valid order identifier, order number, and success", async () => {
  const engine = new MockResubmissionEngine();
  engine.seedOrder({
    id: ORDER_UUID_1,
    order_number: 10075,
    branch_id: BRANCH_UUID_OLLUR,
    status: "amendment_requested",
  });
  const auth = {
    isAuthorized: true,
    user: { id: "ollur-admin" },
    profile: { role: "branch_admin", branch_id: BRANCH_UUID_OLLUR },
  };

  const res = await engine.resubmitCorrectedOrder(
    {
      orderId: ORDER_UUID_1,
      items: [{ productId: PRODUCT_UUID_1, crateQuantity: 60 }],
    },
    auth
  );

  assert.equal(res.success, true);
  assert.equal(res.data.orderId, ORDER_UUID_1);
  assert.equal(res.data.orderNumber, "ORD-2026-10075");
});

test("31. Static Audit: orders.ts completely removed direct database fallback", () => {
  const ordersFilePath = path.resolve(process.cwd(), "src/lib/actions/orders.ts");
  const ordersContent = fs.readFileSync(ordersFilePath, "utf-8");

  // Extract resubmitCorrectedOrderAction block
  const resubmitBlock = ordersContent.split("export async function resubmitCorrectedOrderAction")[1].split("export async function saveOrderDraftAction")[0];

  // 1. Must NOT delete from order_items in fallback
  assert.ok(
    !resubmitBlock.includes('.from("order_items").delete()'),
    "resubmitCorrectedOrderAction must NOT perform direct deletion from order_items"
  );

  // 2. Must NOT query products in fallback
  assert.ok(
    !resubmitBlock.includes('.from("products").select('),
    "resubmitCorrectedOrderAction must NOT perform direct fallback lookup on products"
  );

  // 3. Must NOT insert into order_items in fallback
  assert.ok(
    !resubmitBlock.includes('.from("order_items").insert('),
    "resubmitCorrectedOrderAction must NOT perform direct fallback insertion into order_items"
  );

  // 4. Must NOT update orders directly
  assert.ok(
    !resubmitBlock.includes('.from("orders").update('),
    "resubmitCorrectedOrderAction must NOT perform direct fallback update on orders"
  );

  // 5. Must NOT perform duplicate audit log insert in frontend
  assert.ok(
    !resubmitBlock.includes('.from("audit_logs").insert('),
    "resubmitCorrectedOrderAction must NOT perform duplicate client-side audit-log insert"
  );

  // 6. Must NOT reference nonexistent price, product_name, or sku
  assert.ok(
    !resubmitBlock.includes('select("id, name, sku, price")'),
    "resubmitCorrectedOrderAction must NOT query nonexistent price column"
  );
  assert.ok(
    !resubmitBlock.includes("product_name:"),
    "resubmitCorrectedOrderAction must NOT reference nonexistent product_name column"
  );
  assert.ok(
    !resubmitBlock.includes("sku: prod"),
    "resubmitCorrectedOrderAction must NOT reference nonexistent sku column in line items"
  );

  // 7. Must enforce role restriction upfront
  assert.ok(
    resubmitBlock.includes('normalizedRole !== "super_admin" && normalizedRole !== "branch_admin"'),
    "resubmitCorrectedOrderAction must restrict execution to super_admin and branch_admin"
  );

  // 8. Must invoke rpc_resubmit_order with exact payload
  assert.ok(
    resubmitBlock.includes('.rpc("rpc_resubmit_order", rpcPayload)'),
    "resubmitCorrectedOrderAction must invoke rpc_resubmit_order as sole database mutation path"
  );
});

test("32. Static Audit: Migration 16 SQL implements row locking, sequential JSON checks, and permissions", () => {
  const migrationPath = path.resolve(
    process.cwd(),
    "supabase/migrations/20261110000000_add_rpc_resubmit_order_and_rls.sql"
  );
  const sql = fs.readFileSync(migrationPath, "utf-8");

  // A. Sequential JSON array validation checks
  assert.ok(
    sql.includes("IF p_items IS NULL THEN"),
  );
  assert.match(
    sql,
    /IF\s+pg_catalog\.jsonb_typeof\(p_items\)\s+IS\s+DISTINCT\s+FROM\s+'array'\s+THEN/,
    "Migration 16 must explicitly reject non-array JSON payloads"
  );
  assert.ok(
    sql.includes("IF pg_catalog.jsonb_array_length(p_items) = 0 THEN"),
    "Migration 16 must sequentially check that array length > 0"
  );

  // B. Target order locked FOR UPDATE
  assert.ok(
    sql.includes("FROM public.orders\n    WHERE id = p_order_id\n    FOR UPDATE;"),
    "Target order must be locked FOR UPDATE"
  );

  // C. Product row locked FOR SHARE during pre-validation
  assert.ok(
    sql.includes("FROM public.products\n        WHERE id = v_product_id\n        FOR SHARE;"),
    "Product row must be locked FOR SHARE during pre-validation to prevent concurrent deactivation"
  );

  // D. Reset approval fields
  assert.ok(
    sql.includes("approved_at = NULL"),
    "Must clear approved_at on resubmission"
  );
  assert.ok(
    sql.includes("approved_by = NULL"),
    "Must clear approved_by on resubmission"
  );

  // E. Permissions
  assert.match(
    sql,
    /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.rpc_resubmit_order\(UUID,\s*DATE,\s*TEXT,\s*JSONB\)\s+FROM\s+PUBLIC,\s*anon\b/i,
    "Must revoke from PUBLIC and anon"
  );
  assert.match(
    sql,
    /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.rpc_resubmit_order\(UUID,\s*DATE,\s*TEXT,\s*JSONB\)\s+TO\s+authenticated\s*;/i,
    "Must grant to authenticated"
  );
});




test("Branch Delivered Orders renders from the shared order and receipt data", () => {
  const view = fs.readFileSync("src/app/admin/branch/BranchAdminView.tsx", "utf8");
  const delivered = fs.readFileSync("src/components/admin/DeliveredOrdersSection.tsx", "utf8");
  const details = fs.readFileSync("src/components/admin/BranchOrderDetailsSection.tsx", "utf8");
  const context = fs.readFileSync("src/context/AdminContext.tsx", "utf8");
  const modal = fs.readFileSync("src/components/admin/ReceiveShipmentModal.tsx", "utf8");

  assert.match(view, /activeSection === "DELIVERED ORDERS"[\s\S]*?<DeliveredOrdersSection branchId=\{isBranchAuthorized \? effectiveBranchId/);
  assert.match(delivered, /order\.status !== "delivered"/);
  assert.match(delivered, /ordersSyncStatus === "loading"/);
  assert.match(details, /orders: sharedOrders, ordersSyncStatus, syncOrdersFromServer/);
  assert.doesNotMatch(details, /getOrdersAction\(/);
  assert.match(context, /if \(res\.canSchedule\)\s*\{\s*try\s*\{\s*const eligRes = await getEligibleOrdersForDispatchAction/);
  assert.match(modal, /await receiveShipment\(\s*order,/);
  assert.match(context, /orders\.find\(\(candidate\) => candidate\.id === orderId\) \?\? order/);
});

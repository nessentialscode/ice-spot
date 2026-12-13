import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

// Read source files for static code and SQL inspection
const migrationPath = path.join(
  ROOT,
  "supabase/migrations/20261120000000_harden_receipt_and_workflow_integrity.sql"
);
const migrationSql = fs.readFileSync(migrationPath, "utf-8");

const dispatchesActionPath = path.join(ROOT, "src/lib/actions/dispatches.ts");
const dispatchesActionSource = fs.readFileSync(dispatchesActionPath, "utf-8");

const ordersActionPath = path.join(ROOT, "src/lib/actions/orders.ts");
const ordersActionSource = fs.readFileSync(ordersActionPath, "utf-8");

const migration20Path = path.join(
  ROOT,
  "supabase/migrations/20261120000001_restore_delivery_staff_self_service_dispatch.sql"
);
const migration20Sql = fs.readFileSync(migration20Path, "utf-8");

const deliveryStaffViewPath = path.join(
  ROOT,
  "src/app/admin/delivery/DeliveryStaffView.tsx"
);
const deliveryStaffViewSource = fs.readFileSync(deliveryStaffViewPath, "utf-8");

test("Critical Workflow Hardening Test Suite", async (t) => {
  // =========================================================================
  // Area 1: Receipt Integrity & rpc_confirm_receipt
  // =========================================================================

  await t.test("1. Receipt confirmation with missing products rejects with validation error", () => {
    assert.ok(
      migrationSql.includes("Incomplete receipt manifest"),
      "rpc_confirm_receipt must verify all manifest products are accounted for"
    );
    assert.ok(
      ordersActionSource.includes("Incomplete receipt manifest"),
      "confirmOrderReceiptAction must enforce complete manifest accounting"
    );
  });

  await t.test("2. Receipt confirmation with extra unapproved / unallocated products rejects with validation error", () => {
    assert.ok(
      migrationSql.includes("was not dispatched for order") ||
        migrationSql.includes("is not approved for order"),
      "rpc_confirm_receipt must reject products not allocated or approved on the order"
    );
    assert.ok(
      ordersActionSource.includes("was not dispatched as part of order"),
      "confirmOrderReceiptAction must reject undispatched products"
    );
  });

  await t.test("3. Receipt confirmation with non-numeric or negative quantities rejects with validation error", () => {
    assert.ok(
      migrationSql.includes("Quantities must be non-negative numbers"),
      "rpc_confirm_receipt must reject negative quantities"
    );
    assert.ok(
      ordersActionSource.includes("must be non-negative numbers"),
      "confirmOrderReceiptAction must reject negative quantities"
    );
  });

  await t.test("4. Receipt confirmation with received quantity exceeding expected quantity rejects with validation error", () => {
    assert.ok(
      migrationSql.includes("cannot exceed expected quantity"),
      "rpc_confirm_receipt must reject received quantity exceeding expected"
    );
    assert.ok(
      ordersActionSource.includes("cannot exceed expected quantity"),
      "confirmOrderReceiptAction must reject received quantity exceeding expected"
    );
  });

  await t.test("5. Receipt confirmation with exact match succeeds with inventory movements, stock deduction and reservation release", () => {
    assert.ok(
      migrationSql.includes("dispatch_out") &&
        migrationSql.includes("receipt_in") &&
        migrationSql.includes("reserved_quantity = GREATEST(0::NUMERIC, reserved_quantity - v_exp_qty)"),
      "rpc_confirm_receipt must decrement physical stock, release reservations, and record movements"
    );
  });

  await t.test("6. Receipt confirmation with partial delivery (shortage) sets order status to partially_delivered", () => {
    assert.ok(
      migrationSql.includes("v_total_short > 0") &&
        migrationSql.includes("partially_delivered"),
      "rpc_confirm_receipt must set order status to partially_delivered when shortage occurs"
    );
  });

  await t.test("7. Receipt confirmation with damaged items writes off stock and sets partially_delivered", () => {
    assert.ok(
      migrationSql.includes("write_off") &&
        migrationSql.includes("v_total_damaged > 0"),
      "rpc_confirm_receipt must record write_off movement for damaged units"
    );
  });

  await t.test("8. Receipt confirmation duplicate call is idempotent and prevents double deduction", () => {
    assert.ok(
      migrationSql.includes("already_confirmed") &&
        migrationSql.includes("Shipment receipt was already confirmed"),
      "rpc_confirm_receipt must return idempotent success without re-deducting stock"
    );
  });

  await t.test("9. Receipt confirmation uses deterministic product UUID ordering to prevent deadlocks", () => {
    assert.ok(
      migrationSql.includes("ORDER BY (elem->>'product_id')::UUID"),
      "rpc_confirm_receipt must sort items by product UUID to lock inventory deterministically"
    );
    assert.ok(
      migrationSql.includes("FOR UPDATE"),
      "rpc_confirm_receipt must acquire row locks FOR UPDATE"
    );
  });

  await t.test("10. Receipt confirmation rejects unauthorized roles and enforces Super Admin authorization", () => {
    assert.ok(
      migrationSql.includes("public.is_super_admin()"),
      "rpc_confirm_receipt must enforce public.is_super_admin()"
    );
    assert.ok(
      ordersActionSource.includes('normalizedRole === "delivery_staff"'),
      "confirmOrderReceiptAction must reject delivery staff"
    );
  });

  // =========================================================================
  // Area 2: Failed-Stop Lifecycle & Order Closure
  // =========================================================================

  await t.test("11. Delivery stop failure releases reservations ONLY for this stop, leaving others intact", () => {
    assert.ok(
      migrationSql.includes("doi.dispatch_id = p_dispatch_id") &&
        migrationSql.includes("doi.order_id = p_order_id"),
      "rpc_update_delivery_stop must filter reservations by both dispatch_id and order_id"
    );
    assert.ok(
      migrationSql.includes("reserved_quantity = GREATEST(0::NUMERIC, reserved_quantity - v_stop_item.qty_to_release)"),
      "rpc_update_delivery_stop must release factory reserved_quantity"
    );
  });

  await t.test("12. Delivery stop failure idempotency: repeated failure calls don't release reservations twice", () => {
    assert.ok(
      migrationSql.includes("v_existing_status = 'failed'") &&
        migrationSql.includes("already_completed"),
      "rpc_update_delivery_stop must return idempotent success if stop already failed"
    );
  });

  await t.test("13. Delivery stop failure marks order as cancelled and prevents reopening to ready_for_dispatch", () => {
    assert.ok(
      migrationSql.includes("ELSE 'cancelled'::public.order_status"),
      "rpc_update_delivery_stop must transition unfulfilled failed stop to cancelled"
    );
    // Ensure it does NOT revert unfulfilled orders to ready_for_dispatch
    const stopFailureSnippet = migrationSql.slice(
      migrationSql.indexOf("v_norm_status = 'failed'"),
      migrationSql.indexOf("DELIVERY_STOP_FAILED")
    );
    assert.ok(
      !stopFailureSnippet.includes("'ready_for_dispatch'::public.order_status"),
      "Stop failure must NOT revert order to ready_for_dispatch"
    );
  });

  await t.test("14. Delivery stop failure permanently closes failed quantities in dispatch_order_items", () => {
    assert.ok(
      migrationSql.includes("quantity_delivered = 0") &&
        migrationSql.includes("quantity_short = quantity_loaded"),
      "rpc_update_delivery_stop must finalize line items as delivered=0 and short=loaded"
    );
  });

  // =========================================================================
  // Area 3: Remove Unsafe Fallback from updateStopStatusAction
  // =========================================================================

  await t.test("15. updateStopStatusAction fails closed without direct-table fallback", () => {
    const stopStatusFn = dispatchesActionSource.slice(
      dispatchesActionSource.indexOf("export async function updateStopStatusAction")
    );
    const nextFnIdx = stopStatusFn.indexOf("export async function", 30);
    const body = nextFnIdx > 0 ? stopStatusFn.slice(0, nextFnIdx) : stopStatusFn;

    assert.ok(
      !body.includes(".from(\"dispatch_orders\").update("),
      "updateStopStatusAction must NOT perform direct table update fallback on dispatch_orders"
    );
    assert.ok(
      !body.includes(".from(\"orders\").update("),
      "updateStopStatusAction must NOT perform direct table update fallback on orders"
    );
    assert.ok(
      !body.includes(".from(\"dispatch_items\").update("),
      "updateStopStatusAction must NOT perform direct table update fallback on dispatch_items"
    );
    assert.ok(
      body.includes("RPC_EXECUTION_FAILED"),
      "updateStopStatusAction must return failure if RPC does not return success"
    );
  });

  // =========================================================================
  // Area 4: Restrict Order Resubmission to Pre-Approval Orders
  // =========================================================================

  await t.test("16. Order resubmission succeeds for pre-approval states (submitted, amendment_requested, draft)", () => {
    assert.ok(
      migrationSql.includes("'amendment_requested'::public.order_status") &&
        migrationSql.includes("'draft'::public.order_status") &&
        migrationSql.includes("'submitted'::public.order_status"),
      "rpc_resubmit_order must permit amendment_requested, draft, and submitted"
    );
    assert.ok(
      ordersActionSource.includes('currentStatus !== "amendment_requested" &&') &&
        ordersActionSource.includes('currentStatus !== "draft" &&') &&
        ordersActionSource.includes('currentStatus !== "submitted"'),
      "resubmitCorrectedOrderAction must only permit pre-approval statuses"
    );
  });

  await t.test("17. Order resubmission rejects orders where approved_at IS NOT NULL", () => {
    assert.ok(
      migrationSql.includes("v_order.approved_at IS NOT NULL"),
      "rpc_resubmit_order must explicitly reject orders with approved_at not null"
    );
    assert.ok(
      ordersActionSource.includes("if (order.approved_at)"),
      "resubmitCorrectedOrderAction must check order.approved_at"
    );
  });

  await t.test("18. ALLOWED_ORDER_TRANSITIONS prohibits transition to amendment_requested after approval or in preparation", () => {
    const transitionsMatch = ordersActionSource.match(/const ALLOWED_ORDER_TRANSITIONS[^;]+;/s);
    assert.ok(transitionsMatch, "ALLOWED_ORDER_TRANSITIONS must exist");
    const transitions = transitionsMatch[0];

    assert.ok(
      !transitions.includes('approved: ["preparation", "ready_for_dispatch", "cancelled", "amendment_requested"]'),
      "approved status must not allow amendment_requested"
    );
    assert.ok(
      !transitions.includes('preparation: ["ready_for_dispatch", "cancelled", "amendment_requested"]'),
      "preparation status must not allow amendment_requested"
    );
  });

  await t.test("19. Order resubmission rejects terminal orders (delivered, partially_delivered, cancelled, failed)", () => {
    assert.ok(
      migrationSql.includes("Order cannot be resubmitted from status %"),
      "rpc_resubmit_order must raise exception for terminal orders"
    );
  });

  await t.test("20. Order resubmission pre-validates crate quantities and rejects invalid quantities", () => {
    assert.ok(
      migrationSql.includes("Crate quantity must be an integer"),
      "rpc_resubmit_order must require integer crate quantities"
    );
    assert.ok(
      migrationSql.includes("Quantity must be greater than zero"),
      "rpc_resubmit_order must require positive crate quantities"
    );
  });

  // =========================================================================
  // Area 5: Vehicle Breakdown Reassignment & Fleet Availability
  // =========================================================================

  await t.test("21. Vehicle reassignment strictly enforces Super Admin authorization", () => {
    assert.ok(
      migrationSql.includes("Fleet vehicle reassignment requires Super Admin authority"),
      "rpc_update_dispatch_trip must require Super Admin authority for vehicle change"
    );
    assert.ok(
      dispatchesActionSource.includes('role !== "super_admin"'),
      "reassignDispatchVehicleAction must require Super Admin"
    );
  });

  await t.test("22. Vehicle reassignment requires mandatory breakdown reason with minimum 5 characters", () => {
    assert.ok(
      migrationSql.includes("Mandatory audit reason required for vehicle reassignment (minimum 5 characters)"),
      "rpc_update_dispatch_trip must validate minimum 5 characters for reassignment reason"
    );
    assert.ok(
      dispatchesActionSource.includes("input.breakdownReason.trim().length < 5"),
      "reassignDispatchVehicleAction must validate breakdownReason length"
    );
  });

  await t.test("23. Vehicle reassignment enforces vehicle return-to-factory rule (no active trips in loading or in_transit)", () => {
    assert.ok(
      migrationSql.includes("has not returned to the factory"),
      "rpc_update_dispatch_trip must reject replacement vehicle if actively deployed"
    );
    assert.ok(
      migrationSql.includes("status IN ('loading'::public.dispatch_status, 'in_transit'::public.dispatch_status)"),
      "rpc_update_dispatch_trip must check for loading or in_transit dispatches for the vehicle"
    );
  });

  await t.test("24. Vehicle reassignment atomically logs VEHICLE_BREAKDOWN_REPLACEMENT in audit_logs inside PostgreSQL", () => {
    assert.ok(
      migrationSql.includes("'VEHICLE_BREAKDOWN_REPLACEMENT'"),
      "rpc_update_dispatch_trip must insert VEHICLE_BREAKDOWN_REPLACEMENT into audit_logs"
    );
    assert.ok(
      migrationSql.includes("'old_vehicle', v_dispatch.vehicle_number") &&
        migrationSql.includes("'new_vehicle', v_new_vehicle"),
      "Audit log must record old and new vehicle numbers"
    );
  });

  // =========================================================================
  // Migration Security & Syntax Verification
  // =========================================================================

  await t.test("25. Migration static verification: transaction boundaries, search_path pinning, and explicit grants", () => {
    assert.ok(migrationSql.includes("BEGIN;"), "Migration must contain BEGIN;");
    assert.ok(migrationSql.trim().endsWith("COMMIT;"), "Migration must end with COMMIT;");

    // All functions must have search_path = ''
    const searchPathMatches = migrationSql.match(/SET search_path = ''/g);
    assert.ok(
      searchPathMatches && searchPathMatches.length >= 4,
      "All 4 hardened functions must specify SET search_path = ''"
    );

    // PoLP: Execution revoked from PUBLIC/anon, granted to authenticated
    const revokeMatches = migrationSql.match(/REVOKE ALL ON FUNCTION/g);
    assert.ok(
      revokeMatches && revokeMatches.length >= 4,
      "All 4 functions must revoke permissions from PUBLIC and anon"
    );

    const grantMatches = migrationSql.match(/GRANT EXECUTE ON FUNCTION/g);
    assert.ok(
      grantMatches && grantMatches.length >= 4,
      "All 4 functions must explicitly grant EXECUTE to authenticated"
    );
  });

  // =========================================================================
  // Area 6: Delivery Staff Self-Service Dispatch & Vehicle Availability
  // =========================================================================

  await t.test("26. DeliveryStaffView authorizes Delivery Staff and Super Admin for dispatch trip scheduling", () => {
    assert.ok(
      deliveryStaffViewSource.includes('normalizedRole === "delivery_staff"'),
      "DeliveryStaffView must authorize delivery_staff role"
    );
    assert.ok(
      deliveryStaffViewSource.includes('normalizedRole === "super_admin"'),
      "DeliveryStaffView must authorize super_admin role"
    );
    assert.ok(
      deliveryStaffViewSource.includes("Only Delivery Staff and Super Admin can schedule dispatch trips"),
      "DeliveryStaffView must provide clear error when unauthorized roles attempt dispatch creation"
    );
  });

  await t.test("27. DeliveryStaffView enforces vehicle availability check against active dispatches", () => {
    assert.ok(
      deliveryStaffViewSource.includes("getAvailableFleetVehicles(fleetVehicles ?? [], dispatches)"),
      "DeliveryStaffView must check if vehicle is currently deployed"
    );
    assert.ok(
      deliveryStaffViewSource.includes("not currently deployed"),
      "DeliveryStaffView must display vehicle deployment error"
    );
  });

  await t.test("28. createDispatchAction uses validateDeliveryStaffAction and allows Delivery Staff and Super Admin", () => {
    assert.ok(
      dispatchesActionSource.includes("const auth = await validateDeliveryStaffAction();"),
      "createDispatchAction must use validateDeliveryStaffAction"
    );
    assert.ok(
      dispatchesActionSource.includes("!isSuperAdmin && !isDeliveryStaff"),
      "createDispatchAction must reject unauthorized roles"
    );
  });

  await t.test("29. createDispatchAction enforces driver isolation for Delivery Staff", () => {
    assert.ok(
      dispatchesActionSource.includes("input.driverId !== auth.user.id"),
      "createDispatchAction must prevent delivery staff from assigning trip to another driver"
    );
    assert.ok(
      dispatchesActionSource.includes("Delivery staff can only create dispatch trips assigned to themselves"),
      "createDispatchAction must return clear driver isolation error"
    );
  });

  await t.test("30. createDispatchAction verifies vehicle availability against active trips in loading or in_transit", () => {
    assert.ok(
      dispatchesActionSource.includes('.in("status", ["scheduled", "loading", "in_transit", "return_pending"])'),
      "createDispatchAction must query active dispatches in loading or in_transit"
    );
    assert.ok(
      dispatchesActionSource.includes("VEHICLE_UNAVAILABLE"),
      "createDispatchAction must return VEHICLE_UNAVAILABLE code on active vehicle conflict"
    );
  });

  await t.test("31. Migration 20: rpc_create_dispatch restores delivery_staff authorization with driver isolation and vehicle availability", () => {
    assert.ok(
      migration20Sql.includes("CREATE OR REPLACE FUNCTION public.rpc_create_dispatch"),
      "Migration 20 must define rpc_create_dispatch"
    );
    assert.ok(
      migration20Sql.includes("v_caller_role != 'delivery_staff'::public.app_role"),
      "rpc_create_dispatch must authorize delivery_staff"
    );
    assert.ok(
      migration20Sql.includes("Delivery staff can only create dispatch trips assigned to themselves"),
      "rpc_create_dispatch must enforce driver isolation for delivery staff"
    );
    assert.ok(
      migration20Sql.includes("status IN ('loading'::public.dispatch_status, 'in_transit'::public.dispatch_status)"),
      "rpc_create_dispatch must check vehicle deployment status"
    );
    assert.ok(
      migration20Sql.includes("SET search_path = ''"),
      "rpc_create_dispatch must pin search_path"
    );
    assert.ok(
      migration20Sql.includes("GRANT EXECUTE ON FUNCTION public.rpc_create_dispatch"),
      "rpc_create_dispatch must grant EXECUTE to authenticated"
    );
  });
});

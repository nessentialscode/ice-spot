import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();

// Load source and migration files
const migration20Path = path.join(
  rootDir,
  "supabase/migrations/20261120000001_restore_delivery_staff_self_service_dispatch.sql"
);
const migration20Sql = fs.readFileSync(migration20Path, "utf-8");

const dispatchesActionPath = path.join(rootDir, "src/lib/actions/dispatches.ts");
const dispatchesActionSource = fs.readFileSync(dispatchesActionPath, "utf-8");

const ordersActionPath = path.join(rootDir, "src/lib/actions/orders.ts");
const ordersActionSource = fs.readFileSync(ordersActionPath, "utf-8");

const deliveryViewPath = path.join(rootDir, "src/app/admin/delivery/DeliveryStaffView.tsx");
const deliveryViewSource = fs.readFileSync(deliveryViewPath, "utf-8");

const adminContextPath = path.join(rootDir, "src/context/AdminContext.tsx");
const adminContextSource = fs.readFileSync(adminContextPath, "utf-8");

test("IceSpot — Delivery Staff Self-Service Workflow End-to-End Suite", async (t) => {
  // =========================================================================
  // 1. Delivery Trip Creation Without Super Admin Authorization
  // =========================================================================
  await t.test("1. Delivery Staff can create trip independently without Super Admin authorization", () => {
    // Frontend authorization check
    assert.ok(
      deliveryViewSource.includes('normalizedRole === "delivery_staff"'),
      "DeliveryStaffView must authorize delivery_staff role for scheduling"
    );
    assert.ok(
      !deliveryViewSource.includes('if (!isSuperAdminRole)'),
      "DeliveryStaffView must not block delivery_staff with isSuperAdminRole"
    );

    // Server action authorization check
    assert.ok(
      dispatchesActionSource.includes("const auth = await validateDeliveryStaffAction();"),
      "createDispatchAction must use validateDeliveryStaffAction"
    );
    assert.ok(
      dispatchesActionSource.includes("isDeliveryStaff"),
      "createDispatchAction must explicitly handle isDeliveryStaff"
    );

    // Database RPC authorization check
    assert.ok(
      migration20Sql.includes("v_caller_role != 'delivery_staff'::public.app_role"),
      "rpc_create_dispatch must allow delivery_staff caller role"
    );
    assert.ok(
      !migration20Sql.includes("IF NOT public.is_super_admin() THEN\n        RAISE EXCEPTION 'Unauthorized: Only Super Admin can schedule dispatch trips"),
      "rpc_create_dispatch must not restrict creation solely to Super Admin"
    );
  });

  // =========================================================================
  // 2. Delivery Staff Starts and Manages Trip (Driver Isolation)
  // =========================================================================
  await t.test("2. Delivery Staff can start and manage trip with strict driver self-assignment", () => {
    // Driver self-assignment enforcement in server action
    assert.ok(
      dispatchesActionSource.includes("const targetDriverId = isDeliveryStaff"),
      "createDispatchAction must force targetDriverId to auth.user.id for delivery staff"
    );
    assert.ok(
      dispatchesActionSource.includes("input.driverId !== auth.user.id"),
      "createDispatchAction must reject if delivery staff attempts to assign another driver"
    );

    // Database RPC driver isolation
    assert.ok(
      migration20Sql.includes("p_delivery_staff_id := v_caller_id;"),
      "rpc_create_dispatch must force p_delivery_staff_id to caller ID for delivery staff"
    );
    assert.ok(
      migration20Sql.includes("Delivery staff can only create dispatch trips assigned to themselves"),
      "rpc_create_dispatch must raise exception if delivery staff attempts another driver assignment"
    );

    // Delivery staff trip progression in updateDispatchTripAction
    assert.ok(
      dispatchesActionSource.includes("existingDispatch.driver_id !== auth.user?.id"),
      "updateDispatchTripAction must enforce driver isolation"
    );
  });

  // =========================================================================
  // 3. Delivery Stop Status and Quantity Recording (Delivered Units)
  // =========================================================================
  await t.test("3. Delivery Staff can update stop status and record delivered quantities", () => {
    // Server action allows delivery staff for stop update
    assert.ok(
      dispatchesActionSource.includes('normalizedRole !== "super_admin" && normalizedRole !== "delivery_staff"'),
      "updateStopStatusAction must authorize delivery_staff"
    );
    assert.ok(
      dispatchesActionSource.includes("p_delivered_items: rpcDeliveredItems"),
      "updateStopStatusAction must pass delivered items payload to RPC"
    );

    // Database RPC updates dispatch_order_items
    assert.ok(
      migration20Sql.includes("quantity_delivered = v_qty_del,"),
      "rpc_update_delivery_stop must update quantity_delivered in dispatch_order_items"
    );
    assert.ok(
      migration20Sql.includes("delivered_at = pg_catalog.now(),"),
      "rpc_update_delivery_stop must record delivered_at timestamp"
    );
    assert.ok(
      migration20Sql.includes("delivered_by = v_caller_id,"),
      "rpc_update_delivery_stop must record delivered_by driver ID"
    );
  });

  // =========================================================================
  // 4. Damaged and Missing Quantities (Separately Recorded)
  // =========================================================================
  await t.test("4. Damaged and missing/shortage quantities are recorded separately with full manifest reconciliation", () => {
    // DeliveryStaffView separates delivered vs returned/shortage
    assert.ok(
      deliveryViewSource.includes("shortageQuantity: returnedCratesEquiv,"),
      "DeliveryStaffView must provide shortageQuantity"
    );
    assert.ok(
      deliveryViewSource.includes("returnedSticks"),
      "DeliveryStaffView must track returned sticks"
    );

    // Database RPC enforces quantitative reconciliation: delivered + shortage = loaded
    assert.ok(
      migration20Sql.includes("(v_qty_del + v_short_qty) != v_allocated_qty"),
      "rpc_update_delivery_stop must verify delivered + shortage = loaded"
    );
    assert.ok(
      migration20Sql.includes("quantity_short = v_short_qty,"),
      "rpc_update_delivery_stop must update quantity_short in dispatch_order_items"
    );
  });

  // =========================================================================
  // 5. Delivery Staff Completes Delivery Operations Without Super Admin Permission
  // =========================================================================
  await t.test("5. Delivery Staff can complete delivery operations without Super Admin permission", () => {
    // RPC caller verification allows assigned driver
    assert.ok(
      migration20Sql.includes("v_is_super_admin OR (v_dispatch.delivery_staff_id IS NOT NULL AND v_caller_id = v_dispatch.delivery_staff_id)"),
      "rpc_update_delivery_stop must allow assigned delivery staff without Super Admin permission"
    );

    // Fail closed: no optimistic success if server action fails
    assert.ok(
      adminContextSource.includes("if (!res.success) {") &&
      adminContextSource.includes("setDispatches(previousDispatches);"),
      "AdminContext must roll back previous state when stop update fails on server"
    );
  });

  // =========================================================================
  // 6. Parent Dispatch Status Lifecycle & Automatic Transition
  // =========================================================================
  await t.test("6. Parent dispatch status automatically updates to terminal status when all stops finish", () => {
    // Migration 20 rpc_update_delivery_stop evaluates all stops
    assert.ok(
      migration20Sql.includes("v_stop_summary.completed_stops = v_stop_summary.total_stops"),
      "rpc_update_delivery_stop must check if all stops on dispatch are completed"
    );
    assert.ok(
      migration20Sql.includes("SET status = 'completed'::public.dispatch_status,"),
      "rpc_update_delivery_stop must transition parent dispatch to completed"
    );
    assert.ok(
      migration20Sql.includes("completed_at = pg_catalog.now(),"),
      "rpc_update_delivery_stop must record completed_at on parent dispatch"
    );

    // AdminContext allCompleted includes partially-delivered
    assert.ok(
      adminContextSource.includes('s.status === "delivered" || s.status === "partially-delivered" || s.status === "failed"'),
      "AdminContext allCompleted must include partially-delivered stops"
    );
  });

  // =========================================================================
  // 7. Super Admin Can Subsequently Confirm Physical Receipt
  // =========================================================================
  await t.test("7. Super Admin can subsequently confirm physical receipt after Stage 1 delivery", () => {
    // confirmReceiptAction requires Super Admin or Branch Admin
    assert.ok(
      ordersActionSource.includes('normalizedRole === "delivery_staff"') &&
      ordersActionSource.includes("Delivery staff are not permitted to confirm physical receipt"),
      "confirmReceiptAction must strictly reject delivery_staff"
    );

    // rpc_confirm_receipt verifies Stage 1 completion and executes inventory reconciliation
    assert.ok(
      ordersActionSource.includes("Stage 1 incomplete: Delivery staff") &&
      ordersActionSource.includes("marked this specific stop as delivered"),
      "confirmReceiptAction requires Stage 1 delivery completion"
    );
    assert.ok(
      ordersActionSource.includes('rpc("rpc_confirm_receipt"'),
      "confirmReceiptAction invokes authoritative rpc_confirm_receipt"
    );
  });

  // =========================================================================
  // 8. Vehicle Return-to-Factory and Deployment Availability Guard
  // =========================================================================
  await t.test("8. Vehicles cannot be duplicated across active trips and become available only upon factory return", () => {
    // Frontend vehicle check
    assert.ok(
      deliveryViewSource.includes("getAvailableFleetVehicles(fleetVehicles ?? [], dispatches)"),
      "DeliveryStaffView must check if vehicle is currently deployed"
    );

    // Server action vehicle check
    assert.ok(
      dispatchesActionSource.includes('.in("status", ["scheduled", "loading", "in_transit", "return_pending"])'),
      "createDispatchAction must query active dispatches in loading or in_transit"
    );
    assert.ok(
      dispatchesActionSource.includes("VEHICLE_UNAVAILABLE"),
      "createDispatchAction must return VEHICLE_UNAVAILABLE code"
    );

    // In-database vehicle check in Migration 20
    assert.ok(
      migration20Sql.includes("AND status IN ('loading'::public.dispatch_status, 'in_transit'::public.dispatch_status)"),
      "rpc_create_dispatch must verify vehicle is not in loading or in_transit on another trip"
    );
  });

  // =========================================================================
  // 9. Unauthorized Users Cannot Mutate Other Drivers' Trips
  // =========================================================================
  await t.test("9. Unauthorized users and cross-driver mutations are strictly rejected", () => {
    // Delivery staff cannot modify another driver's dispatch trip
    assert.ok(
      dispatchesActionSource.includes("existingDispatch.driver_id !== auth.user?.id") &&
      dispatchesActionSource.includes("Unauthorized: You are not the assigned delivery driver for this dispatch trip"),
      "updateDispatchTripAction must block cross-driver trip modification"
    );

    // Delivery staff cannot modify another driver's delivery stop
    assert.ok(
      dispatchesActionSource.includes("dispatchRecord.driver_id !== auth.user?.id") &&
      dispatchesActionSource.includes("Unauthorized: You are not the assigned delivery driver for this dispatch"),
      "updateStopStatusAction must block cross-driver stop modification"
    );

    // Database RPC rpc_update_delivery_stop verifies caller is assigned driver or Super Admin
    assert.ok(
      migration20Sql.includes("IF NOT (v_is_super_admin OR (v_dispatch.delivery_staff_id IS NOT NULL AND v_caller_id = v_dispatch.delivery_staff_id)) THEN"),
      "rpc_update_delivery_stop must enforce driver ownership at database layer"
    );
  });

  // =========================================================================
  // 10. Super Admin Authority Retained for Vehicle Breakdown & Overrides
  // =========================================================================
  await t.test("10. Super Admin authority is strictly retained for vehicle breakdown reassignment", () => {
    // Frontend check
    assert.ok(
      deliveryViewSource.includes("Unauthorized: Fleet vehicle reassignment requires Super Admin authority"),
      "DeliveryStaffView must require Super Admin for vehicle reassignment"
    );

    // Server action check
    assert.ok(
      dispatchesActionSource.includes('role !== "super_admin"') &&
      dispatchesActionSource.includes("reassignDispatchVehicleAction"),
      "reassignDispatchVehicleAction must require Super Admin"
    );

    // Migration 20 check
    assert.ok(
      migration20Sql.includes("IF NOT v_is_super_admin THEN\n                RAISE EXCEPTION 'Unauthorized: Fleet vehicle reassignment requires Super Admin authority';"),
      "rpc_update_dispatch_trip must require Super Admin for vehicle reassignment"
    );
  });
});

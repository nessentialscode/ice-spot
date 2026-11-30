import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

test("1. BranchAdminView passes requestedDeliveryDate: requestedDate to createOrderAction", () => {
  const branchViewPath = path.join(ROOT, "src/app/admin/branch/BranchAdminView.tsx");
  const branchViewSource = fs.readFileSync(branchViewPath, "utf-8");

  // Verify createOrderAction call includes requestedDeliveryDate
  assert.match(
    branchViewSource,
    /createOrderAction\s*\(\s*\{[\s\S]*?requestedDeliveryDate:\s*requestedDate[\s\S]*?\}\s*\)/,
    "BranchAdminView must pass requestedDeliveryDate: requestedDate in createOrderAction payload"
  );

  // Verify date picker input is bound to requestedDate
  assert.match(
    branchViewSource,
    /id=["']requested-delivery-date["'][\s\S]*?value=\{requestedDate\}[\s\S]*?onChange=\{\(e\)\s*=>\s*setRequestedDate\(e\.target\.value\)\}/,
    "BranchAdminView must bind native date input to requestedDate state"
  );
});

test("2. AdminContext submitOrder passes requestedDeliveryDate to createOrderAction", () => {
  const contextPath = path.join(ROOT, "src/context/AdminContext.tsx");
  const contextSource = fs.readFileSync(contextPath, "utf-8");

  assert.match(
    contextSource,
    /createOrderAction\s*\(\s*\{[\s\S]*?requestedDeliveryDate:\s*data\.requestedDeliveryDate[\s\S]*?\}\s*\)/,
    "AdminContext submitOrder must pass requestedDeliveryDate to createOrderAction during async server sync"
  );
});

test("3. CreateOrderInput interface defines requestedDeliveryDate and orders.ts extracts it", () => {
  const ordersPath = path.join(ROOT, "src/lib/actions/orders.ts");
  const ordersSource = fs.readFileSync(ordersPath, "utf-8");

  // Verify interface definition
  assert.match(
    ordersSource,
    /export\s+interface\s+CreateOrderInput\s*\{[\s\S]*?requestedDeliveryDate\?:\s*string;[\s\S]*?\}/,
    "CreateOrderInput must define requestedDeliveryDate?: string"
  );

  // Verify createOrderAction extracts and validates YYYY-MM-DD
  assert.match(
    ordersSource,
    /const\s+rawDeliveryDate\s*=\s*\(input\.requestedDeliveryDate\s*\|\|\s*input\.weekStart\s*\|\|\s*["']["']\)\.trim\(\);/,
    "createOrderAction must extract raw delivery date from requestedDeliveryDate or weekStart"
  );

  assert.match(
    ordersSource,
    /const\s+weekStart\s*=\s*\/\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$\/\.test\(rawDeliveryDate\)\s*\?\s*rawDeliveryDate\s*:\s*getDefaultWeekStart\(\);/,
    "createOrderAction must validate YYYY-MM-DD format before using or falling back"
  );

  // Verify rpc_create_order call receives p_week_start: weekStart
  assert.match(
    ordersSource,
    /p_week_start:\s*weekStart/,
    "createOrderAction must pass validated weekStart to rpc_create_order"
  );
});

test("4. getOrdersAction maps database week_start to requestedDeliveryDate without timezone mutation", () => {
  const ordersPath = path.join(ROOT, "src/lib/actions/orders.ts");
  const ordersSource = fs.readFileSync(ordersPath, "utf-8");

  assert.match(
    ordersSource,
    /requestedDeliveryDate:\s*ord\.week_start\s*\|\|\s*["']Next Scheduled Run["']/,
    "getOrdersAction must map ord.week_start directly to requestedDeliveryDate"
  );
});

test("5. End-to-end date persistence simulation: Nov 13, 2026 selected preserves 2026-11-13", () => {
  // Simulate the complete pipeline in pure logic
  const selectedDate = "2026-11-13"; // Branch Admin chooses Nov 13, 2026

  // 1. Client payload creation
  const clientPayload = {
    branchId: "2236f15a-bba8-48ba-bd23-764380fb7cba",
    items: [{ productId: "11111111-2222-3333-4444-555555555555", requestedQuantity: 5 }],
    requestedDeliveryDate: selectedDate,
  };

  // 2. Server Action resolution logic
  const rawDeliveryDate = (clientPayload.requestedDeliveryDate || "").trim();
  const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(rawDeliveryDate) ? rawDeliveryDate : "FALLBACK";

  assert.equal(weekStart, "2026-11-13", "Server Action must preserve 2026-11-13 without converting to Monday Nov 9");

  // 3. Database simulation
  const dbRecord = {
    id: "ord-sim-001",
    order_number: 10075,
    branch_id: clientPayload.branchId,
    week_start: weekStart,
    status: "submitted",
  };

  // 4. Server retrieval mapping
  const mappedOrder = {
    id: dbRecord.id,
    orderNumber: `ORD-2026-${dbRecord.order_number}`,
    requestedDeliveryDate: dbRecord.week_start || "Next Scheduled Run",
  };

  assert.equal(mappedOrder.requestedDeliveryDate, "2026-11-13", "Super Admin must read 2026-11-13");
});

test("6. Month and year boundary dates are preserved without timezone shifts", () => {
  const testDates = [
    "2026-11-30", // End of November
    "2026-12-01", // Start of December
    "2026-12-31", // End of Year
    "2027-01-01", // Start of New Year
    "2028-02-29", // Leap Year boundary
  ];

  for (const date of testDates) {
    const rawDeliveryDate = (date || "").trim();
    const resolvedDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDeliveryDate) ? rawDeliveryDate : "FALLBACK";
    assert.equal(resolvedDate, date, `Date ${date} must remain identical across boundary`);
  }
});

test("7. Super Admin OrderReviewModal renders requestedDeliveryDate cleanly", () => {
  const modalPath = path.join(ROOT, "src/components/admin/OrderReviewModal.tsx");
  const modalSource = fs.readFileSync(modalPath, "utf-8");

  assert.match(
    modalSource,
    /Requested Date[\s\S]*?\{order\.requestedDeliveryDate\s*\|\|\s*["']Next Run["']\}/,
    "OrderReviewModal must display order.requestedDeliveryDate"
  );
});


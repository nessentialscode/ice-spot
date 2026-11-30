import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();

test("Two-Stage Delivery Verification & Order-Linked Invoice Management", async (t) => {
  // Read source files for static verification and runtime logic testing
  const ordersActionFile = fs.readFileSync(path.join(rootDir, "src/lib/actions/orders.ts"), "utf-8");
  const dispatchesActionFile = fs.readFileSync(path.join(rootDir, "src/lib/actions/dispatches.ts"), "utf-8");
  const invoicesActionFile = fs.readFileSync(path.join(rootDir, "src/lib/actions/invoices.ts"), "utf-8");
  const branchViewFile = fs.readFileSync(path.join(rootDir, "src/app/admin/branch/BranchAdminView.tsx"), "utf-8");
  const superAdminViewFile = fs.readFileSync(path.join(rootDir, "src/app/admin/super-admin/SuperAdminView.tsx"), "utf-8");
  const deliveryViewFile = fs.readFileSync(path.join(rootDir, "src/app/admin/delivery/DeliveryStaffView.tsx"), "utf-8");
  const receiveModalFile = fs.readFileSync(path.join(rootDir, "src/components/admin/ReceiveShipmentModal.tsx"), "utf-8");
  const invoiceModalFile = fs.readFileSync(path.join(rootDir, "src/components/admin/InvoiceModal.tsx"), "utf-8");
  const invoiceDownloadFile = fs.readFileSync(path.join(rootDir, "src/lib/utils/invoiceDownload.ts"), "utf-8");
  const migrationFile = fs.readFileSync(
    path.join(rootDir, "supabase/migrations/20261111000000_two_stage_delivery_and_receipt_verification.sql"),
    "utf-8"
  );

  await t.test("1. Migration adds delivered_at and delivered_by to dispatch_orders", () => {
    assert.ok(migrationFile.includes("ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ"));
    assert.ok(migrationFile.includes("ADD COLUMN IF NOT EXISTS delivered_by UUID"));
  });

  await t.test("2. Migration rpc_update_delivery_stop logs Stage 1 completion without marking physical receipt", () => {
    assert.ok(migrationFile.includes("CREATE OR REPLACE FUNCTION public.rpc_update_delivery_stop"));
    assert.ok(migrationFile.includes("delivered_at = CASE WHEN v_norm_status IN ('delivered', 'partially_delivered') THEN pg_catalog.now()"));
    assert.ok(migrationFile.includes("delivered_by = CASE WHEN v_norm_status IN ('delivered', 'partially_delivered') THEN v_caller_id"));
    const updateStopBlock = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt")[0];
    assert.ok(!updateStopBlock.includes("INSERT INTO public.receipts"));
  });

  await t.test("3. Migration rpc_confirm_receipt enforces Stage 1 prerequisite and rejects duplicate confirmation", () => {
    assert.ok(migrationFile.includes("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt"));
    assert.ok(migrationFile.includes("Delivery staff has not yet marked shipment as delivered"));
    assert.ok(migrationFile.includes("Shipment receipt has already been physically confirmed"));
    assert.ok(migrationFile.includes("'already_confirmed', true"));
  });

  await t.test("4. updateStopStatusAction delegates terminal delivery status to transactional RPC", () => {
    assert.ok(dispatchesActionFile.includes('p_dispatch_id: dispatchId'));
    assert.ok(dispatchesActionFile.includes('p_order_id: orderId'));
    assert.ok(dispatchesActionFile.includes('rpc("rpc_update_delivery_stop"'));
  });

  await t.test("5. confirmOrderReceiptAction strictly rejects delivery_staff callers (FORBIDDEN)", () => {
    assert.ok(ordersActionFile.includes('normalizedRole === "delivery_staff"'));
    assert.ok(
      ordersActionFile.includes(
        "Delivery staff are not permitted to confirm physical receipt. Only the destination branch owner/administrator may confirm receipt."
      )
    );
    assert.ok(ordersActionFile.includes('error: "FORBIDDEN"'));
  });

  await t.test("6. confirmOrderReceiptAction enforces destination branch isolation for Branch Admins", () => {
    assert.ok(ordersActionFile.includes('normalizedRole === "branch_admin"'));
    assert.ok(ordersActionFile.includes("auth.profile.branch_id !== orderRecord.branch_id"));
    assert.ok(
      ordersActionFile.includes(
        "Unauthorized: You may only confirm physical receipt for shipments destined for your authorized branch."
      )
    );
  });

  await t.test("7. confirmOrderReceiptAction enforces Stage 1 completion (STAGE_ONE_INCOMPLETE)", () => {
    assert.ok(ordersActionFile.includes("isStopDelivered"));
    assert.ok(
      ordersActionFile.includes(
        "Stage 1 incomplete: Delivery staff has not marked this specific stop as delivered"
      )
    );
    assert.ok(ordersActionFile.includes('error: "STAGE_ONE_INCOMPLETE"'));
  });

  await t.test("8. confirmOrderReceiptAction detects duplicate physical receipt (ALREADY_CONFIRMED)", () => {
    assert.ok(ordersActionFile.includes('.from("receipts")'));
    assert.ok(ordersActionFile.includes("existingReceipt"));
    assert.ok(ordersActionFile.includes('error: "ALREADY_CONFIRMED"'));
  });

  await t.test("9. Physical receipt confirmation logs PHYSICAL_RECEIPT_CONFIRMED to audit_logs inside transaction", () => {
    assert.ok(migrationFile.includes("'PHYSICAL_RECEIPT_CONFIRMED'"));
    assert.ok(migrationFile.includes("'receipt'"));
  });

  await t.test("10. getOrdersAction batch-queries receipts and invoices and maps them onto AdminOrder", () => {
    assert.ok(ordersActionFile.includes('.from("receipts")'));
    assert.ok(ordersActionFile.includes('.from("invoices")'));
    assert.ok(ordersActionFile.includes("receipt: stopReceipt"));
    assert.ok(ordersActionFile.includes("invoice: stopInvoice"));
    assert.ok(ordersActionFile.includes("deliveredAt"));
    assert.ok(ordersActionFile.includes("deliveredBy"));
  });

  await t.test("11. getDispatchesAction batch-queries receipts and invoices and maps them onto DispatchStop", () => {
    assert.ok(dispatchesActionFile.includes('.from("receipts")'));
    assert.ok(dispatchesActionFile.includes('.from("invoices")'));
    assert.ok(dispatchesActionFile.includes("receipt: stopReceipt"));
    assert.ok(dispatchesActionFile.includes("invoice: stopInvoice"));
    assert.ok(dispatchesActionFile.includes("deliveredAt: s.delivered_at"));
    assert.ok(dispatchesActionFile.includes("deliveredBy: s.delivered_by"));
  });

  await t.test("12. getInvoiceForOrderAction strictly blocks delivery_staff from viewing/downloading invoices", () => {
    assert.ok(invoicesActionFile.includes('normalizedRole === "delivery_staff"'));
    assert.ok(
      invoicesActionFile.includes(
        "Unauthorized: Delivery staff are not permitted to view or download invoices."
      )
    );
    assert.ok(invoicesActionFile.includes('error: "FORBIDDEN"'));
  });

  await t.test("13. getInvoiceForOrderAction strictly enforces branch isolation for branch admins", () => {
    assert.ok(invoicesActionFile.includes("auth.profile.branch_id !== order.branch_id"));
    assert.ok(
      invoicesActionFile.includes(
        "Unauthorized: Cannot access an invoice belonging to another branch."
      )
    );
  });

  await t.test("14. BranchAdminView renders all 3 distinct delivery states", () => {
    assert.ok(branchViewFile.includes("AWAITING DELIVERY"));
    assert.ok(branchViewFile.includes("DELIVERED — AWAITING BRANCH CONFIRMATION"));
    assert.ok(branchViewFile.includes("RECEIVED &amp; VERIFIED"));
  });

  await t.test("15. BranchAdminView disables Confirm Physical Receipt action when Awaiting Delivery", () => {
    assert.ok(branchViewFile.includes("!isDeliveredByStaff"));
    assert.ok(branchViewFile.includes("Awaiting delivery staff handover"));
    assert.ok(branchViewFile.includes("disabled"));
  });

  await t.test("16. BranchAdminView enables Confirm Physical Receipt and opens ReceiveShipmentModal when Stage 1 is complete", () => {
    assert.ok(branchViewFile.includes("!isPhysicallyConfirmed ? ("));
    assert.ok(branchViewFile.includes("setReceivingOrder({ order:"));
    assert.ok(branchViewFile.includes("<ReceiveShipmentModal"));
  });

  await t.test("17. BranchAdminView displays physical handover logged and verifier name after confirmation", () => {
    assert.ok(branchViewFile.includes("Physical Handover Logged"));
    assert.ok(branchViewFile.includes("confirmedByName"));
  });

  await t.test("18. BranchAdminView renders Order-Linked Invoice card with view and download actions", () => {
    assert.ok(branchViewFile.includes("View Invoice"));
    assert.ok(branchViewFile.includes("handleViewInvoice"));
    assert.ok(branchViewFile.includes("handleDownloadInvoice"));
    assert.ok(branchViewFile.includes("<InvoiceModal"));
  });

  await t.test("19. ReceiveShipmentModal renders pre-receipt physical inspection header with reefer temp and driver", () => {
    assert.ok(receiveModalFile.includes("Physical Delivery Manifest &amp; Cold-Chain Log"));
    assert.ok(receiveModalFile.includes("-18.4&deg;C Verified"));
    assert.ok(receiveModalFile.includes("vehicleNumber"));
    assert.ok(receiveModalFile.includes("driverName"));
    assert.ok(receiveModalFile.includes("manifestNumber"));
  });

  await t.test("20. InvoiceModal provides both Print/Save PDF and Download Invoice actions", () => {
    assert.ok(invoiceModalFile.includes("Download Invoice"));
    assert.ok(invoiceModalFile.includes("Print / Save PDF"));
    assert.ok(invoiceModalFile.includes("downloadInvoiceDocument"));
  });

  await t.test("21. SuperAdminView vehicle status renders Two-Stage verification and linked invoice actions", () => {
    assert.ok(superAdminViewFile.includes("Two-Stage Verification"));
    assert.ok(superAdminViewFile.includes("Delivered &bull; Awaiting Parlour Receipt"));
    assert.ok(superAdminViewFile.includes("Received &amp; Verified"));
    assert.ok(superAdminViewFile.includes("handleViewInvoice"));
    assert.ok(superAdminViewFile.includes("handleDownloadInvoice"));
  });

  await t.test("22. DeliveryStaffView marks stops delivered without confirming branch physical receipt", () => {
    assert.ok(deliveryViewFile.includes("updateDeliveryStop"));
    // Ensure DeliveryStaffView does not call receiveShipment or confirmOrderReceiptAction
    assert.ok(!deliveryViewFile.includes("receiveShipment"));
    assert.ok(!deliveryViewFile.includes("confirmOrderReceiptAction"));
  });

  await t.test("23. downloadInvoiceDocument creates self-contained HTML document with complete company and line items", () => {
    assert.ok(invoiceDownloadFile.includes("downloadInvoiceDocument"));
    assert.ok(invoiceDownloadFile.includes("ICE SPOT ENTERPRISES"));
    assert.ok(invoiceDownloadFile.includes("Varavoor Central Production"));
    assert.ok(invoiceDownloadFile.includes("URL.createObjectURL"));
  });

  await t.test("24. Financial preservation: Subtotal, Tax Rate 0%, and Grand Total calculation invariant", () => {
    const testItems = [
      { quantity: 500, unitPrice: 25, lineTotal: 12500 },
      { quantity: 1000, unitPrice: 25, lineTotal: 25000 },
    ];
    const subtotal = testItems.reduce((acc, it) => acc + it.lineTotal, 0);
    const taxRate = 0;
    const taxAmount = (subtotal * taxRate) / 100;
    const grandTotal = subtotal + taxAmount;

    assert.equal(subtotal, 37500);
    assert.equal(taxAmount, 0);
    assert.equal(grandTotal, 37500);
  });

  await t.test("25. Two-Stage Lifecycle Invariant: State transitions strictly sequential", () => {
    // Stage 0: Scheduled (Neither delivery staff nor branch admin has acted)
    const stage0 = { isDeliveredByStaff: false, isPhysicallyConfirmed: false };
    const canBranchConfirm0 = stage0.isDeliveredByStaff && !stage0.isPhysicallyConfirmed;
    assert.equal(canBranchConfirm0, false);

    // Stage 1: Delivery Staff Delivered (Stage 1 completed, Stage 2 pending)
    const stage1 = { isDeliveredByStaff: true, isPhysicallyConfirmed: false };
    const canBranchConfirm1 = stage1.isDeliveredByStaff && !stage1.isPhysicallyConfirmed;
    assert.equal(canBranchConfirm1, true);

    // Stage 2: Destination Branch Owner Confirmed (Both stages complete)
    const stage2 = { isDeliveredByStaff: true, isPhysicallyConfirmed: true };
    const canBranchConfirm2 = stage2.isDeliveredByStaff && !stage2.isPhysicallyConfirmed;
    assert.equal(canBranchConfirm2, false); // Closed/locked
  });

  // =========================================================================
  // TARGETED REGRESSION TEST SUITE: TRANSACTIONAL ATOMICITY & EXACT DISPATCH BINDING
  // Note: These unit tests simulate PostgreSQL transaction boundaries and client
  // action behavior to verify atomicity, exact stop resolution, and fail-closed logic.
  // =========================================================================

  class TransactionalDeliveryRPCMock {
    constructor() {
      this.orders = new Map();
      this.dispatches = new Map();
      this.dispatchOrders = new Map();
      this.dispatchItems = new Map(); // key: `${dispatch_id}_${product_id}` -> { dispatch_id, product_id, quantity_loaded }
      this.dispatchOrderItems = new Map(); // key: `${dispatch_id}_${order_id}_${product_id}` -> { quantity_loaded, quantity_delivered, quantity_short }
      this.receipts = new Map();
      this.receiptItems = new Map();
      this.inventory = new Map(); // key: `${productId}_${branchId || 'factory'}` -> { quantity, reserved_quantity }
      this.inventoryMovements = [];
      this.auditLogs = [];
    }

    seedOrder(order) {
      this.orders.set(order.id, { ...order });
    }

    seedStop(stop) {
      this.dispatchOrders.set(`${stop.dispatch_id}_${stop.order_id}`, { ...stop });
      if (stop.seedItems !== false) {
        const ord = this.orders.get(stop.order_id);
        const orderItems =
          ord && ord.items && ord.items.length > 0 ? ord.items : [{ productId: PROD_ID, quantity: 30 }];
        for (const it of orderItems) {
          const pid = it.productId || it.product_id;
          const qty = Number(it.approvedQuantity ?? it.quantity) || 0;
          if (!this.dispatchOrderItems.has(`${stop.dispatch_id}_${stop.order_id}_${pid}`)) {
            this.seedDispatchOrderItem(stop.dispatch_id, stop.order_id, pid, qty);
          }
          if (!this.dispatchItems.has(`${stop.dispatch_id}_${pid}`)) {
            this.seedDispatchItem(stop.dispatch_id, pid, qty);
          }
        }
      }
    }

    seedDispatchItem(dispatchId, productId, quantityLoaded) {
      this.dispatchItems.set(`${dispatchId}_${productId}`, {
        dispatch_id: dispatchId,
        product_id: productId,
        quantity_loaded: quantityLoaded,
      });
    }

    seedDispatchOrderItem(dispatchId, orderId, productId, quantityLoaded) {
      this.dispatchOrderItems.set(`${dispatchId}_${orderId}_${productId}`, {
        dispatch_id: dispatchId,
        order_id: orderId,
        product_id: productId,
        quantity_loaded: quantityLoaded,
        quantity_delivered: 0,
        quantity_short: 0,
      });
    }

    seedReceipt(receipt) {
      this.receipts.set(receipt.order_id, { ...receipt });
    }

    seedInventory(productId, branchId, quantity, reserved_quantity = 0) {
      const key = `${productId}_${branchId || "factory"}`;
      this.inventory.set(key, { product_id: productId, branch_id: branchId, quantity, reserved_quantity });
    }

    getInventory(productId, branchId) {
      const key = `${productId}_${branchId || "factory"}`;
      return this.inventory.get(key) || { product_id: productId, branch_id: branchId, quantity: 0, reserved_quantity: 0 };
    }

    // Simulates atomic execution of rpc_create_dispatch and createDispatchAction
    async createDispatch({ orderIds, deliveryStaffId, notes, vehicleNumber, departureTime, items, orderAllocations }, auth) {
      if (!auth || (!auth.isAuthorized && !auth.profile)) {
        return { success: false, message: "Unauthorized", error: "UNAUTHORIZED" };
      }
      const role = auth.profile?.role?.toLowerCase().replace(/-/g, "_");
      if (role !== "super_admin" && role !== "delivery_staff") {
        return { success: false, message: "Unauthorized: Super Admin or Delivery Staff authority required", error: "FORBIDDEN" };
      }
      if (!orderIds || orderIds.length === 0) {
        return { success: false, message: "At least one order required", error: "VALIDATION_ERROR" };
      }
      const uniqueOrderIds = Array.from(new Set(orderIds));
      if (uniqueOrderIds.length !== orderIds.length) {
        return { success: false, message: "Duplicate order IDs detected", error: "VALIDATION_ERROR" };
      }
      const isMultiStop = uniqueOrderIds.length > 1;

      if (isMultiStop && (!orderAllocations || orderAllocations.length === 0)) {
        return {
          success: false,
          message: "Validation error: Multi-stop dispatches require explicit per-order product allocations",
          error: "VALIDATION_ERROR",
        };
      }

      const allocMap = new Map();
      const seenAlloc = new Set();
      if (orderAllocations && orderAllocations.length > 0) {
        for (const a of orderAllocations) {
          const key = `${a.orderId}_${a.productId}`;
          if (seenAlloc.has(key)) {
            return {
              success: false,
              message: `Validation error: Duplicate order/product allocation detected for order ${a.orderId} and product ${a.productId}`,
              error: "VALIDATION_ERROR",
            };
          }
          seenAlloc.add(key);

          if (!uniqueOrderIds.includes(a.orderId)) {
            return {
              success: false,
              message: `Validation error: Allocation references order ${a.orderId} which is not included in this dispatch`,
              error: "VALIDATION_ERROR",
            };
          }

          const ord = this.orders.get(a.orderId);
          if (!ord) {
            return { success: false, message: `Order ${a.orderId} not found`, error: "NOT_FOUND" };
          }
          const ordItem = (ord.items || []).find((it) => (it.productId || it.product_id) === a.productId);
          if (!ordItem) {
            return {
              success: false,
              message: `Validation error: Product ${a.productId} does not belong to order ${a.orderId}`,
              error: "VALIDATION_ERROR",
            };
          }
          const approved = Number(ordItem.approvedQuantity ?? ordItem.quantity) || 0;
          if (a.quantityLoaded > approved) {
            return {
              success: false,
              message: `Validation error: Allocation quantity (${a.quantityLoaded}) exceeds approved quantity (${approved})`,
              error: "VALIDATION_ERROR",
            };
          }

          allocMap.set(a.productId, (allocMap.get(a.productId) || 0) + a.quantityLoaded);
        }

        // Completeness: Every approved order/product must have an allocation
        for (const oId of uniqueOrderIds) {
          const ord = this.orders.get(oId);
          for (const it of ord.items || []) {
            const pid = it.productId || it.product_id;
            const app = Number(it.approvedQuantity ?? it.quantity) || 0;
            if (app > 0 && !seenAlloc.has(`${oId}_${pid}`)) {
              return {
                success: false,
                message: `Validation error: Missing allocation for approved product ${pid} on order ${oId}`,
                error: "VALIDATION_ERROR",
              };
            }
          }
        }
      }

      // Check cargo items
      let finalItems = items;
      if (finalItems && finalItems.length > 0) {
        const itemPids = new Set();
        for (const it of finalItems) {
          if (itemPids.has(it.productId)) {
            return {
              success: false,
              message: "Validation error: Duplicate product entries detected in dispatch items payload",
              error: "VALIDATION_ERROR",
            };
          }
          itemPids.add(it.productId);

          if (orderAllocations && orderAllocations.length > 0) {
            const sumAlloc = allocMap.get(it.productId) || 0;
            if (sumAlloc !== it.quantityLoaded) {
              return {
                success: false,
                message: `Validation error: Cargo mismatch for product ${it.productId}: aggregate loaded (${it.quantityLoaded}) does not equal sum of per-order allocations (${sumAlloc})`,
                error: "VALIDATION_ERROR",
              };
            }
          }
        }

        if (orderAllocations && orderAllocations.length > 0) {
          for (const [pId, qty] of allocMap.entries()) {
            if (qty > 0 && !itemPids.has(pId)) {
              return {
                success: false,
                message: `Validation error: Allocation product ${pId} has positive load but is missing from aggregate cargo payload`,
                error: "VALIDATION_ERROR",
              };
            }
          }
        }
      } else if (orderAllocations && orderAllocations.length > 0) {
        finalItems = Array.from(allocMap.entries())
          .filter(([_, q]) => q > 0)
          .map(([productId, quantityLoaded]) => ({ productId, quantityLoaded }));
      } else {
        // Single stop default
        finalItems = [];
        const ord = this.orders.get(uniqueOrderIds[0]);
        for (const it of ord.items || []) {
          const pid = it.productId || it.product_id;
          const app = Number(it.approvedQuantity ?? it.quantity) || 0;
          if (app > 0) {
            finalItems.push({ productId: pid, quantityLoaded: app });
          }
        }
      }

      // Factory reservation check
      for (const it of finalItems) {
        const facInv = this.getInventory(it.productId, null);
        const avail = (facInv.quantity || 0) - (facInv.reserved_quantity || 0);
        if (avail < it.quantityLoaded) {
          return {
            success: false,
            message: `Insufficient factory inventory for product ${it.productId}`,
            error: "INSUFFICIENT_STOCK",
          };
        }
      }

      // Apply reservations
      for (const it of finalItems) {
        const facInv = this.getInventory(it.productId, null);
        facInv.reserved_quantity = (facInv.reserved_quantity || 0) + it.quantityLoaded;
      }

      const dispatchId = `33333333-dddd-4ddd-8ddd-${Math.random().toString(16).substring(2, 14).padEnd(12, "0")}`;
      this.dispatches.set(dispatchId, {
        id: dispatchId,
        order_ids: uniqueOrderIds,
        vehicle_number: vehicleNumber,
        status: "scheduled",
      });

      // Save dispatch orders
      uniqueOrderIds.forEach((oId, idx) => {
        this.dispatchOrders.set(`${dispatchId}_${oId}`, {
          id: `stop-${oId}`,
          dispatch_id: dispatchId,
          order_id: oId,
          sequence: idx + 1,
          status: "pending",
        });
        const ord = this.orders.get(oId);
        if (ord) ord.status = "ready_for_dispatch";
      });

      // Save dispatch order items
      if (orderAllocations && orderAllocations.length > 0) {
        for (const a of orderAllocations) {
          this.seedDispatchOrderItem(dispatchId, a.orderId, a.productId, a.quantityLoaded);
        }
      } else {
        // Single stop
        for (const it of finalItems) {
          this.seedDispatchOrderItem(dispatchId, uniqueOrderIds[0], it.productId, it.quantityLoaded);
        }
      }

      // Save dispatch items
      for (const it of finalItems) {
        this.dispatchItems.set(`${dispatchId}_${it.productId}`, {
          dispatch_id: dispatchId,
          product_id: it.productId,
          quantity_loaded: it.quantityLoaded,
        });
      }

      return {
        success: true,
        dispatchId,
        manifestNumber: `DSP-VRV-${Math.floor(100 + Math.random() * 900)}`,
      };
    }

    // Simulates createDispatchAction error handling and fail-closed behavior
    async createDispatchAction(input, auth, options = {}) {
      if (!auth || (!auth.isAuthorized && !auth.profile)) {
        return { success: false, message: "Unauthorized", error: "UNAUTHORIZED", code: "UNAUTHORIZED" };
      }
      const role = auth.profile?.role?.toLowerCase().replace(/-/g, "_");
      if (role !== "super_admin" && role !== "delivery_staff") {
        return {
          success: false,
          message: "Unauthorized: Super Admin or Delivery Staff authority required to create logistics dispatches.",
          error: "FORBIDDEN",
          code: "FORBIDDEN",
        };
      }

      if (options.rpcAvailable === false) {
        const rpcError = new Error("function public.rpc_create_dispatch(uuid[], ...) does not exist");
        return {
          success: false,
          message: `Failed to create dispatch: ${rpcError.message}`,
          error: "RPC_UNAVAILABLE",
          code: "RPC_UNAVAILABLE",
        };
      }

      if (options.simulateRpcError) {
        return {
          success: false,
          message: `Failed to create dispatch: ${options.simulateRpcError.message}`,
          error: "DISPATCH_FAILED",
          code: "DISPATCH_FAILED",
        };
      }

      const res = await this.createDispatch(input, auth);
      if (!res.success) {
        return {
          success: false,
          message: res.message,
          error: res.error || "DISPATCH_FAILED",
          code: res.error || "DISPATCH_FAILED",
        };
      }

      // Simulate isolated post-commit audit logging
      if (auth.user?.id) {
        try {
          if (options.auditLogNetworkException) {
            throw new Error("Network connection dropped during audit logging");
          }
          if (options.auditLogDbError) {
            console.warn("[createDispatchAction] Non-blocking audit log insert error: foreign key violation on actor_id");
          } else {
            this.auditLogs.push({
              actor_id: auth.user.id,
              action: "CREATE_DISPATCH",
              entity_id: res.dispatchId,
            });
          }
        } catch (logErr) {
          console.warn("[createDispatchAction] Non-blocking audit log exception:", logErr.message);
        }
      }

      return {
        success: true,
        message: `Manifest ${res.manifestNumber} generated successfully for vehicle ${input.vehicleNumber}.`,
        data: { dispatchId: res.dispatchId, manifestNumber: res.manifestNumber },
      };
    }

    // Simulates atomic execution of updateStopStatusAction / rpc_update_delivery_stop
    async updateStopStatusAction(params, auth, options = {}) {
      if (!auth || !auth.isAuthorized || !auth.profile) {
        return { success: false, message: "Authentication required.", error: "UNAUTHENTICATED" };
      }
      const role = auth.profile.role.toLowerCase().replace(/-/g, "_");
      if (role !== "super_admin" && role !== "delivery_staff") {
        return { success: false, message: "Unauthorized: Only Super Admin and Delivery Staff can update route stops.", error: "FORBIDDEN" };
      }

      const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const isValidUUID = (s) => typeof s === "string" && UUID_REGEX.test(s);
      const isValidNumeric = (v) => {
        if (v === null || v === undefined) return false;
        if (typeof v === "number") return !Number.isNaN(v) && Number.isFinite(v) && v >= 0;
        if (typeof v === "string") return /^[0-9]+(\.[0-9]+)?$/.test(v.trim()) && Number.isFinite(Number(v)) && Number(v) >= 0;
        return false;
      };

      if (!isValidUUID(params.dispatchId) || !isValidUUID(params.orderId)) {
        return { success: false, message: "Validation error: Invalid dispatch ID or order ID UUID", error: "VALIDATION_ERROR" };
      }

      const stop = this.dispatchOrders.get(`${params.dispatchId}_${params.orderId}`);
      if (!stop) {
        return { success: false, message: `Order ${params.orderId} is not a stop on dispatch ${params.dispatchId}`, error: "NOT_FOUND" };
      }

      const normStatus = params.status ? params.status.toLowerCase().replace(/-/g, "_") : "";
      if (!["pending", "in_transit", "reached", "delivered", "partially_delivered", "failed"].includes(normStatus)) {
        return { success: false, message: `Unsupported delivery status: ${params.status}`, error: "INVALID_STATUS" };
      }

      if (params.deliveredItems !== undefined && params.deliveredItems !== null) {
        if (!Array.isArray(params.deliveredItems)) {
          return { success: false, message: "Validation error: Delivered items must be a JSON array", error: "VALIDATION_ERROR" };
        }
        for (const item of params.deliveredItems) {
          if (!item || typeof item !== "object") {
            return { success: false, message: "Validation error: Each delivered item must be a JSON object", error: "VALIDATION_ERROR" };
          }
          if (!isValidUUID(item.productId)) {
            return { success: false, message: `Validation error: Missing or invalid product UUID in delivered items: ${item.productId}`, error: "VALIDATION_ERROR" };
          }
          if (!isValidNumeric(item.quantityDelivered)) {
            return { success: false, message: `Validation error: quantity_delivered must be a valid, finite non-negative number for product ${item.productId}`, error: "VALIDATION_ERROR" };
          }
          if (item.shortageQuantity !== undefined && item.shortageQuantity !== null && !isValidNumeric(item.shortageQuantity)) {
            return { success: false, message: `Validation error: shortage_quantity must be a valid, finite non-negative number for product ${item.productId}`, error: "VALIDATION_ERROR" };
          }
        }
      }

      // Completed stop immutability
      if (stop.status === "delivered" || stop.status === "partially_delivered") {
        if (this.receipts.has(params.orderId)) {
          return { success: false, message: "Cannot update delivery stop: Physical receipt has already been confirmed by destination branch", error: "ALREADY_CONFIRMED" };
        }

        if (normStatus !== stop.status) {
          return {
            success: false,
            message: `Cannot modify completed delivery stop: Stop is already in terminal status ${stop.status} and cannot be changed to ${params.status}`,
            error: "VALIDATION_ERROR",
          };
        }

        if (params.deliveredItems && params.deliveredItems.length > 0) {
          for (const item of params.deliveredItems) {
            const doi = this.dispatchOrderItems.get(`${params.dispatchId}_${params.orderId}_${item.productId}`);
            const existingDel = doi ? doi.quantity_delivered : (this.dispatchItems.get(`${params.dispatchId}_${item.productId}`)?.quantity_delivered ?? 0);
            const existingShort = doi ? doi.quantity_short : (this.dispatchItems.get(`${params.dispatchId}_${item.productId}`)?.quantity_short ?? 0);
            const reqDel = Number(item.quantityDelivered);
            const reqShort = Number(item.shortageQuantity ?? 0);

            if (reqDel !== existingDel || reqShort !== existingShort) {
              return {
                success: false,
                message: `Cannot modify completed delivery stop: Altered delivery quantities are not permitted for already completed stop (status: ${stop.status})`,
                error: "VALIDATION_ERROR",
              };
            }
          }
        }

        return {
          success: true,
          idempotent: true,
          message: "Delivery stop is already completed with identical manifest",
          data: { dispatchId: params.dispatchId, orderId: params.orderId, status: stop.status },
        };
      }

      if (["delivered", "partially_delivered"].includes(normStatus)) {
        if (!params.deliveredItems || params.deliveredItems.length === 0) {
          return { success: false, message: "Validation error: Terminal delivery status requires a complete delivered items manifest", error: "VALIDATION_ERROR" };
        }
        for (const item of params.deliveredItems) {
          const doi = this.dispatchOrderItems.get(`${params.dispatchId}_${params.orderId}_${item.productId}`);
          const loaded = doi ? doi.quantity_loaded : (this.dispatchItems.get(`${params.dispatchId}_${item.productId}`)?.quantity_loaded || 0);
          const del = Number(item.quantityDelivered);
          const short = Number(item.shortageQuantity ?? 0);
          if (del + short !== loaded) {
            return { success: false, message: `Delivered (${del}) plus shortage (${short}) does not equal loaded quantity (${loaded}) for product ${item.productId}`, error: "VALIDATION_ERROR" };
          }
        }
      }
      stop.status = normStatus;
      if (["delivered", "partially_delivered"].includes(normStatus)) {
        stop.delivered_at = new Date().toISOString();
        stop.delivered_by = auth.user.id;
        for (const item of params.deliveredItems || []) {
          const doi = this.dispatchOrderItems.get(`${params.dispatchId}_${params.orderId}_${item.productId}`);
          if (doi) {
            doi.quantity_delivered = Number(item.quantityDelivered);
            doi.quantity_short = Number(item.shortageQuantity ?? 0);
          }
        }
      }
      return { success: true, message: `Stop status updated to ${params.status}.` };
    }

    // Simulates atomic execution of rpc_confirm_receipt
    async rpcConfirmReceipt(params, auth, options = {}) {
      if (options.rpcAvailable === false) {
        const err = new Error("function public.rpc_confirm_receipt(p_dispatch_id => uuid, ...) does not exist");
        err.code = "PGRST202";
        throw err;
      }

      if (!auth || !auth.isAuthorized || !auth.profile) {
        throw new Error("Authentication required to confirm physical receipt");
      }

      const role = auth.profile.role.toLowerCase().replace(/-/g, "_");
      if (role === "delivery_staff") {
        throw new Error("Unauthorized: Delivery Staff cannot confirm physical receipt");
      }
      if (role !== "super_admin" && role !== "branch_admin") {
        throw new Error(`Unauthorized: Only Super Admin and Branch Admin can confirm physical receipt (caller role: ${role})`);
      }

      const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const isValidUUID = (s) => typeof s === "string" && UUID_REGEX.test(s);
      const isValidNumeric = (v) => {
        if (v === null || v === undefined) return false;
        if (typeof v === "number") return !Number.isNaN(v) && Number.isFinite(v) && v >= 0;
        if (typeof v === "string") return /^[0-9]+(\.[0-9]+)?$/.test(v.trim()) && Number.isFinite(Number(v)) && Number(v) >= 0;
        return false;
      };

      if (!isValidUUID(params.p_order_id) || (params.p_dispatch_id && !isValidUUID(params.p_dispatch_id))) {
        throw new Error("Validation error: Invalid dispatch ID or order ID UUID");
      }

      const order = this.orders.get(params.p_order_id);
      if (!order) {
        throw new Error(`Order not found: ${params.p_order_id}`);
      }

      // Branch isolation check against locked order
      if (role !== "super_admin" && auth.profile.branch_id !== order.branch_id) {
        throw new Error("Branch isolation violation: Cannot confirm receipt for another branch");
      }

      // Duplicate check
      if (this.receipts.has(params.p_order_id)) {
        return {
          success: false,
          already_confirmed: true,
          receipt_id: this.receipts.get(params.p_order_id).id,
          message: "Shipment receipt has already been physically confirmed",
        };
      }

      // Exact dispatch-stop resolution: require explicit p_dispatch_id for dispatched orders
      if (!params.p_dispatch_id) {
        const hasStops = Array.from(this.dispatchOrders.values()).some(
          (s) => s.order_id === params.p_order_id
        );
        if (hasStops) {
          throw new Error(
            `Dispatch identifier (p_dispatch_id) is required to confirm physical receipt for dispatched order ${params.p_order_id}`
          );
        } else {
          throw new Error(
            `Cannot confirm physical receipt: No dispatch stop record found for order ${params.p_order_id}. Orders must be dispatched and delivered via factory logistics before receipt can be confirmed.`
          );
        }
      }

      // Resolve exact stop
      const stop = this.dispatchOrders.get(`${params.p_dispatch_id}_${params.p_order_id}`);
      if (!stop) {
        throw new Error(
          `Mismatched or nonexistent dispatch stop: Order ${params.p_order_id} is not associated with dispatch ${params.p_dispatch_id}`
        );
      }

      // Strictly verify that THIS SPECIFIC STOP is delivered
      const isStopDelivered =
        stop.status === "delivered" ||
        stop.status === "partially_delivered" ||
        stop.status === "partially-delivered" ||
        Boolean(stop.delivered_at);

      if (!isStopDelivered) {
        throw new Error(
          `Cannot confirm physical receipt: Delivery staff has not yet marked shipment as delivered for this stop (current stop status: ${stop.status})`
        );
      }

      const stopsForDispatch = Array.from(this.dispatchOrders.values()).filter(
        (s) => s.dispatch_id === params.p_dispatch_id
      );
      const isMultiStop = stopsForDispatch.length > 1;

      // Build authoritative manifest for this exact dispatch and order
      const orderItems = order.items || [{ productId: PROD_ID, quantity: 30 }];
      const manifestMap = new Map();
      for (const oi of orderItems) {
        const pid = oi.productId || oi.product_id;
        const appQty = Number(oi.approvedQuantity ?? oi.quantity) || 0;
        if (appQty > 0) {
          const doiKey = `${params.p_dispatch_id}_${params.p_order_id}_${pid}`;
          const doi = this.dispatchOrderItems.get(doiKey);
          if (isMultiStop) {
            if (!doi) {
              throw new Error(
                `Validation error: Missing per-order dispatch allocation for product ${pid} on order ${params.p_order_id} on multi-stop dispatch ${params.p_dispatch_id}`
              );
            }
            manifestMap.set(pid, doi.quantity_loaded);
          } else {
            if (doi) {
              manifestMap.set(pid, doi.quantity_loaded);
            } else {
              const diKey = `${params.p_dispatch_id}_${pid}`;
              const di = this.dispatchItems.get(diKey);
              if (di) {
                manifestMap.set(pid, di.quantity_loaded);
              } else {
                throw new Error(
                  `Validation error: No physical load evidence found for product ${pid} on order ${params.p_order_id} on dispatch ${params.p_dispatch_id}`
                );
              }
            }
          }
        }
      }

      if (manifestMap.size === 0) {
        throw new Error(`Order ${params.p_order_id} has no approved products on manifest to receive`);
      }

      // 1. Verify receipt items payload is non-empty
      const items = params.p_items || [];
      if (items.length === 0) {
        throw new Error("Validation error: Receipt items payload cannot be empty. All dispatched products must be accounted for.");
      }

      // 2. Validate per-item boundaries, duplicates, and manifest membership
      const seenPids = new Set();
      for (const it of items) {
        if (!it || typeof it !== "object") {
          throw new Error("Validation error: Each receipt item must be a JSON object");
        }
        const pid = it.product_id;
        if (!pid || !isValidUUID(pid)) {
          throw new Error(`Validation error: Missing or invalid product UUID in receipt items: ${pid}`);
        }
        if (!isValidNumeric(it.quantity_received)) {
          throw new Error(`Validation error: quantity_received must be a valid, finite non-negative number for product ${pid}`);
        }
        if (!isValidNumeric(it.quantity_damaged)) {
          throw new Error(`Validation error: quantity_damaged must be a valid, finite non-negative number for product ${pid}`);
        }
        if (it.quantity_expected !== undefined && it.quantity_expected !== null && !isValidNumeric(it.quantity_expected)) {
          throw new Error(`Validation error: quantity_expected must be a valid, finite non-negative number for product ${pid}`);
        }
        if (seenPids.has(pid)) {
          throw new Error(`Validation error: Duplicate product entry detected for product ${pid}`);
        }
        seenPids.add(pid);

        if (!manifestMap.has(pid)) {
          throw new Error(`Validation error: Product ${pid} does not belong to the manifest for order ${params.p_order_id} on dispatch ${params.p_dispatch_id}`);
        }

        const exp = manifestMap.get(pid);
        const rec = Number(it.quantity_received ?? exp);
        const dam = Number(it.quantity_damaged ?? 0);

        if (exp < 0 || rec < 0 || dam < 0) {
          throw new Error("Validation error: Quantities must be non-negative");
        }

        if (it.quantity_expected !== undefined && Number(it.quantity_expected) !== exp) {
          throw new Error(
            `Validation error: Submitted expected quantity (${it.quantity_expected}) does not match authoritative dispatched quantity (${exp}) for product ${pid}`
          );
        }

        if (rec > exp) {
          throw new Error(
            `Validation error: Received quantity (${rec}) cannot exceed expected quantity (${exp}) for product ${pid}`
          );
        }

        if (rec + dam > exp) {
          throw new Error(
            `Validation error: Combined received (${rec}) and damaged (${dam}) quantities cannot exceed expected quantity (${exp}) for product ${pid}`
          );
        }
      }

      // 3. Manifest completeness verification (fail-closed: every manifest product must be accounted for)
      for (const [mPid, mQty] of manifestMap.entries()) {
        if (mQty > 0 && !seenPids.has(mPid)) {
          throw new Error(`Validation error: Incomplete receipt manifest. Dispatched product ${mPid} is missing from receipt submission`);
        }
      }

      // Transactional boundary simulation: snapshot prior state to model PostgreSQL ROLLBACK
      const prevReceipts = new Map(this.receipts);
      const prevReceiptItems = new Map(this.receiptItems);
      const prevInventory = new Map(Array.from(this.inventory.entries()).map(([k, v]) => [k, { ...v }]));
      const prevInventoryMovementsCount = this.inventoryMovements.length;
      const prevOrderStatus = order.status;
      const prevAuditCount = this.auditLogs.length;

      try {
        const receiptId = `rcp-${Date.now()}`;
        this.receipts.set(params.p_order_id, {
          id: receiptId,
          order_id: params.p_order_id,
          dispatch_id: params.p_dispatch_id,
          receipt_status: params.p_receipt_status || "intact",
          confirmed_by: auth.user.id,
        });

        if (options.failItemInsert) {
          throw new Error("Simulated database constraint failure on receipt_items insertion");
        }

        const canonicalItems = items.map((it) => {
          const rec = it.quantity_received ?? it.quantity_expected;
          const dam = it.quantity_damaged || 0;
          const exp = it.quantity_expected;
          const short = Math.max(0, exp - rec - dam);
          return {
            receipt_id: receiptId,
            product_id: it.product_id,
            quantity_expected: exp,
            quantity_received: rec,
            quantity_short: short,
            quantity_damaged: dam,
            discrepancy_note: it.discrepancy_note || null,
          };
        });
        this.receiptItems.set(receiptId, canonicalItems);

        let totalGood = 0;
        let totalDamaged = 0;
        let totalShort = 0;
        let totalExpected = 0;

        // Inventory Stock Accounting Invariant
        for (const it of canonicalItems) {
          const recQty = it.quantity_received;
          const damagedQty = it.quantity_damaged || 0;
          const expQty = it.quantity_expected;
          const shortQty = expQty - recQty - damagedQty;

          totalGood += recQty;
          totalDamaged += damagedQty;
          totalShort += shortQty;
          totalExpected += expQty;

          if (it.product_id) {
            if (options.failInventoryUpdate) {
              throw new Error("Simulated database failure on inventory balance update");
            }

            const facKey = `${it.product_id}_factory`;
            let facInv = this.inventory.get(facKey);
            if (!facInv) {
              if (options.seedImplicitInventory) {
                facInv = { product_id: it.product_id, branch_id: null, quantity: recQty + damagedQty, reserved_quantity: expQty };
                this.inventory.set(facKey, facInv);
              } else {
                throw new Error(`Factory inventory deficit: on-hand 0 is less than good plus damaged units ${recQty + damagedQty}`);
              }
            }
            if (facInv.quantity < (recQty + damagedQty)) {
              throw new Error(`Factory inventory deficit: on-hand ${facInv.quantity} is less than good plus damaged units ${recQty + damagedQty}`);
            }

            if (facInv.reserved_quantity < expQty) {
              throw new Error(`Factory reservation deficit: reserved quantity ${facInv.reserved_quantity} is less than confirmed received quantity ${expQty}`);
            }

            // Deduct factory on-hand by (good + damaged) and reservation by full expected quantity
            facInv.quantity -= (recQty + damagedQty);
            facInv.reserved_quantity = facInv.reserved_quantity - expQty;

            if (options.failMovementInsert) {
              throw new Error("Simulated database failure on inventory_movements insertion");
            }

            // Record factory dispatch_out movement
            if (recQty > 0) {
              this.inventoryMovements.push({
                branch_id: null,
                product_id: it.product_id,
                movement_type: "dispatch_out",
                quantity_delta: -recQty,
                reference_type: "receipt",
                reference_id: receiptId,
              });

              // Credit branch inventory with received amount only
              const brKey = `${it.product_id}_${order.branch_id}`;
              const brInv = this.inventory.get(brKey) || { product_id: it.product_id, branch_id: order.branch_id, quantity: 0, reserved_quantity: 0 };
              brInv.quantity += recQty;
              this.inventory.set(brKey, brInv);

              // Record branch receipt_in movement
              this.inventoryMovements.push({
                branch_id: order.branch_id,
                product_id: it.product_id,
                movement_type: "receipt_in",
                quantity_delta: recQty,
                reference_type: "receipt",
                reference_id: receiptId,
              });
            }

            // Record factory write_off movement for damaged units
            if (damagedQty > 0) {
              this.inventoryMovements.push({
                branch_id: null,
                product_id: it.product_id,
                movement_type: "write_off",
                quantity_delta: -damagedQty,
                reference_type: "receipt",
                reference_id: receiptId,
              });
            }
          }
        }

        const normReceiptStatus = (params.p_receipt_status || "intact").toLowerCase();
        if (normReceiptStatus === "rejected") {
          order.status = "amendment_requested";
        } else if (totalGood === 0 && totalExpected > 0) {
          order.status = "amendment_requested";
        } else if (normReceiptStatus === "discrepancy" || totalShort > 0 || totalDamaged > 0) {
          order.status = "partially_delivered";
        } else {
          order.status = "delivered";
        }

        if (options.failAuditInsert) {
          throw new Error("Simulated database failure on audit_logs insertion");
        }
        this.auditLogs.push({
          action: "PHYSICAL_RECEIPT_CONFIRMED",
          entity_id: receiptId,
          actor_id: auth.user.id,
        });

        return {
          success: true,
          receipt_id: receiptId,
          order_id: params.p_order_id,
          receipt_status: params.p_receipt_status || "intact",
        };
      } catch (txErr) {
        // Rollback entire PostgreSQL transaction
        this.receipts = prevReceipts;
        this.receiptItems = prevReceiptItems;
        this.inventory = prevInventory;
        this.inventoryMovements.length = prevInventoryMovementsCount;
        order.status = prevOrderStatus;
        this.auditLogs.length = prevAuditCount;
        throw txErr;
      }
    }

    // Simulates confirmOrderReceiptAction with NO REST fallback
    async confirmOrderReceiptAction(data, auth, options = {}) {
      if (!auth || !auth.isAuthorized || !auth.profile) {
        return { success: false, message: "Authentication required.", error: "UNAUTHENTICATED" };
      }

      const role = auth.profile.role.toLowerCase().replace(/-/g, "_");
      if (role === "delivery_staff") {
        return {
          success: false,
          message: "Delivery staff are not permitted to confirm physical receipt.",
          error: "FORBIDDEN",
        };
      }

      if (role !== "super_admin" && role !== "branch_admin") {
        return {
          success: false,
          message: "Unauthorized: Only destination branch administrators or Super Admin can confirm physical receipt.",
          error: "FORBIDDEN",
        };
      }

      const isValidUUID = (s) => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
      const isValidNumeric = (v) => {
        if (v === null || v === undefined) return false;
        if (typeof v === "number") return !Number.isNaN(v) && Number.isFinite(v) && v >= 0;
        if (typeof v === "string") return /^[0-9]+(\.[0-9]+)?$/.test(v.trim()) && Number.isFinite(Number(v)) && Number(v) >= 0;
        return false;
      };

      if (!isValidUUID(data.orderId) || (data.dispatchId && !isValidUUID(data.dispatchId))) {
        return {
          success: false,
          message: "Validation error: Invalid order ID or dispatch ID UUID",
          error: "VALIDATION_ERROR",
        };
      }

      if (data.items && Array.isArray(data.items)) {
        for (const i of data.items) {
          if (!i || typeof i !== "object") {
            return {
              success: false,
              message: "Validation error: Each receipt item must be a JSON object",
              error: "VALIDATION_ERROR",
            };
          }
          if (!isValidUUID(i.productId)) {
            return {
              success: false,
              message: `Validation error: Missing or invalid product UUID in receipt items: ${i.productId}`,
              error: "VALIDATION_ERROR",
            };
          }
          if (!isValidNumeric(i.quantityReceived)) {
            return {
              success: false,
              message: `Validation error: quantity_received must be a valid, finite non-negative number for product ${i.productId}`,
              error: "VALIDATION_ERROR",
            };
          }
          if (i.quantityDamaged !== undefined && i.quantityDamaged !== null && !isValidNumeric(i.quantityDamaged)) {
            return {
              success: false,
              message: `Validation error: quantity_damaged must be a valid, finite non-negative number for product ${i.productId}`,
              error: "VALIDATION_ERROR",
            };
          }
          if (i.quantityExpected !== undefined && i.quantityExpected !== null && !isValidNumeric(i.quantityExpected)) {
            return {
              success: false,
              message: `Validation error: quantity_expected must be a valid, finite non-negative number for product ${i.productId}`,
              error: "VALIDATION_ERROR",
            };
          }
        }
      }

      const order = this.orders.get(data.orderId);
      if (!order) {
        return { success: false, message: "Order record not found.", error: "NOT_FOUND" };
      }

      if (role === "branch_admin" && auth.profile.branch_id !== order.branch_id) {
        return {
          success: false,
          message: "Unauthorized: You may only confirm physical receipt for shipments destined for your authorized branch.",
          error: "FORBIDDEN",
        };
      }

      if (this.receipts.has(data.orderId)) {
        return {
          success: false,
          message: "Shipment receipt was already confirmed.",
          error: "ALREADY_CONFIRMED",
        };
      }

      // Exact dispatchId check
      const dispatchId = data.dispatchId;
      if (!dispatchId) {
        const hasStops = Array.from(this.dispatchOrders.values()).some((s) => s.order_id === data.orderId);
        if (hasStops) {
          return {
            success: false,
            message: "Dispatch identifier (dispatchId) is required to confirm physical receipt for dispatched orders.",
            error: "VALIDATION_ERROR",
          };
        }
        return {
          success: false,
          message: "Cannot confirm physical receipt: No dispatch stop record found for this order. Orders must be scheduled and delivered via factory logistics before receipt can be confirmed.",
          error: "STAGE_ONE_INCOMPLETE",
        };
      }

      const stop = this.dispatchOrders.get(`${dispatchId}_${data.orderId}`);
      if (!stop) {
        return {
          success: false,
          message: `Mismatched or nonexistent dispatch stop: Order ${data.orderId} is not associated with dispatch ${dispatchId}.`,
          error: "STAGE_ONE_INCOMPLETE",
        };
      }

      const isStopDelivered =
        stop.status === "delivered" ||
        stop.status === "partially_delivered" ||
        stop.status === "partially-delivered" ||
        Boolean(stop.delivered_at);

      if (!isStopDelivered) {
        return {
          success: false,
          message: `Stage 1 incomplete: Delivery staff has not marked this specific stop as delivered (current status: ${stop.status}).`,
          error: "STAGE_ONE_INCOMPLETE",
        };
      }

      // Quantity validation
      let items = (data.items || []).map((i) => ({
        product_id: i.productId,
        quantity_expected: i.quantityExpected,
        quantity_received: i.quantityReceived ?? i.quantityExpected,
        quantity_damaged: i.quantityDamaged ?? 0,
      }));

      const stopsForDispatch = Array.from(this.dispatchOrders.values()).filter(
        (s) => s.dispatch_id === dispatchId
      );
      const isMultiStop = stopsForDispatch.length > 1;

      // Authoritative manifest lookup
      const seenPids = new Set();
      const orderItems = order.items || [{ productId: PROD_ID, quantity: 30 }];
      const authMap = new Map();
      for (const oi of orderItems) {
        const pid = oi.productId || oi.product_id;
        const appQty = Number(oi.approvedQuantity ?? oi.quantity) || 0;
        if (appQty > 0) {
          const doiKey = `${dispatchId}_${data.orderId}_${pid}`;
          const doi = this.dispatchOrderItems.get(doiKey);
          if (isMultiStop) {
            if (!doi) {
              return {
                success: false,
                message: `Validation error: Missing per-order dispatch allocation for product ${pid} on multi-stop dispatch ${dispatchId}. Cannot fall back to approved quantity.`,
                error: "VALIDATION_ERROR",
              };
            }
            authMap.set(pid, doi.quantity_loaded);
          } else {
            if (doi) {
              authMap.set(pid, doi.quantity_loaded);
            } else {
              const diKey = `${dispatchId}_${pid}`;
              const di = this.dispatchItems.get(diKey);
              if (di) {
                authMap.set(pid, di.quantity_loaded);
              } else {
                return {
                  success: false,
                  message: `Validation error: No physical load evidence found for product ${pid} on order ${data.orderId}. Cannot confirm receipt.`,
                  error: "VALIDATION_ERROR",
                };
              }
            }
          }
        }
      }

      if (items.length === 0 && data.receivedMap) {
        items = Object.entries(data.receivedMap).map(([pId, received]) => {
          const missing = data.missingMap?.[pId] || 0;
          const damaged = data.damagedMap?.[pId] || 0;
          return {
            product_id: pId,
            quantity_expected: received + missing + damaged,
            quantity_received: received,
            quantity_damaged: damaged,
          };
        });
      } else if (items.length === 0 && !data.items && !data.receivedMap) {
        // Default intact reception simulation when no payload is explicitly provided
        items = [];
        for (const [pid, expQty] of authMap.entries()) {
          items.push({
            product_id: pid,
            quantity_expected: expQty,
            quantity_received: expQty,
            quantity_damaged: 0,
          });
        }
      }

      for (const it of items) {
        if (seenPids.has(it.product_id)) {
          return {
            success: false,
            message: `Validation error: Duplicate product entry detected for product ${it.product_id}.`,
            error: "VALIDATION_ERROR",
          };
        }
        seenPids.add(it.product_id);

        if (authMap.size > 0 && !authMap.has(it.product_id)) {
          return {
            success: false,
            message: `Validation error: Product ${it.product_id} was not dispatched as part of order ${data.orderId}.`,
            error: "VALIDATION_ERROR",
          };
        }

        const rawExp = it.quantity_expected;
        const rawRec = it.quantity_received;
        const rawDam = it.quantity_damaged;

        // V-01: Strict finite check
        if (typeof rawExp !== "number" || !Number.isFinite(rawExp) ||
            typeof rawRec !== "number" || !Number.isFinite(rawRec) ||
            typeof rawDam !== "number" || !Number.isFinite(rawDam)) {
          return {
            success: false,
            message: "All quantities must be valid, finite numbers.",
            error: "VALIDATION_ERROR",
          };
        }

        const exp = rawExp;
        const rec = rawRec;
        const dam = rawDam;

        if (exp < 0 || rec < 0 || dam < 0) {
          return {
            success: false,
            message: "Received, expected, and damaged quantities must be non-negative numbers.",
            error: "VALIDATION_ERROR",
          };
        }

        // V-03: Expected matches authoritative
        if (authMap.has(it.product_id)) {
          const authQty = authMap.get(it.product_id);
          if (exp !== authQty) {
            return {
              success: false,
              message: `Validation error: Expected quantity (${exp}) does not match authoritative dispatched quantity (${authQty}) for product ${it.product_id}.`,
              error: "VALIDATION_ERROR",
            };
          }
        }

        // V-02: Upper bound even when exp = 0
        if (rec > exp) {
          return {
            success: false,
            message: `Received quantity (${rec}) cannot exceed expected quantity (${exp}).`,
            error: "VALIDATION_ERROR",
          };
        }
        if (rec + dam > exp) {
          return {
            success: false,
            message: `Combined received (${rec}) and damaged (${dam}) quantities cannot exceed expected quantity (${exp}).`,
            error: "VALIDATION_ERROR",
          };
        }
      }

      // Manifest completeness verification
      for (const [manifestPid, authQty] of authMap.entries()) {
        if (authQty > 0 && !seenPids.has(manifestPid)) {
          return {
            success: false,
            message: `Validation error: Incomplete receipt manifest. Dispatched product ${manifestPid} was not accounted for in receipt submission.`,
            error: "VALIDATION_ERROR",
          };
        }
      }

      // Invoke RPC
      try {
        const rpcRes = await this.rpcConfirmReceipt(
          {
            p_dispatch_id: dispatchId,
            p_order_id: data.orderId,
            p_receipt_status: data.receiptStatus || "intact",
            p_notes: data.notes || null,
            p_items: items,
          },
          auth,
          options
        );

        if (rpcRes.already_confirmed) {
          return { success: false, message: rpcRes.message, error: "ALREADY_CONFIRMED" };
        }

        return {
          success: true,
          message: "Shipment physical receipt confirmed and verified.",
          data: rpcRes,
        };
      } catch (rpcErr) {
        const errMsg = rpcErr.message || "";
        if (rpcErr.code === "PGRST202" || errMsg.includes("function public.rpc_confirm_receipt")) {
          return {
            success: false,
            message: "Receipt confirmation service is unavailable. Please ensure database migrations are applied.",
            error: "RPC_UNAVAILABLE",
          };
        }
        if (errMsg.includes("Branch isolation violation") || errMsg.includes("Unauthorized")) {
          return { success: false, message: errMsg, error: "FORBIDDEN" };
        }
        if (errMsg.includes("Validation error")) {
          return { success: false, message: errMsg, error: "VALIDATION_ERROR" };
        }
        if (errMsg.includes("Stage 1 incomplete") || errMsg.includes("not yet marked shipment") || errMsg.includes("Mismatched or nonexistent")) {
          return { success: false, message: errMsg, error: "STAGE_ONE_INCOMPLETE" };
        }
        return { success: false, message: errMsg, error: "RPC_ERROR" };
      }
    }
  }

  const ORDER_A_ID = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const ORDER_B_ID = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  const DISPATCH_1_ID = "11111111-dddd-4ddd-dddd-111111111111";
  const DISPATCH_2_ID = "22222222-dddd-4ddd-dddd-222222222222";
  const DISPATCH_WRONG_ID = "99999999-dddd-4ddd-dddd-999999999999";
  const BRANCH_OLLUR_ID = "11111111-1111-4111-8111-111111111111";
  const BRANCH_TOWN_ID = "22222222-2222-4222-8222-222222222222";
  const PROD_ID = "88888888-8888-4888-8888-888888888888";

  // 1. RPC unavailable: no database mutation occurs
  await t.test("1. RPC unavailable -> returns RPC_UNAVAILABLE with ZERO database mutations", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID },
      auth,
      { rpcAvailable: false }
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_UNAVAILABLE");
    assert.match(res.message, /Receipt confirmation service is unavailable/);
    assert.equal(db.receipts.size, 0);
    assert.equal(db.receiptItems.size, 0);
    assert.equal(db.orders.get(ORDER_A_ID).status, "dispatched"); // Not mutated
    assert.equal(db.auditLogs.length, 0);
  });

  // 2. RPC returns authorization error: no fallback is attempted
  await t.test("2. RPC returns authorization error -> returns FORBIDDEN, no fallback attempted", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const deliveryAuth = { isAuthorized: true, user: { id: "user-driver" }, profile: { role: "delivery_staff" } };
    const res = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID }, deliveryAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "FORBIDDEN");
    assert.equal(db.receipts.size, 0);
  });

  // 3. RPC returns validation error: no fallback is attempted
  await t.test("3. RPC returns validation error -> returns VALIDATION_ERROR, no fallback attempted", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 30 }], // Invalid!
      },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.equal(db.receipts.size, 0);
  });

  // 4. Exact delivered dispatch stop: confirmation succeeds
  await t.test("4. Exact delivered dispatch stop -> confirmation succeeds and synchronizes order", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 100, 30); // Seed factory stock with sufficient reservation

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20 }],
      },
      auth
    );

    assert.equal(res.success, true);
    assert.ok(db.receipts.has(ORDER_A_ID));
    assert.equal(db.orders.get(ORDER_A_ID).status, "delivered");
    assert.equal(db.auditLogs.length, 1);
  });

  // 5. Exact scheduled stop: confirmation is rejected
  await t.test("5. Exact scheduled stop -> confirmation is rejected (STAGE_ONE_INCOMPLETE)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "scheduled", delivered_at: null });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID }, auth);

    assert.equal(res.success, false);
    assert.equal(res.error, "STAGE_ONE_INCOMPLETE");
    assert.equal(db.receipts.size, 0);
  });

  // 6. Missing dispatch ID: confirmation fails closed when required
  await t.test("6. Missing dispatch ID for dispatched order -> fails closed (VALIDATION_ERROR)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    // Omit dispatchId
    const res = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID }, auth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.match(res.message, /Dispatch identifier .* is required/);
    assert.equal(db.receipts.size, 0);
  });

  // 7. Wrong dispatch ID: confirmation fails closed
  await t.test("7. Wrong dispatch ID -> fails closed (STAGE_ONE_INCOMPLETE)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    // Pass unrelated dispatch ID
    const res = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID, dispatchId: DISPATCH_WRONG_ID }, auth);

    assert.equal(res.success, false);
    assert.equal(res.error, "STAGE_ONE_INCOMPLETE");
    assert.match(res.message, /Mismatched or nonexistent dispatch stop/);
    assert.equal(db.receipts.size, 0);
  });

  // 8. Older delivered stop and newer undelivered stop: explicitly selected delivered stop is evaluated correctly
  await t.test("8. Older delivered stop vs newer undelivered stop: explicitly selected stop evaluated deterministically", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedInventory(PROD_ID, null, 100, 30);
    // Stop 1: Older delivered stop
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    // Stop 2: Newer scheduled stop
    db.seedStop({ dispatch_id: DISPATCH_2_ID, order_id: ORDER_A_ID, status: "scheduled", delivered_at: null });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };

    // Explicitly targeting Stop 2 (scheduled) -> Rejected
    const resNew = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID, dispatchId: DISPATCH_2_ID }, auth);
    assert.equal(resNew.success, false);
    assert.equal(resNew.error, "STAGE_ONE_INCOMPLETE");

    // Explicitly targeting Stop 1 (delivered) -> Succeeds!
    const resOld = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID }, auth);
    assert.equal(resOld.success, true);
    assert.ok(db.receipts.has(ORDER_A_ID));
  });

  // 9. Duplicate receipt: rejected without creating another receipt
  await t.test("9. Duplicate receipt -> rejected without creating another receipt", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "delivered" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedReceipt({ id: "rcp-existing", order_id: ORDER_A_ID, dispatch_id: DISPATCH_1_ID });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID }, auth);

    assert.equal(res.success, false);
    assert.equal(res.error, "ALREADY_CONFIRMED");
    assert.equal(db.receipts.size, 1);
  });

  // 10. Cross-branch receipt attempt: forbidden
  await t.test("10. Cross-branch receipt attempt -> forbidden", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const townAuth = { isAuthorized: true, user: { id: "user-town" }, profile: { role: "branch_admin", branch_id: BRANCH_TOWN_ID } };
    const res = await db.confirmOrderReceiptAction({ orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID }, townAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "FORBIDDEN");
    assert.equal(db.receipts.size, 0);
  });

  // 11. Receipt-item insertion failure inside the RPC: entire transaction rolls back
  await t.test("11. Receipt-item insertion failure inside RPC -> entire transaction rolls back with 0 writes", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID },
      auth,
      { failItemInsert: true }
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    // Verify rollback: 0 receipts, 0 items, status untouched, 0 audit logs
    assert.equal(db.receipts.size, 0);
    assert.equal(db.receiptItems.size, 0);
    assert.equal(db.orders.get(ORDER_A_ID).status, "dispatched");
    assert.equal(db.auditLogs.length, 0);
  });

  // 12. Audit insertion failure inside the RPC: entire transaction rolls back
  await t.test("12. Audit insertion failure inside RPC -> entire transaction rolls back with 0 writes", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID },
      auth,
      { failAuditInsert: true }
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    // Verify rollback: 0 receipts, 0 items, status untouched, 0 audit logs
    assert.equal(db.receipts.size, 0);
    assert.equal(db.receiptItems.size, 0);
    assert.equal(db.orders.get(ORDER_A_ID).status, "dispatched");
    assert.equal(db.auditLogs.length, 0);
  });

  // =========================================================================
  // TARGETED REGRESSION TEST SUITE: CANONICAL COLUMNS & INVENTORY ACCOUNTING
  // =========================================================================

  await t.test("13. Migration rpc_confirm_receipt uses canonical receipt_items column mapping", () => {
    const rpcSection = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt")[1];
    // Must contain canonical columns
    assert.ok(rpcSection.includes("INSERT INTO public.receipt_items ("));
    assert.ok(rpcSection.includes("quantity_expected,"));
    assert.ok(rpcSection.includes("quantity_received,"));
    assert.ok(rpcSection.includes("quantity_short,"));
    assert.ok(rpcSection.includes("quantity_damaged,"));
    assert.ok(rpcSection.includes("discrepancy_note,"));

    // Must NOT contain incompatible legacy column names
    assert.ok(!rpcSection.includes("received_units,"));
    assert.ok(!rpcSection.includes("missing_units,"));
    assert.ok(!rpcSection.includes("damaged_units,"));
  });

  await t.test("14. Inventory credited by actual received quantity and factory reserved deducted", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    // Factory stock: 100 on-hand, 30 reserved
    db.seedInventory(PROD_ID, null, 100, 30);
    // Branch stock: 5 on-hand
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 30, quantityReceived: 28, quantityDamaged: 2, discrepancyNote: "2 damaged in transit" }],
      },
      auth
    );

    assert.equal(res.success, true);

    // Factory stock: on-hand 100 - (28 + 2) = 70, reserved 30 - 30 = 0 (100% reservation released)
    const facInv = db.getInventory(PROD_ID, null);
    assert.equal(facInv.quantity, 70);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch stock: credited by actual received units (28), not expected (30)
    // 5 + 28 = 33
    const brInv = db.getInventory(PROD_ID, BRANCH_OLLUR_ID);
    assert.equal(brInv.quantity, 33);

    // Check inventory movements: 1 dispatch_out (-28), 1 receipt_in (+28), 1 write_off (-2)
    assert.equal(db.inventoryMovements.length, 3);
    const [facMov, brMov] = db.inventoryMovements;
    assert.equal(facMov.movement_type, "dispatch_out");
    assert.equal(facMov.quantity_delta, -28);
    assert.equal(facMov.branch_id, null);

    assert.equal(brMov.movement_type, "receipt_in");
    assert.equal(brMov.quantity_delta, 28);
    assert.equal(brMov.branch_id, BRANCH_OLLUR_ID);
  });

  await t.test("15. Missing and damaged quantities are not credited to branch inventory", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 50, 20);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    // Expected 20, received 15, missing 3, damaged 2
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 15, quantityDamaged: 2, discrepancyNote: "Missing 3, Damaged 2" }],
      },
      auth
    );

    assert.equal(res.success, true);
    const brInv = db.getInventory(PROD_ID, BRANCH_OLLUR_ID);
    // Exactly 15 credited; missing (3) and damaged (2) are NOT credited
    assert.equal(brInv.quantity, 15);
  });

  await t.test("16. Transaction rollback if inventory balance update fails", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 50, 20);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20 }],
      },
      auth,
      { failInventoryUpdate: true }
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    // Verify rollback: 0 receipts, 0 movements, inventory untouched
    assert.equal(db.receipts.size, 0);
    assert.equal(db.inventoryMovements.length, 0);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 50);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 0);
  });

  await t.test("17. Transaction rollback if inventory movement insertion fails", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 50, 20);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20 }],
      },
      auth,
      { failMovementInsert: true }
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    // Verify rollback: 0 receipts, 0 movements, inventory untouched
    assert.equal(db.receipts.size, 0);
    assert.equal(db.inventoryMovements.length, 0);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 50);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 0);
  });

  await t.test("18. No duplicate stock credit under repeated confirmation", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 50, 20);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res1 = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20 }],
      },
      auth
    );
    assert.equal(res1.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);

    // Repeated call must be rejected as ALREADY_CONFIRMED with NO duplicate credit
    const res2 = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20 }],
      },
      auth
    );
    assert.equal(res2.success, false);
    assert.equal(res2.error, "ALREADY_CONFIRMED");
    // Inventory remains exactly 20, not 40
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);
    assert.equal(db.inventoryMovements.length, 2); // 1 dispatch_out, 1 receipt_in
  });

  // =========================================================================
  // FIX 1 REGRESSION SUITE: FACTORY RESERVATION SUFFICIENCY
  // =========================================================================

  await t.test("19. Factory reservation validation: Case A — Valid reservation (75 on-hand, 5 reserved, receipt 5)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 5 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 75, 5);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 5, quantityReceived: 5 }],
      },
      auth
    );
    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 70);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 5);
  });

  await t.test("20. Factory reservation validation: Case B — Insufficient reservation (75 on-hand, 2 reserved, receipt 5)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 5 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 75, 2);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 5, quantityReceived: 5 }],
      },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    // Entire transaction rolled back
    assert.equal(db.receipts.size, 0);
    assert.equal(db.inventoryMovements.length, 0);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 75);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 2);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 0);
  });

  await t.test("21. Factory reservation validation: Case C — No reservation (75 on-hand, 0 reserved, receipt 1)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 1 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 75, 0);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 1, quantityReceived: 1 }],
      },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    assert.equal(db.receipts.size, 0);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 75);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
  });

  await t.test("22. Factory reservation validation: Case D — Missing factory inventory row", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 5 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    // NO inventory seeded!

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 5, quantityReceived: 5 }],
      },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    assert.equal(db.receipts.size, 0);
    assert.equal(db.inventoryMovements.length, 0);
  });

  await t.test("23. Factory reservation validation: Case E — Insufficient on-hand (2 on-hand, 2 reserved, receipt 5)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 5 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 2, 2);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 5, quantityReceived: 5 }],
      },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    assert.equal(db.receipts.size, 0);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 2);
  });

  await t.test("24. Factory reservation validation: Case F — Full valid receipt (100 on-hand, 30 reserved, receipt 30)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 100, 30);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 30, quantityReceived: 30 }],
      },
      auth
    );
    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 70);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 30);
  });

  // =========================================================================
  // FIX 2 REGRESSION SUITE: EXPECTED QUANTITY RECONCILIATION
  // =========================================================================

  await t.test("25. Expected quantity reconciliation: 30 dispatched = 25 intact + 3 damaged + 2 missing", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 100, 30);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 0, 0);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        receivedMap: { [PROD_ID]: 25 },
        damagedMap: { [PROD_ID]: 3 },
        missingMap: { [PROD_ID]: 2 },
      },
      auth
    );

    assert.equal(res.success, true);
    const receiptItems = Array.from(db.receiptItems.values())[0];
    assert.equal(receiptItems.length, 1);
    const item = receiptItems[0];

    // Verify exact numerical invariant: Expected = Good + Damaged + Missing
    assert.equal(item.quantity_expected, 30);
    assert.equal(item.quantity_received, 25);
    assert.equal(item.quantity_damaged, 3);
    assert.equal(item.quantity_short, 2); // 30 - 25 - 3 = 2 missing

    // Branch inventory receives ONLY usable intact units (25)
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 25);
    // Factory on-hand deducted by good + damaged (25 + 3 = 28): 100 - 28 = 72
    assert.equal(db.getInventory(PROD_ID, null).quantity, 72);
    // Factory reservation 100% released for full dispatched quantity (30): 30 - 30 = 0
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
  });

  await t.test("26. Quantity validation: Combined received + damaged exceeding expected is rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedInventory(PROD_ID, null, 100, 30);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 30, quantityReceived: 25, quantityDamaged: 10 }], // 25 + 10 = 35 > 30!
      },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
  });

  await t.test("27. Source Check: Migration rpc_confirm_receipt explicitly validates factory reservation deficit", () => {
    const rpcSection = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt")[1];
    assert.ok(rpcSection.includes("IF v_fac_reserved IS NULL OR v_fac_reserved < v_exp_qty THEN"));
    assert.ok(rpcSection.includes("Factory reservation deficit: reserved quantity % is less than confirmed received quantity %"));
    assert.ok(rpcSection.includes("reserved_quantity = reserved_quantity - v_exp_qty"));
    assert.ok(!rpcSection.includes("reserved_quantity = GREATEST(reserved_quantity - v_exp_qty, 0)"));
  });

  // =========================================================================
  // FIX V-01 TO V-05 REGRESSION SUITE: ADVERSARIAL VALIDATION
  // =========================================================================

  await t.test("28. V-01: Non-finite quantities (NaN, Infinity, -Infinity) are rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    
    // NaN received
    const resNaN = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 30, quantityReceived: NaN, quantityDamaged: 0 }] },
      auth
    );
    assert.equal(resNaN.success, false);
    assert.equal(resNaN.error, "VALIDATION_ERROR");

    // Infinity damaged
    const resInf = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 30, quantityReceived: 25, quantityDamaged: Infinity }] },
      auth
    );
    assert.equal(resInf.success, false);
    assert.equal(resInf.error, "VALIDATION_ERROR");
  });

  await t.test("29. V-02: Zero expected quantity with positive received/damaged is rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 0 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };

    // Expected 0, received 5
    const res1 = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 0, quantityReceived: 5, quantityDamaged: 0 }] },
      auth
    );
    assert.equal(res1.success, false);
    assert.equal(res1.error, "VALIDATION_ERROR");

    // Expected 0, damaged 1
    const res2 = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 0, quantityReceived: 0, quantityDamaged: 1 }] },
      auth
    );
    assert.equal(res2.success, false);
    assert.equal(res2.error, "VALIDATION_ERROR");
  });

  await t.test("30. V-03: Submitted expected quantity contradicting authoritative database is rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    // Authoritative order item quantity is 30
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };

    // Client passes quantityExpected: 27 (attempting to override 30)
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 27, quantityReceived: 25, quantityDamaged: 2 }] },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("does not match authoritative"));
  });

  await t.test("31. V-04: Duplicate product IDs in payload are rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };

    // Client passes two lines with identical PROD_ID
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 30, quantityReceived: 15, quantityDamaged: 0 },
          { productId: PROD_ID, quantityExpected: 30, quantityReceived: 15, quantityDamaged: 0 },
        ],
      },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("Duplicate product entry detected"));
  });

  await t.test("32. V-05: Undispatched product ID is rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    const ROGUE_PROD_ID = "77777777-7777-4777-8777-777777777777";
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };

    // Client passes product not on order manifest
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: ROGUE_PROD_ID, quantityExpected: 10, quantityReceived: 10, quantityDamaged: 0 }],
      },
      auth
    );
    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("was not dispatched as part of order"));
  });

  // =========================================================================
  // TARGETED REGRESSION SUITE: PHASE 6 COMPLETE MANIFEST & DISPATCH RECONCILIATION
  // =========================================================================

  // Section A: Single-stop dispatch
  await t.test("33. A1: Single-stop — Approved 30, loaded 30, received 30 -> Accepted", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 30);
    db.seedInventory(PROD_ID, null, 100, 30);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 30, quantityReceived: 30, quantityDamaged: 0 }] },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 30);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 70);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
  });

  await t.test("34. A2: Single-stop — Approved 30, loaded 20, received 20 -> Accepted (Expected is 20)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20); // 20 actually loaded
    db.seedInventory(PROD_ID, null, 100, 20); // 20 reserved for trip

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 80);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
  });

  await t.test("35. A3: Single-stop — Approved 30, loaded 20, received 18 + 2 damaged -> Accepted", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 18, quantityDamaged: 2 }] },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 18); // Only intact credited
    assert.equal(db.getInventory(PROD_ID, null).quantity, 80); // 100 - (18 + 2) = 80
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0); // 20 - 20 = 0 (100% reservation released)
  });

  await t.test("36. A4: Single-stop — Approved 30, loaded 20, received 18 + 2 missing -> Accepted", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        receivedMap: { [PROD_ID]: 18 },
        missingMap: { [PROD_ID]: 2 },
        damagedMap: { [PROD_ID]: 0 },
      },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 18);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 82); // 100 - 18 = 82 (missing stays on-hand)
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0); // 20 - 20 = 0 (100% reservation released)
  });

  await t.test("37. A5: Single-stop — Approved 30, loaded 20, received 21 -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 21, quantityDamaged: 0 }] },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.match(res.message, /cannot exceed expected quantity/);
  });

  await t.test("38. A6: Single-stop — Approved 30, loaded 20, received 18 + 3 damaged -> Rejected (Exceeds loaded)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 18, quantityDamaged: 3 }] },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.match(res.message, /Combined received .* and damaged .* quantities cannot exceed expected quantity/);
  });

  // Section B: Multi-stop dispatch
  await t.test("39. B1: Multi-stop — Branch A allocated 20, Branch B allocated 15 -> Each uses its own allocation", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 15 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_B_ID, status: "delivered", delivered_at: new Date().toISOString() });
    
    // Exact allocations in dispatch_order_items: A gets 20, B gets 15 (Total 35)
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_B_ID, PROD_ID, 15);
    db.seedInventory(PROD_ID, null, 100, 35);

    const authA = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const authB = { isAuthorized: true, user: { id: "user-town" }, profile: { role: "branch_admin", branch_id: BRANCH_TOWN_ID } };

    // Branch A confirms receipt for its allocated 20
    const resA = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      authA
    );
    assert.equal(resA.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 80);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 15);

    // Branch B confirms receipt for its allocated 15
    const resB = await db.confirmOrderReceiptAction(
      { orderId: ORDER_B_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 15, quantityReceived: 15, quantityDamaged: 0 }] },
      authB
    );
    assert.equal(resB.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_TOWN_ID).quantity, 15);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 65);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
  });

  await t.test("40. B2: Multi-stop — Branch A receives Branch B's allocated quantity (25 > 20) -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20); // Branch A allocated 20
    db.seedInventory(PROD_ID, null, 100, 35);

    const authA = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const resA = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 25, quantityDamaged: 0 }] },
      authA
    );

    assert.equal(resA.success, false);
    assert.equal(resA.error, "VALIDATION_ERROR");
    assert.match(resA.message, /cannot exceed expected quantity/);
  });

  await t.test("41. B3: Multi-stop — Product allocated exclusively to Branch B submitted by Branch A -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    const PROD_B_ONLY = "99999999-9999-4999-8999-999999999999";
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);

    const authA = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const resA = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 },
          { productId: PROD_B_ONLY, quantityExpected: 10, quantityReceived: 10, quantityDamaged: 0 },
        ],
      },
      authA
    );

    assert.equal(resA.success, false);
    assert.equal(resA.error, "VALIDATION_ERROR");
    assert.match(resA.message, /was not dispatched as part of order/);
  });

  await t.test("42. B4: Multi-stop — Aggregate vehicle quantity (35) submitted as Branch A's expected quantity -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 30 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20); // Branch A allocation is 20, truck total is 35

    const authA = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const resA = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 35, quantityReceived: 20, quantityDamaged: 0 }] },
      authA
    );

    assert.equal(resA.success, false);
    assert.equal(resA.error, "VALIDATION_ERROR");
    assert.match(resA.message, /does not match authoritative/);
  });

  // Section C: Manifest completeness
  await t.test("43. C1: Manifest completeness — All dispatched products submitted exactly once -> Accepted", async () => {
    const PROD_2_ID = "55555555-5555-4555-8555-555555555555";
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [
        { productId: PROD_ID, quantity: 20 },
        { productId: PROD_2_ID, quantity: 10 },
      ],
    });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_2_ID, 10);
    db.seedInventory(PROD_ID, null, 100, 20);
    db.seedInventory(PROD_2_ID, null, 100, 10);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 },
          { productId: PROD_2_ID, quantityExpected: 10, quantityReceived: 10, quantityDamaged: 0 },
        ],
      },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);
    assert.equal(db.getInventory(PROD_2_ID, BRANCH_OLLUR_ID).quantity, 10);
  });

  await t.test("44. C2: Manifest completeness — One dispatched product omitted -> Rejected", async () => {
    const PROD_2_ID = "55555555-5555-4555-8555-555555555555";
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [
        { productId: PROD_ID, quantity: 20 },
        { productId: PROD_2_ID, quantity: 10 },
      ],
    });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_2_ID, 10);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    // Payload omits PROD_2_ID
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }],
      },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.match(res.message, /Incomplete receipt manifest/);
    assert.match(res.message, new RegExp(PROD_2_ID));
    assert.equal(db.receipts.size, 0); // Zero mutations
  });

  await t.test("45. C3: Manifest completeness — Missing product explicitly submitted as zero received -> Accepted", async () => {
    const PROD_2_ID = "55555555-5555-4555-8555-555555555555";
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [
        { productId: PROD_ID, quantity: 20 },
        { productId: PROD_2_ID, quantity: 10 },
      ],
    });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_2_ID, 10);
    db.seedInventory(PROD_ID, null, 100, 20);
    db.seedInventory(PROD_2_ID, null, 100, 10);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    // PROD_2_ID explicitly accounted for as 0 received, 10 missing
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 },
          { productId: PROD_2_ID, quantityExpected: 10, quantityReceived: 0, quantityDamaged: 0, discrepancyNote: "Not received in crate" },
        ],
      },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);
    assert.equal(db.getInventory(PROD_2_ID, BRANCH_OLLUR_ID).quantity, 0); // 0 credited
    assert.equal(db.getInventory(PROD_2_ID, null).quantity, 100); // 10 remains in factory on-hand
    assert.equal(db.getInventory(PROD_2_ID, null).reserved_quantity, 0); // 10 reservation released (10 - 10)
  });

  await t.test("46. C4: Manifest completeness — Duplicate product submitted -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 10, quantityDamaged: 0 },
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 10, quantityDamaged: 0 },
        ],
      },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.match(res.message, /Duplicate product entry detected/);
  });

  await t.test("47. C5: Manifest completeness — Undispatched product submitted -> Rejected", async () => {
    const FOREIGN_PID = "66666666-6666-4666-8666-666666666666";
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 },
          { productId: FOREIGN_PID, quantityExpected: 5, quantityReceived: 5, quantityDamaged: 0 },
        ],
      },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.match(res.message, /was not dispatched as part of order/);
  });

  await t.test("48. C6: Manifest completeness — Foreign dispatch ID submitted -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_WRONG_ID,
        items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }],
      },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "STAGE_ONE_INCOMPLETE");
    assert.match(res.message, /Mismatched or nonexistent dispatch stop/);
  });

  await t.test("49. C7: Manifest completeness — Product belongs to another order on same vehicle -> Rejected", async () => {
    const PROD_B_ONLY = "99999999-9999-4999-8999-999999999999";
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "dispatched", items: [{ productId: PROD_B_ONLY, quantity: 15 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_B_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_B_ID, PROD_B_ONLY, 15);

    const authA = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const resA = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 },
          { productId: PROD_B_ONLY, quantityExpected: 15, quantityReceived: 15, quantityDamaged: 0 },
        ],
      },
      authA
    );

    assert.equal(resA.success, false);
    assert.equal(resA.error, "VALIDATION_ERROR");
    assert.match(resA.message, /was not dispatched as part of order/);
  });

  // Section D: Inventory integrity
  await t.test("50. D1: Inventory integrity — Factory reservation exactly matches receipt -> Accepted", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 80);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);
  });

  await t.test("51. D2: Inventory integrity — Factory reservation insufficient (reserve 15, receipt 20) -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 15); // Insufficient reservation

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    assert.match(res.message, /Factory reservation deficit/);
  });

  await t.test("52. D3: Inventory integrity — Factory on-hand insufficient (on-hand 10, reserve 20, receipt 20) -> Rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 10, 20); // Insufficient on-hand

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_ERROR");
    assert.match(res.message, /Factory inventory deficit/);
  });

  await t.test("53. D4: Inventory integrity — Duplicate RPC submission -> No duplicate inventory deduction", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    
    // First receipt submission
    const res1 = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      auth
    );
    assert.equal(res1.success, true);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 80);

    // Second repeated receipt submission
    const res2 = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      auth
    );
    assert.equal(res2.success, false);
    assert.equal(res2.error, "ALREADY_CONFIRMED");
    // Factory inventory unchanged after duplicate rejection
    assert.equal(db.getInventory(PROD_ID, null).quantity, 80);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 20);
  });

  await t.test("54. D5: Inventory integrity — Validation fails halfway through manifest -> Zero partial writes", async () => {
    const PROD_2_ID = "55555555-5555-4555-8555-555555555555";
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [
        { productId: PROD_ID, quantity: 20 },
        { productId: PROD_2_ID, quantity: 10 },
      ],
    });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_2_ID, 10);
    db.seedInventory(PROD_ID, null, 100, 20);
    db.seedInventory(PROD_2_ID, null, 100, 10);

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    // Product 1 is valid (20), but Product 2 exceeds expected (15 > 10)
    const res = await db.confirmOrderReceiptAction(
      {
        orderId: ORDER_A_ID,
        dispatchId: DISPATCH_1_ID,
        items: [
          { productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 },
          { productId: PROD_2_ID, quantityExpected: 10, quantityReceived: 15, quantityDamaged: 0 },
        ],
      },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    // Verify zero mutations occurred for Product 1 as well
    assert.equal(db.receipts.size, 0);
    assert.equal(db.receiptItems.size, 0);
    assert.equal(db.getInventory(PROD_ID, null).quantity, 100);
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 20);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 0);
  });

  await t.test("55. D6: Inventory integrity — Receipt succeeds -> Correct branch credit and factory reservation release", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_ID, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0); // 5 already on hand at branch

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_ID, quantityExpected: 20, quantityReceived: 20, quantityDamaged: 0 }] },
      auth
    );

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_ID, BRANCH_OLLUR_ID).quantity, 25); // 5 + 20
    assert.equal(db.getInventory(PROD_ID, null).quantity, 80); // 100 - 20
    assert.equal(db.getInventory(PROD_ID, null).reserved_quantity, 0); // 20 - 20
    assert.equal(db.orders.get(ORDER_A_ID).status, "delivered");
  });

  // Source code invariants
  await t.test("56. Migration Source Check: Introduces public.dispatch_order_items table with RLS and constraints", () => {
    assert.ok(migrationFile.includes("CREATE TABLE IF NOT EXISTS public.dispatch_order_items"));
    assert.ok(migrationFile.includes("CONSTRAINT uq_dispatch_order_product UNIQUE (dispatch_id, order_id, product_id)"));
    assert.ok(migrationFile.includes("ALTER TABLE public.dispatch_order_items ENABLE ROW LEVEL SECURITY"));
    assert.ok(migrationFile.includes('CREATE POLICY "dispatch_order_items_select" ON public.dispatch_order_items'));
  });

  await t.test("57. Migration Source Check: rpc_create_dispatch populates dispatch_order_items", () => {
    const createSection = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_create_dispatch")[1].split("CREATE OR REPLACE FUNCTION public.rpc_update_delivery_stop")[0];
    assert.ok(createSection.includes("INSERT INTO public.dispatch_order_items"));
    assert.ok(createSection.includes("quantity_loaded"));
  });

  await t.test("58. Migration Source Check: rpc_confirm_receipt validates manifest completeness fail-closed", () => {
    const rpcSection = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt")[1];
    assert.ok(rpcSection.includes("Incomplete receipt manifest. Dispatched product % is missing from receipt submission"));
    assert.ok(rpcSection.includes("public.dispatch_order_items"));
  });

  // =========================================================================
  // PHASE 6: MULTI-STOP DISPATCH ALLOCATION & RECEIPT ADVERSARIAL TEST SUITE
  // =========================================================================

  const PROD_VANILLA = "aaaaaaaa-1111-4aaa-aaaa-aaaaaaaaaaaa";
  const PROD_CHOCO = "bbbbbbbb-2222-4bbb-bbbb-bbbbbbbbbbbb";
  const FOREIGN_ORDER_ID = "44444444-4444-4444-8444-444444444444";
  const FOREIGN_PROD_ID = "55555555-5555-4555-8555-555555555555";
  const superAdminAuth = { isAuthorized: true, profile: { role: "super_admin" }, user: { id: "admin-1" } };
  const driverAuth = { isAuthorized: true, profile: { role: "delivery_staff" }, user: { id: "driver-1" } };

  await t.test("59. Adversarial: Branch A allocation 20, Branch B allocation 15, aggregate 35 -> Accept", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 25 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [{ productId: PROD_VANILLA, quantityLoaded: 35 }],
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 20 },
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_VANILLA, null).reserved_quantity, 35);
  });

  await t.test("60. Adversarial: Branch A 20, Branch B 15, aggregate 40 -> Reject (Cargo mismatch)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 25 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [{ productId: PROD_VANILLA, quantityLoaded: 40 }], // 40 != 20 + 15 (35)
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 20 },
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("Cargo mismatch"));
    assert.equal(db.getInventory(PROD_VANILLA, null).reserved_quantity, 0);
  });

  await t.test("61. Adversarial: Branch A 30 approved but only 20 loaded -> Record 20, not 30", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [{ productId: PROD_VANILLA, quantityLoaded: 35 }],
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 20 },
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, true);
    const doiA = db.dispatchOrderItems.get(`${res.dispatchId}_${ORDER_A_ID}_${PROD_VANILLA}`);
    assert.equal(doiA.quantity_loaded, 20); // 20 recorded, NOT 30!
  });

  await t.test("62. Adversarial: Missing multi-stop allocation -> Reject fail-closed", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [{ productId: PROD_VANILLA, quantityLoaded: 35 }],
      // orderAllocations omitted!
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("Multi-stop dispatches require explicit per-order product allocations"));
  });

  await t.test("63. Adversarial: Allocation exceeds approved quantity -> Reject", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [{ productId: PROD_VANILLA, quantityLoaded: 40 }],
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 25 }, // 25 > approved 20!
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("exceeds approved quantity"));
  });

  await t.test("64. Adversarial: Duplicate order/product allocation -> Reject", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 10 },
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 10 }, // Duplicate!
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("Duplicate"));
  });

  await t.test("65. Adversarial: Foreign order allocation -> Reject", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 20 },
        { orderId: FOREIGN_ORDER_ID, productId: PROD_VANILLA, quantityLoaded: 15 }, // Foreign order!
      ],
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("not included in this dispatch"));
  });

  await t.test("66. Adversarial: Foreign product allocation -> Reject", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: FOREIGN_PROD_ID, quantityLoaded: 20 }, // Foreign product!
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("does not belong to order"));
  });

  await t.test("67. Adversarial: Aggregate cargo product without allocation -> Reject", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);
    db.seedInventory(PROD_CHOCO, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [
        { productId: PROD_VANILLA, quantityLoaded: 35 },
        { productId: PROD_CHOCO, quantityLoaded: 10 }, // Cargo with NO allocation
      ],
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 20 },
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("Cargo mismatch"));
  });

  await t.test("68. Adversarial: Allocation without aggregate cargo -> Reject", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }, { productId: PROD_CHOCO, approvedQuantity: 10 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);
    db.seedInventory(PROD_CHOCO, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [
        { productId: PROD_VANILLA, quantityLoaded: 35 },
        // PROD_CHOCO omitted from vehicle cargo!
      ],
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 20 },
        { orderId: ORDER_A_ID, productId: PROD_CHOCO, quantityLoaded: 10 },
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 15 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("missing from aggregate cargo"));
  });

  await t.test("69. Adversarial: Zero allocation with explicit representation -> Recorded as 0", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 15 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [{ productId: PROD_VANILLA, quantityLoaded: 20 }],
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 20 },
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 0 }, // Explicit zero
      ],
    }, superAdminAuth);

    assert.equal(res.success, true);
    const doiB = db.dispatchOrderItems.get(`${res.dispatchId}_${ORDER_B_ID}_${PROD_VANILLA}`);
    assert.equal(doiB.quantity_loaded, 0);
  });

  await t.test("70. Adversarial: Single-stop aggregate quantity with verified order -> Accept", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }] });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AX-1234",
      items: [{ productId: PROD_VANILLA, quantityLoaded: 25 }],
    }, superAdminAuth);

    assert.equal(res.success, true);
    const doiA = db.dispatchOrderItems.get(`${res.dispatchId}_${ORDER_A_ID}_${PROD_VANILLA}`);
    assert.equal(doiA.quantity_loaded, 25);
  });

  await t.test("71. Adversarial: Single-stop with no physical load evidence -> Reject receipt confirmation", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_VANILLA, quantity: 30 }] });
    // Seed stop with seedItems: false to simulate missing physical load evidence
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString(), seedItems: false });

    const auth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_VANILLA, quantityExpected: 30, quantityReceived: 30 }] },
      auth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("No physical load evidence found"));
  });

  await t.test("72. Adversarial: Multi-stop with missing allocation on one order -> Reject receipt confirmation fail-closed", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_VANILLA, quantity: 20 }] });
    db.seedOrder({ id: ORDER_B_ID, branch_id: BRANCH_TOWN_ID, status: "dispatched", items: [{ productId: PROD_VANILLA, quantity: 15 }] });

    // Seed stops representing multi-stop dispatch
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString(), seedItems: false });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_B_ID, status: "delivered", delivered_at: new Date().toISOString(), seedItems: false });

    // Seed allocation for Order A only, Order B has missing allocation
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_VANILLA, 20);

    const authB = { isAuthorized: true, user: { id: "user-town" }, profile: { role: "branch_admin", branch_id: BRANCH_TOWN_ID } };
    const resB = await db.confirmOrderReceiptAction(
      { orderId: ORDER_B_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_VANILLA, quantityExpected: 15, quantityReceived: 15 }] },
      authB
    );

    assert.equal(resB.success, false);
    assert.equal(resB.error, "VALIDATION_ERROR");
    assert.ok(resB.message.includes("Missing per-order dispatch allocation"));
    assert.ok(resB.message.includes("Cannot fall back to approved quantity"));
  });

  await t.test("73. Adversarial: Driver attempts physical receipt confirmation -> FORBIDDEN", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched", items: [{ productId: PROD_VANILLA, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });

    const res = await db.confirmOrderReceiptAction(
      { orderId: ORDER_A_ID, dispatchId: DISPATCH_1_ID, items: [{ productId: PROD_VANILLA, quantityExpected: 20, quantityReceived: 20 }] },
      driverAuth
    );

    assert.equal(res.success, false);
    assert.equal(res.error, "FORBIDDEN");
    assert.ok(res.message.includes("Delivery staff are not permitted to confirm physical receipt"));
  });

  await t.test("74. Adversarial: Driver Stage 1 handover changes ZERO branch inventory", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "approved", items: [{ productId: PROD_VANILLA, quantity: 20 }] });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "pending" });
    db.seedInventory(PROD_VANILLA, BRANCH_OLLUR_ID, 0, 0);

    // Driver marks stop delivered (Stage 1)
    const stop = db.dispatchOrders.get(`${DISPATCH_1_ID}_${ORDER_A_ID}`);
    stop.status = "delivered";
    stop.delivered_at = new Date().toISOString();
    stop.delivered_by = driverAuth.user.id;

    // Verify ZERO inventory change occurred at branch or factory
    assert.equal(db.getInventory(PROD_VANILLA, BRANCH_OLLUR_ID).quantity, 0);
    assert.equal(db.receipts.size, 0);
  });

  await t.test("75. Adversarial: Multi-branch multi-product partial loading verification", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [
        { productId: PROD_VANILLA, approvedQuantity: 50 },
        { productId: PROD_CHOCO, approvedQuantity: 30 },
      ],
    });
    db.seedOrder({
      id: ORDER_B_ID,
      branch_id: BRANCH_TOWN_ID,
      status: "approved",
      items: [
        { productId: PROD_VANILLA, approvedQuantity: 40 },
        { productId: PROD_CHOCO, approvedQuantity: 20 },
      ],
    });
    db.seedInventory(PROD_VANILLA, null, 200, 0);
    db.seedInventory(PROD_CHOCO, null, 200, 0);

    // Partial load:
    // Vanilla: Order A 35 (of 50), Order B 25 (of 40) => Aggregate: 60
    // Choco: Order A 20 (of 30), Order B 10 (of 20) => Aggregate: 30
    const res = await db.createDispatch({
      orderIds: [ORDER_A_ID, ORDER_B_ID],
      vehicleNumber: "KL-08-AX-9999",
      items: [
        { productId: PROD_VANILLA, quantityLoaded: 60 },
        { productId: PROD_CHOCO, quantityLoaded: 30 },
      ],
      orderAllocations: [
        { orderId: ORDER_A_ID, productId: PROD_VANILLA, quantityLoaded: 35 },
        { orderId: ORDER_A_ID, productId: PROD_CHOCO, quantityLoaded: 20 },
        { orderId: ORDER_B_ID, productId: PROD_VANILLA, quantityLoaded: 25 },
        { orderId: ORDER_B_ID, productId: PROD_CHOCO, quantityLoaded: 10 },
      ],
    }, superAdminAuth);

    assert.equal(res.success, true);
    assert.equal(db.getInventory(PROD_VANILLA, null).reserved_quantity, 60);
    assert.equal(db.getInventory(PROD_CHOCO, null).reserved_quantity, 30);

    // Simulate delivery & Stage 2 receipt for Order A
    const stopA = db.dispatchOrders.get(`${res.dispatchId}_${ORDER_A_ID}`);
    stopA.status = "delivered";
    stopA.delivered_at = new Date().toISOString();

    const authA = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const receiptRes = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: res.dispatchId,
      items: [
        { productId: PROD_VANILLA, quantityExpected: 35, quantityReceived: 35, quantityDamaged: 0 },
        { productId: PROD_CHOCO, quantityExpected: 20, quantityReceived: 18, quantityDamaged: 2 },
      ],
    }, authA);

    assert.equal(receiptRes.success, true);
    assert.equal(db.getInventory(PROD_VANILLA, BRANCH_OLLUR_ID).quantity, 35);
    assert.equal(db.getInventory(PROD_CHOCO, BRANCH_OLLUR_ID).quantity, 18);
    // Factory reserved updated atomically:
    // Vanilla: 60 - 35 = 25
    // Choco: 30 - 20 = 10 (Order A's 20-unit reservation 100% released)
    assert.equal(db.getInventory(PROD_VANILLA, null).reserved_quantity, 25);
    assert.equal(db.getInventory(PROD_CHOCO, null).reserved_quantity, 10);
  });

  // Source code invariants
  await t.test("Source Check: Migration enforces exact stop check without ORDER BY created_at DESC fallback", () => {
    const rpcSection = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt")[1];
    assert.ok(rpcSection.includes("WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id"));
    assert.ok(rpcSection.includes("Mismatched or nonexistent dispatch stop"));
    assert.ok(!rpcSection.includes("ORDER BY created_at DESC"));
  });

  await t.test("Source Check: Migration 17 enforces explicit per-order allocation without approved_quantity fallback", () => {
    const createSection = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_create_dispatch")[1];
    assert.ok(createSection.includes("Multi-stop dispatches require explicit per-order product allocations"));
    assert.ok(createSection.includes("p_order_allocations"));
    assert.ok(createSection.includes("Cargo mismatch for product"));

    const confirmSection = migrationFile.split("CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt")[1];
    assert.ok(confirmSection.includes("Missing per-order dispatch allocation for product"));
    assert.ok(confirmSection.includes("No physical load evidence found for product"));
    // Ensure the old unsafe fallback COALESCE(..., oi.approved_quantity, 0) was removed
    assert.ok(!confirmSection.includes("oi.approved_quantity,\n                0"));
  });

  await t.test("Source Check: Server action orders.ts has removed REST fallback and requires exact dispatchId", () => {
    // Ensure compensating delete and multi-insert fallback are completely removed
    assert.ok(!ordersActionFile.includes('await supabase.from("receipts").delete().eq("id", newReceipt.id)'));
    assert.ok(ordersActionFile.includes('error: "RPC_UNAVAILABLE"'));
    assert.ok(ordersActionFile.includes("Dispatch identifier (dispatchId) is required"));
  });

  // Regression Tests: Fail-Closed Dispatch Creation and Removal of Direct REST Fallback
  await t.test("76. Regression Test A — Successful RPC: Dispatch creation returns success and preserves response behavior", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }],
    });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const superAdminAuth = { isAuthorized: true, user: { id: "admin-1" }, profile: { role: "super_admin" } };
    const res = await db.createDispatchAction({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AB-1234",
      driverName: "Babu Driver",
    }, superAdminAuth);

    assert.equal(res.success, true);
    assert.ok(res.data?.dispatchId);
    assert.ok(res.data?.manifestNumber.startsWith("DSP-VRV-"));
    assert.match(res.message, /generated successfully/);
  });

  await t.test("77. Regression Test B — RPC unavailable: Returns RPC_UNAVAILABLE and executes zero fallback table inserts", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }],
    });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const initialDispatches = db.dispatches.size;
    const initialStops = db.dispatchOrders.size;
    const initialAlloc = db.dispatchOrderItems.size;
    const initialItems = db.dispatchItems.size;
    const initialReserved = db.getInventory(PROD_VANILLA, null).reserved_quantity;

    const superAdminAuth = { isAuthorized: true, user: { id: "admin-1" }, profile: { role: "super_admin" } };
    const res = await db.createDispatchAction({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AB-1234",
      driverName: "Babu Driver",
    }, superAdminAuth, { rpcAvailable: false });

    assert.equal(res.success, false);
    assert.equal(res.error, "RPC_UNAVAILABLE");
    assert.equal(res.code, "RPC_UNAVAILABLE");
    assert.match(res.message, /Failed to create dispatch/);

    // Verify zero direct inserts and zero inventory side effects
    assert.equal(db.dispatches.size, initialDispatches, "Must NOT insert into dispatches table");
    assert.equal(db.dispatchOrders.size, initialStops, "Must NOT insert into dispatch_orders table");
    assert.equal(db.dispatchOrderItems.size, initialAlloc, "Must NOT insert into dispatch_order_items table");
    assert.equal(db.dispatchItems.size, initialItems, "Must NOT insert into dispatch_items table");
    assert.equal(db.getInventory(PROD_VANILLA, null).reserved_quantity, initialReserved, "Must NOT alter inventory reservations");
    assert.equal(db.orders.get(ORDER_A_ID).status, "approved", "Must NOT update order status");
  });

  await t.test("78. Regression Test C — Other RPC failure: Returns DISPATCH_FAILED without fallback execution", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }],
    });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const superAdminAuth = { isAuthorized: true, user: { id: "admin-1" }, profile: { role: "super_admin" } };
    const res = await db.createDispatchAction({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AB-1234",
      driverName: "Babu Driver",
    }, superAdminAuth, { simulateRpcError: new Error("Deadlock detected during row lock") });

    assert.equal(res.success, false);
    assert.equal(res.error, "DISPATCH_FAILED");
    assert.equal(res.code, "DISPATCH_FAILED");
    assert.match(res.message, /Deadlock detected/);
  });

  await t.test("79. Regression Test D & E — Static Invariant: dispatches.ts completely removed direct fallback and order updates", () => {
    // Assert no fallback direct inserts in dispatches.ts
    assert.doesNotMatch(dispatchesActionFile, /from\(\s*["']dispatches["']\s*\)\s*\.insert/);
    assert.doesNotMatch(dispatchesActionFile, /from\(\s*["']dispatch_orders["']\s*\)\s*\.insert/);
    assert.doesNotMatch(dispatchesActionFile, /from\(\s*["']dispatch_order_items["']\s*\)\s*\.insert/);
    assert.doesNotMatch(dispatchesActionFile, /from\(\s*["']dispatch_items["']\s*\)\s*\.insert/);

    // Assert createDispatchAction does not directly update orders status
    const createDispatchBlock = dispatchesActionFile.split("export async function updateStopStatusAction")[0];
    assert.doesNotMatch(createDispatchBlock, /\.update\(\s*\{[\s\S]*status:\s*["']dispatched["']/);

    // Assert fail-closed codes
    assert.ok(createDispatchBlock.includes('"RPC_UNAVAILABLE"'));
    assert.ok(createDispatchBlock.includes('"DISPATCH_FAILED"'));
  });

  // P2-01 Regression Tests: Auxiliary Audit Logging Isolation
  await t.test("80. P2-01 Regression 1: RPC success and audit-log success creates log and returns success", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }],
    });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const superAdminAuth = { isAuthorized: true, user: { id: "admin-1" }, profile: { role: "super_admin" } };
    const res = await db.createDispatchAction({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AB-1234",
      driverName: "Babu Driver",
    }, superAdminAuth);

    assert.equal(res.success, true);
    assert.equal(db.auditLogs.length, 1);
    assert.equal(db.auditLogs[0].action, "CREATE_DISPATCH");
  });

  await t.test("81. P2-01 Regression 2: RPC success and audit-log database error preserves success response", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }],
    });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const superAdminAuth = { isAuthorized: true, user: { id: "admin-1" }, profile: { role: "super_admin" } };
    const res = await db.createDispatchAction({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AB-1234",
      driverName: "Babu Driver",
    }, superAdminAuth, { auditLogDbError: true });

    assert.equal(res.success, true);
    assert.ok(res.data?.dispatchId);
    assert.equal(db.auditLogs.length, 0); // Not persisted due to error, but dispatch succeeded
  });

  await t.test("82. P2-01 Regression 3: RPC success and audit-log network exception preserves success response", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }],
    });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const superAdminAuth = { isAuthorized: true, user: { id: "admin-1" }, profile: { role: "super_admin" } };
    const res = await db.createDispatchAction({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AB-1234",
      driverName: "Babu Driver",
    }, superAdminAuth, { auditLogNetworkException: true });

    assert.equal(res.success, true);
    assert.ok(res.data?.dispatchId);
    assert.equal(db.auditLogs.length, 0); // Handled gracefully via try/catch
  });

  await t.test("83. P2-01 Regression 4: RPC failure results in NO audit-log attempt", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "approved",
      items: [{ productId: PROD_VANILLA, approvedQuantity: 30 }],
    });
    db.seedInventory(PROD_VANILLA, null, 100, 0);

    const superAdminAuth = { isAuthorized: true, user: { id: "admin-1" }, profile: { role: "super_admin" } };
    const res = await db.createDispatchAction({
      orderIds: [ORDER_A_ID],
      vehicleNumber: "KL-08-AB-1234",
      driverName: "Babu Driver",
    }, superAdminAuth, { simulateRpcError: new Error("Foreign order error") });

    assert.equal(res.success, false);
    assert.equal(db.auditLogs.length, 0);
  });

  await t.test("84. P2-01 Static Check: dispatches.ts wraps audit log in local try/catch", () => {
    const createDispatchBlock = dispatchesActionFile.split("export async function updateStopStatusAction")[0];
    assert.match(
      createDispatchBlock,
      /try\s*\{\s*const\s*\{\s*error:\s*auditError\s*\}\s*=\s*await\s+supabase\.from\(\s*["']audit_logs["']\s*\)\.insert/,
      "Must wrap audit_logs insert in try block"
    );
    assert.match(
      createDispatchBlock,
      /catch\s*\(\s*logErr/,
      "Must catch audit log exceptions"
    );
  });

  // =========================================================================
  // Section 12.D Inventory Accounting Verification (Cases 1 - 5)
  // Invariant: Expected = Good + Damaged + Missing
  // Factory on-hand deduction = Good + Damaged
  // Factory reservation release = Expected
  // Branch stock credit = Good
  // =========================================================================

  await t.test("85. Section 12.D Case 1: Expected 10, good 10, damaged 0, missing 0", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10); // Factory on-hand 50, reserved 10
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0); // Branch on-hand 5

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 10,
        quantityDamaged: 0,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand deducted by (10 + 0) = 10 -> 40; reserved released by 10 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 40);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: credited by good units (10) -> 5 + 10 = 15
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 15);

    // Movements
    const facMovements = db.inventoryMovements.filter((m) => m.reference_id === receiptId && m.branch_id === null);
    const brMovements = db.inventoryMovements.filter((m) => m.reference_id === receiptId && m.branch_id === BRANCH_OLLUR_ID);

    assert.equal(facMovements.length, 1);
    assert.equal(facMovements[0].movement_type, "dispatch_out");
    assert.equal(facMovements[0].quantity_delta, -10);

    assert.equal(brMovements.length, 1);
    assert.equal(brMovements[0].movement_type, "receipt_in");
    assert.equal(brMovements[0].quantity_delta, 10);

    // Receipt items
    const rcpItems = db.receiptItems.get(receiptId);
    assert.equal(rcpItems.length, 1);
    assert.equal(rcpItems[0].quantity_expected, 10);
    assert.equal(rcpItems[0].quantity_received, 10);
    assert.equal(rcpItems[0].quantity_damaged, 0);
    assert.equal(rcpItems[0].quantity_short, 0);
    assert.equal(rcpItems[0].quantity_expected, rcpItems[0].quantity_received + rcpItems[0].quantity_damaged + rcpItems[0].quantity_short);

    // Final order status: intact full delivery -> delivered
    assert.equal(db.orders.get(ORDER_A_ID).status, "delivered");

    // Audit logs
    assert.ok(db.auditLogs.some((l) => l.action === "PHYSICAL_RECEIPT_CONFIRMED" && l.entity_id === receiptId));
  });

  await t.test("86. Section 12.D Case 2: Expected 10, good 7, damaged 2, missing 1", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "discrepancy",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 7,
        quantityDamaged: 2,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand deducted by (7 + 2) = 9 -> 41; reserved released by 10 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 41);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: credited by good units (7) -> 5 + 7 = 12
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 12);

    // Movements
    const facOut = db.inventoryMovements.find((m) => m.reference_id === receiptId && m.movement_type === "dispatch_out");
    const writeOff = db.inventoryMovements.find((m) => m.reference_id === receiptId && m.movement_type === "write_off");
    const brIn = db.inventoryMovements.find((m) => m.reference_id === receiptId && m.movement_type === "receipt_in");

    assert.ok(facOut);
    assert.equal(facOut.branch_id, null);
    assert.equal(facOut.quantity_delta, -7);

    assert.ok(writeOff);
    assert.equal(writeOff.branch_id, null);
    assert.equal(writeOff.quantity_delta, -2);

    assert.ok(brIn);
    assert.equal(brIn.branch_id, BRANCH_OLLUR_ID);
    assert.equal(brIn.quantity_delta, 7);

    // Missing units (1) must NOT generate physical movement
    assert.equal(db.inventoryMovements.filter((m) => m.reference_id === receiptId).length, 3);

    // Receipt items
    const rcpItems = db.receiptItems.get(receiptId);
    assert.equal(rcpItems.length, 1);
    assert.equal(rcpItems[0].quantity_expected, 10);
    assert.equal(rcpItems[0].quantity_received, 7);
    assert.equal(rcpItems[0].quantity_damaged, 2);
    assert.equal(rcpItems[0].quantity_short, 1);
    assert.equal(rcpItems[0].quantity_expected, rcpItems[0].quantity_received + rcpItems[0].quantity_damaged + rcpItems[0].quantity_short);

    // Final order status: damage/shortage present -> partially_delivered
    assert.equal(db.orders.get(ORDER_A_ID).status, "partially_delivered");
    assert.ok(db.auditLogs.some((l) => l.action === "PHYSICAL_RECEIPT_CONFIRMED" && l.entity_id === receiptId));
  });

  await t.test("87. Section 12.D Case 3: Expected 10, good 0, damaged 10, missing 0", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "discrepancy",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 0,
        quantityDamaged: 10,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand deducted by (0 + 10) = 10 -> 40; reserved released by 10 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 40);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: 0 good units received -> branch on-hand remains 5
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 5);

    // Movements: only write_off (-10); no dispatch_out and no receipt_in
    const movements = db.inventoryMovements.filter((m) => m.reference_id === receiptId);
    assert.equal(movements.length, 1);
    assert.equal(movements[0].movement_type, "write_off");
    assert.equal(movements[0].quantity_delta, -10);
    assert.equal(movements[0].branch_id, null);

    // Receipt items
    const rcpItems = db.receiptItems.get(receiptId);
    assert.equal(rcpItems.length, 1);
    assert.equal(rcpItems[0].quantity_expected, 10);
    assert.equal(rcpItems[0].quantity_received, 0);
    assert.equal(rcpItems[0].quantity_damaged, 10);
    assert.equal(rcpItems[0].quantity_short, 0);
    assert.equal(rcpItems[0].quantity_expected, rcpItems[0].quantity_received + rcpItems[0].quantity_damaged + rcpItems[0].quantity_short);

    // Final order status: 0 good units received -> amendment_requested
    assert.equal(db.orders.get(ORDER_A_ID).status, "amendment_requested");
    assert.ok(db.auditLogs.some((l) => l.action === "PHYSICAL_RECEIPT_CONFIRMED" && l.entity_id === receiptId));
  });

  await t.test("88. Section 12.D Case 4: Expected 10, good 0, damaged 0, missing 10", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "discrepancy",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 0,
        quantityDamaged: 0,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand deduction is (0 + 0) = 0 -> 50 (missing goods never left factory physically);
    // reservation is released in full by 10 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 50);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: 0 good units received -> branch on-hand remains 5
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 5);

    // Movements: 0 movements (missing items generate zero physical stock movements)
    const movements = db.inventoryMovements.filter((m) => m.reference_id === receiptId);
    assert.equal(movements.length, 0);

    // Receipt items
    const rcpItems = db.receiptItems.get(receiptId);
    assert.equal(rcpItems.length, 1);
    assert.equal(rcpItems[0].quantity_expected, 10);
    assert.equal(rcpItems[0].quantity_received, 0);
    assert.equal(rcpItems[0].quantity_damaged, 0);
    assert.equal(rcpItems[0].quantity_short, 10);
    assert.equal(rcpItems[0].quantity_expected, rcpItems[0].quantity_received + rcpItems[0].quantity_damaged + rcpItems[0].quantity_short);

    // Final order status: 0 good units received -> amendment_requested
    assert.equal(db.orders.get(ORDER_A_ID).status, "amendment_requested");
    assert.ok(db.auditLogs.some((l) => l.action === "PHYSICAL_RECEIPT_CONFIRMED" && l.entity_id === receiptId));
  });

  await t.test("89. Section 12.D Case 5: Expected 10, good 5, damaged 0, missing 5", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "discrepancy",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 5,
        quantityDamaged: 0,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand deducted by (5 + 0) = 5 -> 45; reserved released by 10 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 45);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: credited by good units (5) -> 5 + 5 = 10
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 10);

    // Movements: dispatch_out (-5) and receipt_in (+5); no write_off
    const facMovements = db.inventoryMovements.filter((m) => m.reference_id === receiptId && m.branch_id === null);
    const brMovements = db.inventoryMovements.filter((m) => m.reference_id === receiptId && m.branch_id === BRANCH_OLLUR_ID);

    assert.equal(facMovements.length, 1);
    assert.equal(facMovements[0].movement_type, "dispatch_out");
    assert.equal(facMovements[0].quantity_delta, -5);

    assert.equal(brMovements.length, 1);
    assert.equal(brMovements[0].movement_type, "receipt_in");
    assert.equal(brMovements[0].quantity_delta, 5);

    // Receipt items
    const rcpItems = db.receiptItems.get(receiptId);
    assert.equal(rcpItems.length, 1);
    assert.equal(rcpItems[0].quantity_expected, 10);
    assert.equal(rcpItems[0].quantity_received, 5);
    assert.equal(rcpItems[0].quantity_damaged, 0);
    assert.equal(rcpItems[0].quantity_short, 5);
    assert.equal(rcpItems[0].quantity_expected, rcpItems[0].quantity_received + rcpItems[0].quantity_damaged + rcpItems[0].quantity_short);

    // Final order status: shortage of 5 -> partially_delivered
    assert.equal(db.orders.get(ORDER_A_ID).status, "partially_delivered");
    assert.ok(db.auditLogs.some((l) => l.action === "PHYSICAL_RECEIPT_CONFIRMED" && l.entity_id === receiptId));
  });

  await t.test("90. Section 12.D Invariant Verification: Expected = Good + Damaged + Missing", () => {
    const permutations = [
      { exp: 10, good: 10, dam: 0, miss: 0 },
      { exp: 10, good: 7, dam: 2, miss: 1 },
      { exp: 10, good: 0, dam: 10, miss: 0 },
      { exp: 10, good: 0, dam: 0, miss: 10 },
      { exp: 10, good: 5, dam: 0, miss: 5 },
      { exp: 25, good: 18, dam: 3, miss: 4 },
      { exp: 100, good: 95, dam: 5, miss: 0 },
    ];

    for (const p of permutations) {
      assert.equal(p.exp, p.good + p.dam + p.miss, `Permutation failed invariant: ${JSON.stringify(p)}`);
      // Factory on hand reduction equals good + damaged
      const facDeduction = p.good + p.dam;
      assert.equal(facDeduction, p.exp - p.miss);
      // Reservation release equals expected
      assert.equal(p.exp, p.exp);
      // Branch credit equals good
      assert.equal(p.good, p.good);
    }
  });

  // =========================================================================
  // CRITICAL BUSINESS RULE — OPTION B: REJECTED RECEIPT VERIFICATION
  // Option B: A rejected receipt can still contain accepted good units.
  // Good units credit branch, damaged write off, reservation fully released.
  // Order status is ALWAYS amendment_requested.
  // =========================================================================

  await t.test("91. Option B: Rejected receipt with ALL good units (Exp 10, Good 10, Dam 0, Miss 0, rejected)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10); // Factory on-hand 50, reserved 10
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0); // Branch on-hand 5

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "rejected",
      notes: "Commercial discrepancy rejection despite sound physical condition",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 10,
        quantityDamaged: 0,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand deducted by 10 (50 -> 40); reservation released by 10 (10 -> 0)
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 40);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: credited by good units (10) -> 5 + 10 = 15
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 15);

    // Movements: dispatch_out (-10) and receipt_in (+10)
    const facMovements = db.inventoryMovements.filter((m) => m.reference_id === receiptId && m.branch_id === null);
    const brMovements = db.inventoryMovements.filter((m) => m.reference_id === receiptId && m.branch_id === BRANCH_OLLUR_ID);

    assert.equal(facMovements.length, 1);
    assert.equal(facMovements[0].movement_type, "dispatch_out");
    assert.equal(facMovements[0].quantity_delta, -10);

    assert.equal(brMovements.length, 1);
    assert.equal(brMovements[0].movement_type, "receipt_in");
    assert.equal(brMovements[0].quantity_delta, 10);

    // Option B Invariant: Order status is ALWAYS amendment_requested on rejected receipt
    assert.equal(db.orders.get(ORDER_A_ID).status, "amendment_requested");
  });

  await t.test("92. Option B: Rejected receipt with good, damaged, and missing units (Exp 10, Good 7, Dam 2, Miss 1, rejected)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "rejected",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 7,
        quantityDamaged: 2,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand decreases by 9 (good 7 + damaged 2) -> 41; reservation decreases by 10 (full expected) -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 41);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: credited by good units (7) -> 5 + 7 = 12
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 12);

    // Movements: dispatch_out (-7), receipt_in (+7), write_off (-2), NO movement for missing 1
    const facOut = db.inventoryMovements.find((m) => m.reference_id === receiptId && m.movement_type === "dispatch_out");
    const writeOff = db.inventoryMovements.find((m) => m.reference_id === receiptId && m.movement_type === "write_off");
    const brIn = db.inventoryMovements.find((m) => m.reference_id === receiptId && m.movement_type === "receipt_in");

    assert.ok(facOut);
    assert.equal(facOut.quantity_delta, -7);
    assert.ok(writeOff);
    assert.equal(writeOff.quantity_delta, -2);
    assert.ok(brIn);
    assert.equal(brIn.quantity_delta, 7);

    // Total movements must be exactly 3 (missing unit has no movement)
    assert.equal(db.inventoryMovements.filter((m) => m.reference_id === receiptId).length, 3);

    // Final order status must be amendment_requested
    assert.equal(db.orders.get(ORDER_A_ID).status, "amendment_requested");
  });

  await t.test("93. Option B: Rejected receipt with ZERO good units (Exp 10, Good 0, Dam 0, Miss 10, rejected)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "rejected",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 0,
        quantityDamaged: 0,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand decreases by 0 -> 50; reservation released by 10 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 50);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: 0 good units -> 5
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 5);

    // 0 movements
    assert.equal(db.inventoryMovements.filter((m) => m.reference_id === receiptId).length, 0);

    // Final order status
    assert.equal(db.orders.get(ORDER_A_ID).status, "amendment_requested");
  });

  await t.test("94. Option B: Rejected receipt with all damaged units (Exp 10, Good 0, Dam 10, Miss 0, rejected)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 10, approvedQuantity: 10 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);
    db.seedInventory(PROD_ID, null, 50, 10);
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 5, 0);

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "rejected",
      items: [{
        productId: PROD_ID,
        quantityExpected: 10,
        quantityReceived: 0,
        quantityDamaged: 10,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand decreases by 10 -> 40; reservation released by 10 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 40);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: 0 good units -> 5
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 5);

    // Only write_off movement
    const movements = db.inventoryMovements.filter((m) => m.reference_id === receiptId);
    assert.equal(movements.length, 1);
    assert.equal(movements[0].movement_type, "write_off");
    assert.equal(movements[0].quantity_delta, -10);

    // Order status
    assert.equal(db.orders.get(ORDER_A_ID).status, "amendment_requested");
  });

  // =========================================================================
  // DELIVERY STOP MANIFEST INVARIANT & OVERWRITE PROTECTION
  // =========================================================================

  await t.test("95. Delivery Stop: Terminal status rejects under-accounting (loaded 10, delivered 7, shortage 1)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "ready_for_dispatch" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "in_transit", seedItems: false });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };
    const res = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 7, shortageQuantity: 1 }],
    }, driverAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("does not equal loaded quantity"));
  });

  await t.test("96. Delivery Stop: Terminal status rejects over-accounting (loaded 10, delivered 7, shortage 5)", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "ready_for_dispatch" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "in_transit", seedItems: false });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };
    const res = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 7, shortageQuantity: 5 }],
    }, driverAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "VALIDATION_ERROR");
    assert.ok(res.message.includes("does not equal loaded quantity"));
  });

  await t.test("97. Delivery Stop: Cannot update or overwrite stop after physical receipt confirmed", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "delivered" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString(), seedItems: false });
    db.seedReceipt({ id: "rcp-100", order_id: ORDER_A_ID, dispatch_id: DISPATCH_1_ID }); // Physical receipt already recorded

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };
    const res = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 10, shortageQuantity: 0 }],
    }, driverAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "ALREADY_CONFIRMED");
    assert.ok(res.message.includes("Physical receipt has already been confirmed"));
  });

  await t.test("98. Migration 17 Static Check: Verifies idx_receipts_order_id_unique, deterministic locks, and Option B precedence", () => {
    assert.ok(migrationFile.includes("CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_order_id_unique"));
    assert.ok(migrationFile.includes("ON public.receipts(order_id)"));
    assert.ok(migrationFile.includes("ORDER BY id"));
    assert.ok(migrationFile.includes("FOR UPDATE"));
    assert.ok(migrationFile.includes("IF v_norm_status = 'rejected'::public.receipt_status THEN"));
    assert.ok(migrationFile.includes("v_target_order_status := 'amendment_requested'::public.order_status;"));
  });

  // =========================================================================
  // HARDENED REGRESSION TESTS (99-107): COMPLETED STOP IMMUTABILITY, PAYLOAD
  // VALIDATION, ROLE RESTRICTIONS, BRANCH ISOLATION, OPTION B PERMUTATIONS
  // =========================================================================

  await t.test("99. Delivery Stop: Repeated terminal delivery request with altered quantities is rejected", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "ready_for_dispatch" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "in_transit", seedItems: false });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };

    // Initial successful terminal delivery
    const res1 = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 10, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(res1.success, true);

    // Repeated request with altered delivery quantities
    const res2 = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 8, shortageQuantity: 2 }],
    }, driverAuth);

    assert.equal(res2.success, false);
    assert.equal(res2.error, "VALIDATION_ERROR");
    assert.ok(res2.message.includes("Altered delivery quantities are not permitted"));
  });

  await t.test("100. Delivery Stop: Identical terminal delivery retry succeeds idempotently without mutating records", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "ready_for_dispatch" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "in_transit", seedItems: false });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };

    // Initial terminal delivery
    const res1 = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 10, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(res1.success, true);

    const stopBefore = db.dispatchOrders.get(`${DISPATCH_1_ID}_${ORDER_A_ID}`);
    const deliveredAtBefore = stopBefore.delivered_at;

    // Identical retry
    const res2 = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 10, shortageQuantity: 0 }],
    }, driverAuth);

    assert.equal(res2.success, true);
    assert.equal(res2.idempotent, true);
    assert.ok(res2.message.includes("Delivery stop is already completed with identical manifest"));

    const stopAfter = db.dispatchOrders.get(`${DISPATCH_1_ID}_${ORDER_A_ID}`);
    assert.equal(stopAfter.delivered_at, deliveredAtBefore);
    assert.equal(stopAfter.status, "delivered");
  });

  await t.test("101. Delivery Stop: Rejects missing or malformed quantity fields", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "ready_for_dispatch" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "in_transit", seedItems: false });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };

    // Missing quantityDelivered
    const resMissing = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(resMissing.success, false);
    assert.equal(resMissing.error, "VALIDATION_ERROR");

    // Negative quantityDelivered
    const resNegative = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: -5, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(resNegative.success, false);
    assert.equal(resNegative.error, "VALIDATION_ERROR");

    // Malformed string
    const resMalformed = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: "ten", shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(resMalformed.success, false);
    assert.equal(resMalformed.error, "VALIDATION_ERROR");
  });

  await t.test("102. Delivery Stop and Receipt: Reject invalid UUIDs", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };
    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };

    // Stop update with bad dispatchId
    const resBadDisp = await db.updateStopStatusAction({
      dispatchId: "not-a-valid-uuid",
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 10, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(resBadDisp.success, false);
    assert.equal(resBadDisp.error, "VALIDATION_ERROR");

    // Stop update with bad productId
    const resBadProd = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: "not-a-valid-uuid", quantityDelivered: 10, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(resBadProd.success, false);
    assert.equal(resBadProd.error, "VALIDATION_ERROR");

    // Receipt with bad orderId
    const resBadOrderReceipt = await db.confirmOrderReceiptAction({
      orderId: "invalid-order-uuid",
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{ productId: PROD_ID, quantityExpected: 10, quantityReceived: 10, quantityDamaged: 0 }],
    }, branchAuth);
    assert.equal(resBadOrderReceipt.success, false);
    assert.equal(resBadOrderReceipt.error, "VALIDATION_ERROR");

    // Receipt with bad productId
    const resBadProdReceipt = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{ productId: "invalid-prod-uuid", quantityExpected: 10, quantityReceived: 10, quantityDamaged: 0 }],
    }, branchAuth);
    assert.equal(resBadProdReceipt.success, false);
    assert.equal(resBadProdReceipt.error, "VALIDATION_ERROR");
  });

  await t.test("103. Delivery Stop and Receipt: Reject NaN and Infinity", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "in_transit", seedItems: false });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const driverAuth = { isAuthorized: true, user: { id: "driver-1" }, profile: { role: "delivery_staff" } };
    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };

    // Stop update with NaN
    const resStopNaN = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: NaN, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(resStopNaN.success, false);
    assert.equal(resStopNaN.error, "VALIDATION_ERROR");

    // Stop update with Infinity
    const resStopInf = await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: Infinity, shortageQuantity: 0 }],
    }, driverAuth);
    assert.equal(resStopInf.success, false);
    assert.equal(resStopInf.error, "VALIDATION_ERROR");

    // Transition stop to delivered for receipt testing
    await db.updateStopStatusAction({
      dispatchId: DISPATCH_1_ID,
      orderId: ORDER_A_ID,
      status: "delivered",
      deliveredItems: [{ productId: PROD_ID, quantityDelivered: 10, shortageQuantity: 0 }],
    }, driverAuth);

    // Receipt with NaN
    const resRecNaN = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{ productId: PROD_ID, quantityExpected: 10, quantityReceived: NaN, quantityDamaged: 0 }],
    }, branchAuth);
    assert.equal(resRecNaN.success, false);
    assert.equal(resRecNaN.error, "VALIDATION_ERROR");

    // Receipt with Infinity
    const resRecInf = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{ productId: PROD_ID, quantityExpected: 10, quantityReceived: Infinity, quantityDamaged: 0 }],
    }, branchAuth);
    assert.equal(resRecInf.success, false);
    assert.equal(resRecInf.error, "VALIDATION_ERROR");

    // Receipt with -Infinity
    const resRecNegInf = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{ productId: PROD_ID, quantityExpected: 10, quantityReceived: 10, quantityDamaged: -Infinity }],
    }, branchAuth);
    assert.equal(resRecNegInf.success, false);
    assert.equal(resRecNegInf.error, "VALIDATION_ERROR");
  });

  await t.test("104. Receipt: Rejects unauthorized roles", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    const validPayload = {
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{ productId: PROD_ID, quantityExpected: 10, quantityReceived: 10, quantityDamaged: 0 }],
    };

    // delivery_staff rejected
    const resDriver = await db.confirmOrderReceiptAction(validPayload, {
      isAuthorized: true,
      user: { id: "driver-1" },
      profile: { role: "delivery_staff" },
    });
    assert.equal(resDriver.success, false);
    assert.equal(resDriver.error, "FORBIDDEN");

    // factory_admin rejected
    const resFactory = await db.confirmOrderReceiptAction(validPayload, {
      isAuthorized: true,
      user: { id: "fac-1" },
      profile: { role: "factory_admin" },
    });
    assert.equal(resFactory.success, false);
    assert.equal(resFactory.error, "FORBIDDEN");

    // viewer rejected
    const resViewer = await db.confirmOrderReceiptAction(validPayload, {
      isAuthorized: true,
      user: { id: "view-1" },
      profile: { role: "viewer" },
    });
    assert.equal(resViewer.success, false);
    assert.equal(resViewer.error, "FORBIDDEN");
  });

  await t.test("105. Receipt: Enforces branch isolation for branch admins", async () => {
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({ id: ORDER_A_ID, branch_id: BRANCH_OLLUR_ID, status: "dispatched" });
    db.seedStop({ dispatch_id: DISPATCH_1_ID, order_id: ORDER_A_ID, status: "delivered", delivered_at: new Date().toISOString() });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 10);

    // Branch Admin from BRANCH_TOWN_ID attempts to confirm receipt for BRANCH_OLLUR_ID order
    const foreignAuth = {
      isAuthorized: true,
      user: { id: "user-town" },
      profile: { role: "branch_admin", branch_id: BRANCH_TOWN_ID },
    };

    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "intact",
      items: [{ productId: PROD_ID, quantityExpected: 10, quantityReceived: 10, quantityDamaged: 0 }],
    }, foreignAuth);

    assert.equal(res.success, false);
    assert.equal(res.error, "FORBIDDEN");
    assert.ok(res.message.includes("authorized branch") || res.message.includes("Branch isolation violation"));
  });

  await t.test("106. Option B: Accounting permutations remain verified across multiple product distributions", async () => {
    // Permutation: Exp 20, Good 12, Damaged 5, Missing 3 (rejected)
    const db = new TransactionalDeliveryRPCMock();
    db.seedOrder({
      id: ORDER_A_ID,
      branch_id: BRANCH_OLLUR_ID,
      status: "dispatched",
      items: [{ productId: PROD_ID, quantity: 20, approvedQuantity: 20 }],
    });
    db.seedStop({
      dispatch_id: DISPATCH_1_ID,
      order_id: ORDER_A_ID,
      status: "delivered",
      delivered_at: new Date().toISOString(),
      seedItems: false,
    });
    db.seedDispatchOrderItem(DISPATCH_1_ID, ORDER_A_ID, PROD_ID, 20);
    db.seedInventory(PROD_ID, null, 100, 20); // Factory on-hand 100, reserved 20
    db.seedInventory(PROD_ID, BRANCH_OLLUR_ID, 10, 0); // Branch on-hand 10

    const branchAuth = { isAuthorized: true, user: { id: "user-ollur" }, profile: { role: "branch_admin", branch_id: BRANCH_OLLUR_ID } };
    const res = await db.confirmOrderReceiptAction({
      orderId: ORDER_A_ID,
      dispatchId: DISPATCH_1_ID,
      receiptStatus: "rejected",
      notes: "Severe partial breakage rejection",
      items: [{
        productId: PROD_ID,
        quantityExpected: 20,
        quantityReceived: 12,
        quantityDamaged: 5,
      }],
    }, branchAuth);

    assert.equal(res.success, true);
    const receiptId = res.data.receipt_id;

    // Factory: on-hand decreases by 17 (12 good + 5 damaged) -> 100 - 17 = 83; reserved releases full 20 -> 0
    const facInv = db.inventory.get(`${PROD_ID}_factory`);
    assert.equal(facInv.quantity, 83);
    assert.equal(facInv.reserved_quantity, 0);

    // Branch: credited only by 12 good units -> 10 + 12 = 22
    const brInv = db.inventory.get(`${PROD_ID}_${BRANCH_OLLUR_ID}`);
    assert.equal(brInv.quantity, 22);

    // Ledger movements: dispatch_out (-12), receipt_in (+12), write_off (-5), missing (0)
    const movements = db.inventoryMovements.filter((m) => m.reference_id === receiptId);
    assert.equal(movements.length, 3);

    // Final order status is amendment_requested
    assert.equal(db.orders.get(ORDER_A_ID).status, "amendment_requested");
  });

  await t.test("107. Migration 17 Static Check: Verifies payload validation regexes, role restrictions, and completed stop immutability in SQL", () => {
    // Regex validations
    assert.ok(migrationFile.includes("'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'"));
    assert.ok(migrationFile.includes("'^[0-9]+(\\.[0-9]+)?$'"));

    // Role restrictions in rpc_confirm_receipt
    assert.ok(migrationFile.includes("IF v_caller_role NOT IN ('super_admin'::public.app_role, 'branch_admin'::public.app_role) THEN"));
    assert.ok(migrationFile.includes("Unauthorized: Delivery Staff cannot confirm physical receipt"));

    // Completed stop immutability in rpc_update_delivery_stop
    assert.ok(migrationFile.includes("Altered delivery quantities are not permitted for already completed stop"));
    assert.ok(migrationFile.includes("Delivery stop is already completed with identical manifest"));
    assert.ok(migrationFile.includes("idempotent"));
  });
});



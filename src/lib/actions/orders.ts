"use server";

import { revalidatePath } from "next/cache";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import {
  validateSuperAdminAction,
  validateAuthenticatedAction,
  validateBranchAdminAction,
} from "@/lib/supabase/server-auth";
import { OrderStatus, AdminOrder, OrderItem } from "@/types/admin";

export interface CreateOrderItemInput {
  productId: string;
  requestedQuantity: number;
  unitPrice?: number;
}

export interface CreateOrderInput {
  branchId: string;
  items: CreateOrderItemInput[];
  weekStart?: string;
  requestedDeliveryDate?: string;
  notes?: string;
}

export interface ResubmitOrderItemInput {
  productId: string;
  crateQuantity: number;
}

export interface ResubmitOrderInput {
  orderId: string;
  items: ResubmitOrderItemInput[];
  requestedDeliveryDate?: string;
  branchNotes?: string;
}

export interface ActionResult<T = any> {
  success: boolean;
  message: string;
  data?: T;
  error?: string;
}

// Valid lifecycle transitions for orders
const ALLOWED_ORDER_TRANSITIONS: Record<string, string[]> = {
  draft: ["submitted", "cancelled"],
  submitted: ["under_review", "approved", "cancelled", "amendment_requested"],
  under_review: ["approved", "cancelled", "submitted", "amendment_requested"],
  approved: ["preparation", "ready_for_dispatch", "cancelled"],
  preparation: ["ready_for_dispatch", "cancelled"],
  ready_for_dispatch: ["dispatched", "cancelled"],
  dispatched: ["delivered", "partially_delivered"],
  delivered: [],
  partially_delivered: ["delivered"],
  cancelled: [],
  amendment_requested: ["submitted", "under_review", "approved", "cancelled"],
};

/**
 * Computes the Monday of the current week if weekStart is not provided.
 */
function getDefaultWeekStart(): string {
  const d = new Date();
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(d.setDate(diff));
  return monday.toISOString().split("T")[0];
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Creates a new order using the transactional RPC or safe transactional writes.
 */
async function validateBranchOrderingEligibility(
  supabase: any,
  branchId: string,
  productIds: string[]
): Promise<{ ok: true } | { ok: false; message: string; error: string }> {
  try {
    const branchRes = await supabase
      .from("branches")
      .select("id, is_active")
      .eq("id", branchId)
      .maybeSingle();

    if (branchRes && !branchRes.error && branchRes.data && branchRes.data.is_active === false) {
      return {
        ok: false,
        message: "Target branch is currently closed/inactive. Order submissions are disabled.",
        error: "BRANCH_INACTIVE",
      };
    }

    const assignRes = await supabase
      .from("branch_products")
      .select("product_id")
      .eq("branch_id", branchId)
      .eq("is_assigned", true);

    if (assignRes && !assignRes.error && Array.isArray(assignRes.data)) {
      const assignedSet = new Set(assignRes.data.map((r: any) => r.product_id));
      const unassigned = productIds.filter((pid) => !assignedSet.has(pid));
      if (unassigned.length > 0) {
        return {
          ok: false,
          message: `One or more selected products are not assigned to this branch (${unassigned[0]}).`,
          error: "PRODUCT_NOT_ASSIGNED",
        };
      }
    }
  } catch {
    // Allow authoritative DB RPCs (rpc_create_order / rpc_resubmit_order) to enforce when mocked
  }
  return { ok: true };
}

export async function createOrderAction(
  input: CreateOrderInput
): Promise<ActionResult<{ orderId: string; orderNumber: number | string }>> {
  try {
    if (!input.branchId || !UUID_REGEX.test(input.branchId)) {
      return {
        success: false,
        message: "A valid branch UUID is required to create an order.",
        error: "INVALID_IDENTIFIER",
      };
    }

    const auth = await validateBranchAdminAction(input.branchId);
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Unauthorized to place orders for this branch.",
        error: auth.error || "FORBIDDEN",
      };
    }

    if (!input.items || input.items.length === 0) {
      return {
        success: false,
        message: "Order must contain at least one product item.",
        error: "VALIDATION_ERROR",
      };
    }

    for (const it of input.items) {
      if (!it.productId || !UUID_REGEX.test(it.productId)) {
        return {
          success: false,
          message: `Invalid product identifier format: ${it.productId}. UUID required.`,
          error: "INVALID_IDENTIFIER",
        };
      }
      if (it.requestedQuantity <= 0 || !Number.isFinite(it.requestedQuantity)) {
        return {
          success: false,
          message: `Invalid product quantity for item ${it.productId}: must be a positive number.`,
          error: "INVALID_QUANTITY",
        };
      }
    }

    const rawDeliveryDate = (input.requestedDeliveryDate || input.weekStart || "").trim();
    const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(rawDeliveryDate)
      ? rawDeliveryDate
      : getDefaultWeekStart();
    const supabase = await createServerSupabaseClient();

    // Enforce server-side authorized branch identity (do not trust unverified client branch ID)
    const normalizedRole = auth.profile?.role?.toLowerCase().replace(/-/g, "_");
    const targetBranchId =
      normalizedRole === "branch_admin"
        ? (auth.profile?.branch_id || input.branchId)
        : input.branchId;

    // 0. Proactively check if a pending order already exists for this branch
    const { data: existingPendingOrder } = await supabase
      .from("orders")
      .select("id, order_number, status")
      .eq("branch_id", targetBranchId)
      .in("status", ["submitted", "under_review"])
      .limit(1)
      .maybeSingle();

    if (existingPendingOrder) {
      return {
        success: false,
        message: `A replenishment order (ORD-2026-${existingPendingOrder.order_number}) is already pending review for this branch.`,
        error: "PENDING_ORDER_EXISTS",
        data: {
          orderId: existingPendingOrder.id,
          orderNumber: existingPendingOrder.order_number,
        },
      };
    }

    const eligibility = await validateBranchOrderingEligibility(
      supabase,
      targetBranchId,
      input.items.map((it) => it.productId)
    );
    if (!eligibility.ok) {
      return {
        success: false,
        message: eligibility.message,
        error: eligibility.error,
      };
    }

    // 1. Attempt atomic RPC invocation
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_create_order", {
      p_branch_id: targetBranchId,
      p_week_start: weekStart,
      p_notes: input.notes || null,
      p_items: input.items.map((it) => ({
        product_id: it.productId,
        requested_quantity: it.requestedQuantity,
        unit_price: it.unitPrice || null,
      })),
    });

    if (rpcError) {
      const isUniqueOrPending =
        rpcError.code === "23505" ||
        rpcError.message?.toLowerCase().includes("pending review") ||
        rpcError.message?.toLowerCase().includes("idx_orders_one_pending_per_branch");

      if (isUniqueOrPending) {
        return {
          success: false,
          message: rpcError.message || "A replenishment order is already pending review for this branch.",
          error: "PENDING_ORDER_EXISTS",
        };
      }

      return {
        success: false,
        message: rpcError.message || "Failed to place order.",
        error: rpcError.code || "RPC_ERROR",
      };
    }

    if (rpcData && (rpcData as any).success) {
      try {
        revalidatePath("/admin/super-admin");
        revalidatePath("/admin/branch");
        revalidatePath("/admin/delivery");
      } catch {
        // Safe to ignore outside request context (e.g. CLI or unit tests)
      }

      return {
        success: true,
        message: "Order placed successfully.",
        data: {
          orderId: (rpcData as any).order_id,
          orderNumber: (rpcData as any).order_number,
        },
      };
    }

    return {
      success: false,
      message: "Unexpected response from order creation service.",
      error: "UNEXPECTED_RESPONSE",
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "An unexpected error occurred while placing order.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Approves an order and updates approved quantities.
 * Strictly requires Super Admin authorization.
 */
export async function approveOrderAction(
  orderId: string,
  approvedItems?: { productId: string; approvedQuantity: number }[],
  notes?: string
): Promise<ActionResult<{ orderId: string }>> {
  try {
    const auth = await validateSuperAdminAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Super Admin privileges required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    if (!orderId || !UUID_REGEX.test(orderId)) {
      return {
        success: false,
        message: "Invalid order identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    const supabase = await createServerSupabaseClient();

    // 1. Try atomic RPC
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_approve_order", {
      p_order_id: orderId,
      p_approved_items: approvedItems
        ? approvedItems.map((i) => ({
            product_id: i.productId,
            approved_quantity: i.approvedQuantity,
          }))
        : null,
      p_notes: notes || null,
    });

    if (rpcError) {
      return {
        success: false,
        message: rpcError.message || "Failed to approve order.",
        error: rpcError.code || "RPC_ERROR",
      };
    }

    if (rpcData && (rpcData as any).success) {
      try {
        revalidatePath("/admin/super-admin");
        revalidatePath("/admin/branch");
        revalidatePath("/admin/delivery");
      } catch {
        // Safe to ignore outside request context
      }

      return {
        success: true,
        message: "Order approved successfully.",
        data: { orderId },
      };
    }

    return {
      success: false,
      message: "Unexpected response from order approval service.",
      error: "UNEXPECTED_RESPONSE",
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to approve order.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Updates order lifecycle status with transition validation.
 */
export async function updateOrderStatusAction(
  orderId: string,
  newStatus: string,
  notes?: string
): Promise<ActionResult> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: "Authentication required to update order status.",
        error: "UNAUTHENTICATED",
      };
    }

    if (!orderId || !UUID_REGEX.test(orderId)) {
      return {
        success: false,
        message: "Invalid order identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    const supabase = await createServerSupabaseClient();
    const { data: order, error: fetchError } = await supabase
      .from("orders")
      .select("id, status, branch_id")
      .eq("id", orderId)
      .single();

    if (fetchError || !order) {
      return {
        success: false,
        message: "Order not found.",
        error: "NOT_FOUND",
      };
    }

    // Check transition
    const normalizedNewStatus = newStatus.replace(/-/g, "_");
    const currentStatus = order.status ? order.status.replace(/-/g, "_") : "";
    const allowed =
      ALLOWED_ORDER_TRANSITIONS[order.status] ||
      ALLOWED_ORDER_TRANSITIONS[currentStatus] ||
      [];
    if (!allowed.includes(newStatus) && !allowed.includes(normalizedNewStatus)) {
      return {
        success: false,
        message: `Invalid status transition from '${order.status}' to '${newStatus}'.`,
        error: "INVALID_TRANSITION",
      };
    }

    // Role-based authorization
    const normalizedRole = auth.profile?.role?.toLowerCase().replace(/-/g, "_");
    const isSuperAdmin = normalizedRole === "super_admin";
    if (!isSuperAdmin) {
      if (order.branch_id !== auth.profile?.branch_id) {
        return {
          success: false,
          message: "Unauthorized: Cannot modify an order for another branch.",
          error: "FORBIDDEN",
        };
      }
      if (normalizedNewStatus !== "cancelled" && normalizedNewStatus !== "submitted") {
        return {
          success: false,
          message: "Branch Admins can only submit or cancel their orders.",
          error: "FORBIDDEN",
        };
      }
    }

    // Perform update and verify row mutation in database using .select()
    const { data: updatedRows, error: updateError } = await supabase
      .from("orders")
      .update({
        status: normalizedNewStatus,
        notes: notes || undefined,
        updated_at: new Date().toISOString(),
      })
      .eq("id", orderId)
      .select("id, status, notes");

    if (updateError) {
      return {
        success: false,
        message: updateError.message,
        error: updateError.code || "DB_ERROR",
      };
    }

    if (!updatedRows || updatedRows.length === 0) {
      return {
        success: false,
        message: "No order record was updated; check database permissions or order ID.",
        error: "NO_ROWS_UPDATED",
      };
    }

    try {
      await supabase.from("audit_logs").insert({
        actor_id: auth.user!.id,
        action: "ORDER_STATUS_UPDATED",
        entity_type: "order",
        entity_id: orderId,
        details: { previousStatus: order.status, newStatus: normalizedNewStatus, notes },
      });
    } catch (auditErr) {
      console.warn("[updateOrderStatusAction] Audit log write warning:", auditErr);
    }

    try {
      revalidatePath("/admin/super-admin");
      revalidatePath("/admin/branch");
      revalidatePath("/admin/delivery");
    } catch {
      // Safe to ignore outside request context
    }

    return {
      success: true,
      message: `Order status updated to ${newStatus}.`,
      data: { orderId, status: normalizedNewStatus },
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to update order status.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Rejects an order with a mandatory reason. Strictly requires Super Admin authorization.
 */
export async function rejectOrderAction(
  orderId: string,
  reason: string
): Promise<ActionResult<{ orderId: string; status: string }>> {
  const auth = await validateSuperAdminAction();
  if (!auth.isAuthorized) {
    return {
      success: false,
      message: auth.message || "Unauthorized: Super Admin privileges required.",
      error: auth.error || "FORBIDDEN",
    };
  }

  if (!orderId || !UUID_REGEX.test(orderId)) {
    return {
      success: false,
      message: "Invalid order identifier format (UUID required).",
      error: "INVALID_IDENTIFIER",
    };
  }

  if (!reason || !reason.trim()) {
    return {
      success: false,
      message: "Please provide a reason for order rejection.",
      error: "VALIDATION_ERROR",
    };
  }

  return updateOrderStatusAction(orderId, "cancelled", `Rejected by factory: ${reason.trim()}`);
}

/**
 * Returns an order to branch for correction. Strictly requires Super Admin authorization.
 */
export async function returnOrderForCorrectionAction(
  orderId: string,
  feedback: string
): Promise<ActionResult<{ orderId: string; status: string }>> {
  const auth = await validateSuperAdminAction();
  if (!auth.isAuthorized) {
    return {
      success: false,
      message: auth.message || "Unauthorized: Super Admin privileges required.",
      error: auth.error || "FORBIDDEN",
    };
  }

  if (!orderId || !UUID_REGEX.test(orderId)) {
    return {
      success: false,
      message: "Invalid order identifier format (UUID required).",
      error: "INVALID_IDENTIFIER",
    };
  }

  if (!feedback || !feedback.trim()) {
    return {
      success: false,
      message: "Please describe what the branch needs to adjust before the order can be approved.",
      error: "VALIDATION_ERROR",
    };
  }

  return updateOrderStatusAction(orderId, "amendment_requested", `Correction required: ${feedback.trim()}`);
}

/**
 * Requests an amendment on an approved order.
 */
export async function requestOrderAmendmentAction(
  orderId: string,
  amendmentNotes: string
): Promise<ActionResult> {
  return updateOrderStatusAction(orderId, "amendment_requested", amendmentNotes);
}

/**
 * Resubmits an order returned for correction or draft.
 * Updates order line items, sets status back to 'submitted', and clears correction state
 * while strictly preserving original order ID and order number.
 */
export async function resubmitCorrectedOrderAction(
  input: ResubmitOrderInput
): Promise<ActionResult<{ orderId: string; orderNumber: string }>> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized || !auth.user || !auth.profile) {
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
    const seenProductIds = new Set<string>();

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

    const supabase = await createServerSupabaseClient();

    // 1. Fetch current order to verify ownership and eligible state
    const { data: order, error: orderFetchErr } = await supabase
      .from("orders")
      .select("id, order_number, branch_id, status, notes, week_start, approved_at")
      .eq("id", input.orderId)
      .single();

    if (orderFetchErr || !order) {
      return {
        success: false,
        message: "Order not found.",
        error: "NOT_FOUND",
      };
    }

    if (order.approved_at) {
      return {
        success: false,
        message: "Order has already been approved and cannot be resubmitted or modified.",
        error: "ORDER_ALREADY_APPROVED",
      };
    }

    // Explicit Role Authorization: Only super_admin and branch_admin are permitted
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

    const eligibility = await validateBranchOrderingEligibility(
      supabase,
      order.branch_id,
      input.items.map((it) => it.productId)
    );
    if (!eligibility.ok) {
      return {
        success: false,
        message: eligibility.message,
        error: eligibility.error,
      };
    }

    // Prepare date
    let formattedDeliveryDate: string | undefined = undefined;
    if (input.requestedDeliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(input.requestedDeliveryDate.trim())) {
      formattedDeliveryDate = input.requestedDeliveryDate.trim();
    }

    // 2. Authoritative database RPC execution (sole database mutation path)
    const rpcPayload = {
      p_order_id: input.orderId,
      p_week_start: formattedDeliveryDate || order.week_start || getDefaultWeekStart(),
      p_notes: input.branchNotes !== undefined ? input.branchNotes.trim() : order.notes,
      p_items: input.items.map((it) => ({
        product_id: it.productId,
        quantity: it.crateQuantity,
      })),
    };

    const { data: rpcRes, error: rpcErr } = await supabase.rpc("rpc_resubmit_order", rpcPayload);

    if (rpcErr) {
      return {
        success: false,
        message: rpcErr.message || "Failed to resubmit order via database procedure.",
        error: rpcErr.code || "RPC_ERROR",
      };
    }

    if (!rpcRes || !rpcRes.success) {
      return {
        success: false,
        message: rpcRes?.message || "Order resubmission failed to complete.",
        error: "RESUBMISSION_FAILED",
      };
    }

    try {
      revalidatePath("/admin/super-admin");
      revalidatePath("/admin/branch");
    } catch {}

    return {
      success: true,
      message: `Order #ORD-2026-${order.order_number} has been updated and resubmitted to Varavoor Factory.`,
      data: {
        orderId: order.id,
        orderNumber: `ORD-2026-${order.order_number}`,
      },
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "An unexpected error occurred while resubmitting order.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Saves or updates a draft order.
 */
export async function saveOrderDraftAction(
  input: CreateOrderInput
): Promise<ActionResult<{ orderId: string }>> {
  try {
    if (!input.branchId || !UUID_REGEX.test(input.branchId)) {
      return {
        success: false,
        message: "A valid branch UUID is required to save a draft order.",
        error: "INVALID_IDENTIFIER",
      };
    }

    const auth = await validateBranchAdminAction(input.branchId);
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Unauthorized.",
        error: "FORBIDDEN",
      };
    }

    const supabase = await createServerSupabaseClient();
    const rawDeliveryDate = (input.requestedDeliveryDate || input.weekStart || "").trim();
    const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(rawDeliveryDate)
      ? rawDeliveryDate
      : getDefaultWeekStart();

    const { data: orderData, error: orderError } = await supabase
      .from("orders")
      .insert({
        branch_id: input.branchId,
        week_start: weekStart,
        status: "draft",
        notes: input.notes || null,
        created_by: auth.user!.id,
      })
      .select("id")
      .single();

    if (orderError || !orderData) {
      return {
        success: false,
        message: `Failed to save draft: ${orderError?.message}`,
        error: orderError?.code || "DB_ERROR",
      };
    }

    if (input.items && input.items.length > 0) {
      for (const it of input.items) {
        if (!it.productId || !UUID_REGEX.test(it.productId) || it.requestedQuantity <= 0) {
          // Clean up draft order if items are invalid
          await supabase.from("orders").delete().eq("id", orderData.id);
          return {
            success: false,
            message: `Invalid product quantity or ID format in draft items.`,
            error: "INVALID_ITEM",
          };
        }
      }

      const itemsToInsert = input.items.map((it) => ({
        order_id: orderData.id,
        product_id: it.productId,
        requested_quantity: it.requestedQuantity,
        approved_quantity: 0,
      }));
      const { error: itemsError } = await supabase.from("order_items").insert(itemsToInsert);
      if (itemsError) {
        // Roll back newly created draft order to prevent orphaned draft
        await supabase.from("orders").delete().eq("id", orderData.id);
        return {
          success: false,
          message: `Failed to save draft order items; rolled back draft: ${itemsError.message}`,
          error: itemsError.code || "DB_ERROR",
        };
      }
    }

    return {
      success: true,
      message: "Draft saved successfully.",
      data: { orderId: orderData.id },
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to save draft.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Confirms shipment receipt for a branch's delivery.
 * Enforces strict two-stage delivery verification and branch isolation:
 * Stage 1: Delivery staff marks stop delivered.
 * Stage 2: Destination branch owner confirms physical receipt.
 */
export async function confirmOrderReceiptAction(data: {
  orderId: string;
  dispatchId?: string;
  receiptStatus?: "intact" | "discrepancy" | "rejected";
  notes?: string;
  items?: {
    quantityExpected: number;
    quantityReceived?: number;
    discrepancyNote?: string;
  }[];
  receivedMap?: Record<string, number>;
  missingMap?: Record<string, number>;
  damagedMap?: Record<string, number>;
}): Promise<ActionResult> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized || !auth.profile) {
      return { success: false, message: "Authentication required.", error: "UNAUTHENTICATED" };
    }

    const normalizedRole = auth.profile.role.toLowerCase().replace(/-/g, "_");

    // 1. Role Authorization: Delivery staff cannot confirm physical receipt
    if (normalizedRole === "delivery_staff") {
      return {
        success: false,
        message: "Delivery staff are not permitted to confirm physical receipt. Only the destination branch owner/administrator may confirm receipt.",
        error: "FORBIDDEN",
      };
    }

    if (normalizedRole !== "super_admin" && normalizedRole !== "branch_admin") {
      return {
        success: false,
        message: "Unauthorized: Only destination branch administrators or Super Admin can confirm physical receipt.",
        error: "FORBIDDEN",
      };
    }

    if (!data.orderId || !UUID_REGEX.test(data.orderId)) {
      return {
        success: false,
        message: "Invalid order identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    if (data.dispatchId && !UUID_REGEX.test(data.dispatchId)) {
      return {
        success: false,
        message: "Invalid dispatch identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    const supabase = await createServerSupabaseClient();

    // 2. Fetch destination order and order items to verify branch isolation and authoritative quantities
    const { data: orderRecord, error: orderErr } = await supabase
      .from("orders")
      .select("id, branch_id, status, order_items(product_id, approved_quantity)")
      .eq("id", data.orderId)
      .maybeSingle();

    if (orderErr || !orderRecord) {
      return {
        success: false,
        message: "Order record not found.",
        error: "NOT_FOUND",
      };
    }

    // Build authoritative manifest map for this order
    const authoritativeItemMap = new Map<string, number>();
    const rawOrderItems = Array.isArray(orderRecord.order_items) ? orderRecord.order_items : [];

    // Branch isolation: Branch Admins can only confirm their own branch's deliveries
    if (normalizedRole === "branch_admin") {
      if (!auth.profile.branch_id || auth.profile.branch_id !== orderRecord.branch_id) {
        return {
          success: false,
          message: "Unauthorized: You may only confirm physical receipt for shipments destined for your authorized branch.",
          error: "FORBIDDEN",
        };
      }
    }

    // 3. Duplicate Check: Ensure physical receipt hasn't already been confirmed
    const { data: existingReceipt } = await supabase
      .from("receipts")
      .select("id, receipt_number, confirmed_at")
      .eq("order_id", data.orderId)
      .maybeSingle();

    if (existingReceipt) {
      return {
        success: false,
        message: `Shipment receipt was already confirmed (Receipt #${existingReceipt.receipt_number}).`,
        error: "ALREADY_CONFIRMED",
      };
    }

    // 4. Exact Dispatch-Stop Identification: Require explicit dispatchId for dispatched orders
    const dispatchId = data.dispatchId;
    if (!dispatchId) {
      // Check if dispatch stop exists
      const { data: anyStops } = await supabase
        .from("dispatch_orders")
        .select("dispatch_id")
        .eq("order_id", data.orderId)
        .limit(1);

      if (anyStops && anyStops.length > 0) {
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

    if (!UUID_REGEX.test(dispatchId)) {
      return {
        success: false,
        message: "Invalid dispatch identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    // Resolve exact stop
    const { data: stopData, error: stopErr } = await supabase
      .from("dispatch_orders")
      .select("id, dispatch_id, order_id, status, delivered_at, delivered_by, created_at")
      .eq("dispatch_id", dispatchId)
      .eq("order_id", data.orderId)
      .maybeSingle();

    if (stopErr || !stopData) {
      return {
        success: false,
        message: `Mismatched or nonexistent dispatch stop: Order ${data.orderId} is not associated with dispatch ${dispatchId}.`,
        error: "STAGE_ONE_INCOMPLETE",
      };
    }

    // Verify Stage 1 completion on exact stop
    const isStopDelivered =
      stopData.status === "delivered" ||
      stopData.status === "partially_delivered" ||
      stopData.status === "partially-delivered" ||
      Boolean(stopData.delivered_at);

    if (!isStopDelivered) {
      return {
        success: false,
        message: `Stage 1 incomplete: Delivery staff has not marked this specific stop as delivered (current status: ${stopData.status}).`,
        error: "STAGE_ONE_INCOMPLETE",
      };
    }

    // Authoritative dispatch quantity resolution:
    // Priority 1: Per-order allocation from dispatch_order_items
    // Priority 2: Single-stop allocation from dispatch_items
    // Priority 3: Approved commercial allocation from order_items
    const { data: doiRows } = await supabase
      .from("dispatch_order_items")
      .select("product_id, quantity_loaded")
      .eq("dispatch_id", dispatchId)
      .eq("order_id", data.orderId);

    const doiMap = new Map<string, number>();
    if (doiRows && doiRows.length > 0) {
      for (const row of doiRows as any[]) {
        if (row.product_id) {
          doiMap.set(row.product_id, Number(row.quantity_loaded) || 0);
        }
      }
    }

    const { data: allStopsForDispatch } = await supabase
      .from("dispatch_orders")
      .select("id")
      .eq("dispatch_id", dispatchId);

    const isMultiStop = allStopsForDispatch && allStopsForDispatch.length > 1;

    let singleStopDiMap = new Map<string, number>();
    if (!isMultiStop) {
      const { data: diRows } = await supabase
        .from("dispatch_items")
        .select("product_id, quantity_loaded")
        .eq("dispatch_id", dispatchId);

      if (diRows && diRows.length > 0) {
        for (const row of diRows as any[]) {
          if (row.product_id) {
            singleStopDiMap.set(row.product_id, Number(row.quantity_loaded) || 0);
          }
        }
      }
    }

    for (const oi of rawOrderItems) {
      if (oi && oi.product_id && (Number(oi.approved_quantity) || 0) > 0) {
        if (isMultiStop) {
          if (!doiMap.has(oi.product_id)) {
            return {
              success: false,
              message: `Validation error: Missing per-order dispatch allocation for product ${oi.product_id} on multi-stop dispatch ${dispatchId}. Cannot fall back to approved quantity.`,
              error: "VALIDATION_ERROR",
            };
          }
          authoritativeItemMap.set(oi.product_id, doiMap.get(oi.product_id)!);
        } else {
          // Single-stop: doiMap first, then verified singleStopDiMap
          if (doiMap.has(oi.product_id)) {
            authoritativeItemMap.set(oi.product_id, doiMap.get(oi.product_id)!);
          } else if (singleStopDiMap.has(oi.product_id)) {
            authoritativeItemMap.set(oi.product_id, singleStopDiMap.get(oi.product_id)!);
          } else {
            return {
              success: false,
              message: `Validation error: No physical load evidence found for product ${oi.product_id} on order ${data.orderId}. Cannot confirm receipt.`,
              error: "VALIDATION_ERROR",
            };
          }
        }
      }
    }

    // Determine status
    let status = data.receiptStatus;
    if (!status) {
      const hasMissing = data.missingMap && Object.values(data.missingMap).some((v) => v > 0);
      const hasDamaged = data.damagedMap && Object.values(data.damagedMap).some((v) => v > 0);
      status = hasMissing || hasDamaged ? "discrepancy" : "intact";
    }

    // Build items list
    let receiptItems = data.items || [];
    if (receiptItems.length === 0 && data.receivedMap) {
      receiptItems = Object.entries(data.receivedMap).map(([pId, received]) => {
        const missing = data.missingMap?.[pId] || 0;
        const damaged = data.damagedMap?.[pId] || 0;
        const authQty = authoritativeItemMap.get(pId) ?? (received + missing + damaged);
        return {
          productId: pId,
          quantityExpected: authQty,
          quantityReceived: received,
          quantityDamaged: damaged,
          discrepancyNote:
            missing > 0 || damaged > 0
              ? `Missing: ${missing}, Damaged: ${damaged}`
              : undefined,
        };
      });
    }

    // 5. Quantity validation: strict finite numbers, authoritative manifest binding, duplicate check, and boundary checks
    const seenProductIds = new Set<string>();

    for (const item of receiptItems) {
      const pId = (item as any).productId || (item as any).product_id;
      if (!pId || typeof pId !== "string" || !UUID_REGEX.test(pId)) {
        return {
          success: false,
          message: `Invalid product identifier format: ${pId}`,
          error: "VALIDATION_ERROR",
        };
      }

      // V-04: Reject duplicate product IDs
      if (seenProductIds.has(pId)) {
        return {
          success: false,
          message: `Validation error: Duplicate product entry detected for product ${pId}.`,
          error: "VALIDATION_ERROR",
        };
      }
      seenProductIds.add(pId);

      // V-05: Reject undispatched products
      if (authoritativeItemMap.size > 0 && !authoritativeItemMap.has(pId)) {
        return {
          success: false,
          message: `Validation error: Product ${pId} was not dispatched as part of order ${data.orderId}.`,
          error: "VALIDATION_ERROR",
        };
      }

      const rawExp = item.quantityExpected;
      const rawRec = item.quantityReceived;
      const rawDam = (item as any).quantityDamaged;

      // V-01: Strict finite number validation (reject NaN, Infinity, -Infinity, strings, nulls where invalid)
      if (typeof rawExp !== "number" || !Number.isFinite(rawExp) ||
          (rawRec !== undefined && (typeof rawRec !== "number" || !Number.isFinite(rawRec))) ||
          (rawDam !== undefined && (typeof rawDam !== "number" || !Number.isFinite(rawDam)))) {
        return {
          success: false,
          message: "All quantities must be valid, finite numbers.",
          error: "VALIDATION_ERROR",
        };
      }

      const exp = rawExp;
      const rec = rawRec ?? exp;
      const dam = rawDam ?? 0;

      if (exp < 0 || rec < 0 || dam < 0) {
        return {
          success: false,
          message: "Received, expected, and damaged quantities must be non-negative numbers.",
          error: "VALIDATION_ERROR",
        };
      }

      // V-03: Verify expected matches database manifest
      if (authoritativeItemMap.has(pId)) {
        const authQty = authoritativeItemMap.get(pId)!;
        if (exp !== authQty) {
          return {
            success: false,
            message: `Validation error: Expected quantity (${exp}) does not match authoritative dispatched quantity (${authQty}) for product ${pId}.`,
            error: "VALIDATION_ERROR",
          };
        }
      }

      // V-02: Quantity upper bound validation (even if exp = 0)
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

    // Manifest completeness verification: every product in the authoritative manifest must be explicitly accounted for
    for (const [manifestPid, authQty] of authoritativeItemMap.entries()) {
      if (authQty > 0 && !seenProductIds.has(manifestPid)) {
        return {
          success: false,
          message: `Validation error: Incomplete receipt manifest. Dispatched product ${manifestPid} was not accounted for in receipt submission.`,
          error: "VALIDATION_ERROR",
        };
      }
    }

    // 6. Invoke authoritative transactional RPC
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_confirm_receipt", {
      p_dispatch_id: dispatchId,
      p_order_id: data.orderId,
      p_receipt_status: status,
      p_notes: data.notes || null,
      p_items: receiptItems.map((i) => ({
        product_id: (i as any).productId || (i as any).product_id || null,
        quantity_expected: i.quantityExpected,
        quantity_received: i.quantityReceived ?? i.quantityExpected,
        quantity_damaged: (i as any).quantityDamaged ?? 0,
        discrepancy_note: i.discrepancyNote || null,
      })),
    });

    if (rpcError) {
      const errMsg = rpcError.message || "";
      if (errMsg.includes("already confirmed") || rpcError.code === "P0003") {
        return {
          success: false,
          message: "Shipment receipt was already confirmed.",
          error: "ALREADY_CONFIRMED",
        };
      }
      if (
        errMsg.includes("has not yet marked shipment as delivered") ||
        errMsg.includes("No dispatch stop record found") ||
        errMsg.includes("Mismatched or nonexistent dispatch stop") ||
        rpcError.code === "P0002"
      ) {
        return {
          success: false,
          message: rpcError.message || "Stage 1 incomplete: Delivery staff must mark the shipment as delivered before physical receipt can be confirmed.",
          error: "STAGE_ONE_INCOMPLETE",
        };
      }
      if (
        errMsg.includes("Validation error") ||
        errMsg.includes("Dispatch identifier")
      ) {
        return {
          success: false,
          message: rpcError.message,
          error: "VALIDATION_ERROR",
        };
      }
      if (
        errMsg.includes("Branch isolation violation") ||
        errMsg.includes("Unauthorized")
      ) {
        return {
          success: false,
          message: rpcError.message,
          error: "FORBIDDEN",
        };
      }

      const isFunctionMissing =
        rpcError.code === "PGRST202" ||
        errMsg.includes("function public.rpc_confirm_receipt") ||
        errMsg.includes("could not find the function");

      if (isFunctionMissing) {
        return {
          success: false,
          message: "Receipt confirmation service is unavailable. Please ensure database migrations are applied.",
          error: "RPC_UNAVAILABLE",
        };
      }

      return {
        success: false,
        message: rpcError.message || "Failed to confirm receipt.",
        error: rpcError.code || "RPC_ERROR",
      };
    }

    if (rpcData && (rpcData as any).success) {
      // Check if all stops for this dispatch now have verified receipts, and auto-complete parent dispatch if eligible
      try {
        const { data: stops } = await supabase
          .from("dispatch_orders")
          .select("order_id, status")
          .eq("dispatch_id", dispatchId);

        if (stops && stops.length > 0) {
          const { data: confirmedReceipts } = await supabase
            .from("receipts")
            .select("order_id")
            .eq("dispatch_id", dispatchId)
            .not("confirmed_by", "is", null);

          const confirmedSet = new Set((confirmedReceipts || []).map((r: any) => r.order_id));
          const allDeliveredAndConfirmed = stops.every(
            (s: any) =>
              (s.status === "delivered" || s.status === "partially_delivered") &&
              confirmedSet.has(s.order_id)
          );

          if (allDeliveredAndConfirmed) {
            await supabase.rpc("rpc_update_dispatch_trip", {
              p_dispatch_id: dispatchId,
              p_status: "completed",
            });
          }
        }
      } catch (autoCompleteErr) {
        console.warn("Non-fatal: could not auto-complete dispatch trip after receipt verification:", autoCompleteErr);
      }

      try {
        revalidatePath("/admin/branch");
        revalidatePath("/admin/super-admin");
        revalidatePath("/admin/delivery");
      } catch {
        // Safe to ignore outside request context
      }

      return {
        success: true,
        message: (rpcData as any).already_confirmed
          ? "Shipment receipt was already confirmed."
          : "Shipment physical receipt confirmed and verified.",
        data: rpcData,
      };
    }

    if (rpcData && (rpcData as any).already_confirmed) {
      return {
        success: false,
        message: (rpcData as any).message || "Shipment receipt was already confirmed.",
        error: "ALREADY_CONFIRMED",
      };
    }

    return {
      success: false,
      message: (rpcData as any)?.message || "Failed to confirm physical receipt.",
      error: "RPC_ERROR",
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to confirm receipt.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Retrieves canonical order records from Supabase.
 * Enforces role-based visibility: Super Admin and Delivery Staff see network orders;
 * Branch Admins are isolated to their authorized branch only.
 */
export async function getOrdersAction(): Promise<ActionResult<AdminOrder[]>> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized || !auth.profile) {
      return {
        success: false,
        message: "Authentication required to view orders.",
        error: "UNAUTHENTICATED",
      };
    }

    const normalizedRole = auth.profile.role.toLowerCase().replace(/-/g, "_");
    const supabase = await createServerSupabaseClient();

    let dbOrders: any[] | null = null;
    const { data: rpcData, error: rpcErr } = await supabase.rpc("rpc_get_orders");
    if (!rpcErr && Array.isArray(rpcData)) {
      dbOrders = rpcData;
    } else {
      let query = supabase
        .from("orders")
        .select(`
          id,
          order_number,
          branch_id,
          week_start,
          status,
          notes,
          submitted_at,
          created_at,
          branches (
            id,
            code,
            name,
            district
          ),
          order_items (
            id,
            product_id,
            requested_quantity,
            approved_quantity,
            unit_price,
            products (
              id,
              sku,
              name
            )
          ),
          dispatch_orders (
            dispatch_id,
            status,
            delivered_at,
            delivered_by,
            dispatches (
              id,
              status,
              dispatch_number
            )
          )
        `)
        .order("created_at", { ascending: false });

      // Branch Admin isolation: strictly filter by assigned branch
      if (normalizedRole === "branch_admin") {
        if (!auth.profile.branch_id) {
          return {
            success: true,
            data: [],
            message: "No branch assigned to authenticated profile.",
          };
        }
        query = query.eq("branch_id", auth.profile.branch_id);
      }

      const { data, error: dbError } = await query;

      if (dbError) {
        return {
          success: false,
          message: dbError.message || "Failed to fetch orders.",
          error: dbError.code || "DB_ERROR",
        };
      }
      dbOrders = data;
    }

    if (!dbOrders || dbOrders.length === 0) {
      return { success: true, message: "No orders found.", data: [] };
    }

    // Batch query receipts and invoices for all fetched orders
    const orderIds = dbOrders.map((ord: any) => ord.id).filter(Boolean);
    const receiptsMap = new Map<string, any>();
    const invoicesMap = new Map<string, any>();

    if (orderIds.length > 0) {
      try {
        const [receiptsRes, invoicesRes] = await Promise.all([
          supabase
            .from("receipts")
            .select(`
              id,
              order_id,
              receipt_number,
              receipt_status,
              confirmed_by,
              confirmed_at,
              notes,
              profiles:confirmed_by (
                id,
                full_name
              )
            `)
            .in("order_id", orderIds),
          supabase
            .from("invoices")
            .select("id, order_id, invoice_number, invoice_date, grand_total, status")
            .in("order_id", orderIds),
        ]);

        if (receiptsRes.data) {
          for (const r of receiptsRes.data) {
            const profile = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles;
            receiptsMap.set(r.order_id, {
              id: r.id,
              receiptNumber: r.receipt_number,
              receiptStatus: r.receipt_status,
              confirmedBy: r.confirmed_by,
              confirmedByName: profile?.full_name || "Branch Administrator",
              confirmedAt: r.confirmed_at,
              notes: r.notes || undefined,
            });
          }
        }

        if (invoicesRes.data) {
          for (const inv of invoicesRes.data) {
            invoicesMap.set(inv.order_id, {
              id: inv.id,
              invoiceNumber: inv.invoice_number,
              invoiceDate: inv.invoice_date,
              grandTotal: Number(inv.grand_total || 0),
              status: inv.status,
            });
          }
        }
      } catch (batchErr) {
        console.warn("[getOrdersAction] Warning batch-fetching receipts/invoices:", batchErr);
      }
    }

    const mappedOrders: AdminOrder[] = dbOrders.map((ord: any) => {
      const branch = Array.isArray(ord.branches) ? ord.branches[0] : ord.branches;
      const rawItems = Array.isArray(ord.order_items) ? ord.order_items : [];
      const items: OrderItem[] = rawItems.map((it: any) => {
        const prod = Array.isArray(it.products) ? it.products[0] : it.products;
        const requestedPacks = Number(it.requested_quantity) || 0;
        const approvedPacks = Number(it.approved_quantity) || 0;
        return {
          productId: it.product_id,
          productName: prod?.name || "Handcrafted Stick",
          sku: prod?.sku || "SKU-STICK",
          packType: "Box of 10 Sticks (1 Crate)",
          requestedPacks,
          requestedUnits: requestedPacks * 10,
          approvedPacks,
          approvedUnits: approvedPacks * 10,
        };
      });

      const totalCrates = items.reduce((sum, it) => sum + it.requestedPacks, 0);
      const totalUnitsRequested = totalCrates * 10;
      const submittedDate = ord.submitted_at ? new Date(ord.submitted_at) : new Date(ord.created_at);
      const timestamp = !isNaN(submittedDate.getTime())
        ? submittedDate.toLocaleDateString("en-IN", {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          })
        : "Recent";

      const rawStops = Array.isArray(ord.dispatch_orders) ? ord.dispatch_orders : [];
      const activeStop = rawStops.find((st: any) => {
        const d = Array.isArray(st.dispatches) ? st.dispatches[0] : st.dispatches;
        return d && !["completed", "cancelled", "failed"].includes(d?.status);
      });
      const assignedDispatchId = activeStop?.dispatch_id || undefined;
      const deliveredAt = activeStop?.delivered_at || ord.delivered_at || undefined;
      const deliveredBy = activeStop?.delivered_by || ord.delivered_by || undefined;
      const normalizedDbStatus = (ord.status?.replace(/_/g, "-") || "submitted") as OrderStatus;
      const effectiveStatus: OrderStatus = assignedDispatchId && normalizedDbStatus !== "delivered" && normalizedDbStatus !== "cancelled"
        ? "dispatched"
        : normalizedDbStatus;

      const stopReceipt = receiptsMap.get(ord.id) || null;
      const stopInvoice = invoicesMap.get(ord.id) || null;

      return {
        id: ord.id,
        orderNumber: `ORD-2026-${ord.order_number}`,
        branchId: ord.branch_id,
        branchName: branch?.name || "Ice Spot Parlour",
        branchCode: branch?.code || `BR-${ord.branch_id.slice(0, 3).toUpperCase()}`,
        destinationFactory: "Varavoor Factory",
        district: branch?.district || "Thrissur",
        submittedAt: timestamp,
        requestedDeliveryDate: ord.week_start || "Next Scheduled Run",
        status: effectiveStatus,
        assignedDispatchId,
        deliveredAt,
        deliveredBy,
        receipt: stopReceipt,
        invoice: stopInvoice,
        totalUnitsRequested,
        totalUnitsApproved: items.reduce((sum, it) => sum + it.approvedUnits, 0),
        branchNotes: ord.notes || "",
        factoryNotes: ord.notes || undefined,
        items,
        timeline: [
          {
            id: `tl-${ord.id}-1`,
            timestamp,
            status: (ord.status?.replace(/_/g, "-") || "submitted") as OrderStatus,
            actorName: branch?.name ? `${branch.name} Admin` : "Branch Admin",
            actorRole: "Branch Admin",
            note: `Order submitted to Varavoor Factory (${totalCrates} crates / ${totalUnitsRequested} sticks)`,
          },
        ],
      };
    });

    return {
      success: true,
      message: "Orders retrieved successfully.",
      data: mappedOrders,
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to fetch orders from server.",
      error: "SERVER_ERROR",
    };
  }
}

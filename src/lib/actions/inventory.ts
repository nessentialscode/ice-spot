"use server";

import { revalidatePath } from "next/cache";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import {
  validateAuthenticatedAction,
  validateSuperAdminAction,
} from "@/lib/supabase/server-auth";
import { AdminProduct } from "@/types/admin";
import { parseFactoryImport } from "@/lib/factoryInventoryImport";

export interface ActionResult<T = any> {
  success: boolean;
  message: string;
  data?: T;
  error?: string;
}

export interface CreateProductInput {
  id?: string;
  sku: string;
  name: string;
  description?: string;
  unit?: string;
  sellingPrice?: number;
  displayOrder?: number;
  category?: string;
  packType?: string;
  unitsPerPack?: number;
  currentStock?: number;
  minStockAlert?: number;
  color?: string;
  imageUrl?: string;
}



/**
 * Adjusts inventory stock level for a product in public.inventory and logs to audit_logs.
 * Strictly requires Super Admin authorization.
 * Never touches obsolete columns on public.products.
 */
export async function adjustInventoryAction(
  productId: string,
  changeAmount: number,
  reason: "Production Output" | "Damaged Stock" | "Inventory Audit" | "Manual Correction" | "Dispatch Fulfillment",
  branchId?: string | null
): Promise<ActionResult<{ productId: string; newStock: number }>> {
  try {
    const auth = await validateSuperAdminAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Super Admin privileges required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!productId || !UUID_REGEX.test(productId)) {
      return {
        success: false,
        message: "Invalid product identifier format (UUID required).",
        error: "INVALID_UUID",
      };
    }

    if (branchId && !UUID_REGEX.test(branchId)) {
      return {
        success: false,
        message: "Invalid branch identifier format (UUID required).",
        error: "INVALID_UUID",
      };
    }

    if (changeAmount === 0 || !Number.isFinite(changeAmount)) {
      return {
        success: false,
        message: "Stock adjustment amount must be a non-zero finite number.",
        error: "INVALID_AMOUNT",
      };
    }

    const supabase = await createServerSupabaseClient();

    // 1. Try atomic RPC
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_adjust_inventory", {
      p_product_id: productId,
      p_branch_id: branchId || null,
      p_delta: changeAmount,
      p_reason: reason,
    });

    if (rpcError) {
      return {
        success: false,
        message: rpcError.message || "Failed to adjust inventory.",
        error: rpcError.code || "RPC_ERROR",
      };
    }

    if (rpcData && (rpcData as any).success) {
      try {
        revalidatePath("/admin/super-admin");
        revalidatePath("/admin/delivery");
      } catch {
        // Ignore outside request context
      }
      return {
        success: true,
        message: `Inventory adjusted by ${changeAmount > 0 ? "+" : ""}${changeAmount}.`,
        data: {
          productId,
          newStock: Number((rpcData as any).quantity),
        },
      };
    }

    return {
      success: false,
      message: "Unexpected response from inventory service.",
      error: "UNEXPECTED_RESPONSE",
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to adjust inventory.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Creates or updates a product in public.products.
 */
export async function createProductAction(
  input: CreateProductInput
): Promise<ActionResult<{ productId: string }>> {
  try {
    const auth = await validateSuperAdminAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: "Super Admin privileges required to manage products.",
        error: "FORBIDDEN",
      };
    }

    if (!input.name?.trim() || !input.sku?.trim()) {
      return {
        success: false,
        message: "Product name and SKU are required.",
        error: "VALIDATION_ERROR",
      };
    }

    const supabase = await createServerSupabaseClient();
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const price = input.sellingPrice;
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0.01 || price > 99999999.99) {
      return {
        success: false,
        message: "Enter a valid wholesale price per box.",
        error: "VALIDATION_ERROR",
      };
    }

    const insertPayload: Record<string, any> = {
      sku: input.sku.trim(),
      name: input.name.trim(),
      description: input.description?.trim() || null,
      unit: input.unit || "pack",
      selling_price: price,
      display_order: input.displayOrder ?? 0,
      is_active: true,
    };
    if (input.id && UUID_REGEX.test(input.id)) {
      insertPayload.id = input.id;
    }

    const { data, error } = await supabase
      .from("products")
      .insert(insertPayload)
      .select("id")
      .single();

    if (error || !data) {
      const isDuplicate = error?.code === "23505" || error?.message?.includes("duplicate");
      return {
        success: false,
        message: isDuplicate
          ? `Product with SKU "${input.sku.trim()}" already exists.`
          : error?.message || "Failed to create product.",
        error: isDuplicate ? "DUPLICATE_SKU" : error?.code || "DB_ERROR",
      };
    }

    if (input.currentStock && Number.isFinite(input.currentStock) && input.currentStock > 0) {
      const unitsPerPack = input.unitsPerPack && input.unitsPerPack > 0 ? input.unitsPerPack : 10;
      const crateDelta = input.currentStock / unitsPerPack;
      const { error: stockError } = await supabase.rpc("rpc_adjust_inventory", {
        p_product_id: data.id,
        p_branch_id: null,
        p_delta: crateDelta,
        p_reason: "Production Output",
      });
      if (stockError) {
        return {
          success: false,
          message: `Product created, but initial stock failed to save: ${stockError.message}`,
          error: stockError.code || "STOCK_INIT_ERROR",
        };
      }
    }

    try {
      revalidatePath("/admin/super-admin");
      revalidatePath("/admin/branch");
      revalidatePath("/flavours");
    } catch {
      // Ignore outside request context
    }

    return {
      success: true,
      message: "Product created successfully.",
      data: { productId: data.id },
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to create product.",
      error: "SERVER_ERROR",
    };
  }
}

export async function importFactoryProductsAction(sheet: unknown): Promise<ActionResult<{ count: number }>> {
  try {
    const auth = await validateSuperAdminAction();
    if (!auth.isAuthorized) {
      return { success: false, message: "Super Admin privileges required to import products.", error: "FORBIDDEN" };
    }
    const { rows, errors } = parseFactoryImport(sheet);
    if (errors.length) return { success: false, message: errors[0], error: "VALIDATION_ERROR" };

    const supabase = await createServerSupabaseClient();
    const { data, error } = await supabase.rpc("rpc_import_factory_products", {
      p_rows: rows.map(([name, sku, category, packaging, price, units, stock, lowAlert]) => ({
        name, sku, category, packaging, price, units_per_crate: units, stock, low_alert: lowAlert,
      })),
    });
    if (error) {
      const message = error.code === "23505" || error.code === "22023"
        ? error.message
        : error.code === "PGRST202"
          ? "The inventory import database update has not been applied yet."
          : "The import failed. No new products were saved.";
      return { success: false, message, error: error.code };
    }
    if (data !== rows.length) {
      return { success: false, message: "Could not verify the import result. Reload inventory before retrying.", error: "UNEXPECTED_RESPONSE" };
    }

    for (const path of ["/admin/super-admin", "/admin/branch", "/flavours"]) {
      try { revalidatePath(path); } catch { /* Committed rows remain available on reload. */ }
    }
    return { success: true, message: `Imported ${data} product${data === 1 ? "" : "s"}.`, data: { count: data } };
  } catch {
    return { success: false, message: "Could not verify the import result. Reload inventory before retrying.", error: "SERVER_ERROR" };
  }
}

/**
 * Toggles a product active/inactive.
 */
export async function toggleProductActiveAction(
  productId: string,
  isActive: boolean
): Promise<ActionResult> {
  try {
    const auth = await validateSuperAdminAction();
    if (!auth.isAuthorized) {
      return { success: false, message: "Super Admin authority required.", error: "FORBIDDEN" };
    }

    const supabase = await createServerSupabaseClient();
    const { error } = await supabase
      .from("products")
      .update({ is_active: isActive, updated_at: new Date().toISOString() })
      .eq("id", productId);

    if (error) {
      return { success: false, message: error.message, error: error.code };
    }

    try {
      revalidatePath("/admin/super-admin");
      revalidatePath("/admin/branch");
      revalidatePath("/flavours");
    } catch {
      // Ignore outside request context
    }

    return { success: true, message: `Product ${isActive ? "activated" : "deactivated"}.` };
  } catch (err: any) {
    return { success: false, message: err.message, error: "SERVER_ERROR" };
  }
}

/**
 * Public read-only query returning currently active products for the public /flavours showcase.
 */
export async function getActivePublicProductsAction(): Promise<
  ActionResult<{ id: string; name: string; sku: string }[]>
> {
  try {
    const supabase = await createServerSupabaseClient();
    const { data, error } = await supabase
      .from("products")
      .select("id, name, sku")
      .eq("is_active", true)
      .order("display_order", { ascending: true });

    if (error || !data) {
      return {
        success: false,
        message: error?.message || "Failed to load active products.",
      };
    }

    return {
      success: true,
      message: "Active products loaded.",
      data: data.map((p) => ({ id: p.id, name: p.name, sku: p.sku })),
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "Failed to load active products.",
    };
  }
}

/**
 * Fetches authoritative products and central factory inventory (branch_id IS NULL) from Supabase.
 * Accessible to all authenticated admin and delivery staff roles (enforced by RLS).
 */
export async function getProductsWithInventoryAction(): Promise<ActionResult<AdminProduct[]>> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized || !auth.profile) {
      return {
        success: false,
        message: "Authentication required to view products and inventory.",
        error: "UNAUTHENTICATED",
      };
    }

    const supabase = await createServerSupabaseClient();
    const fetchProducts = async () => {
      const withMetadata = await supabase.from("products")
        .select("id, sku, name, description, unit, selling_price, display_order, is_active, category, low_stock_alert")
        .order("display_order", { ascending: true });
      if (withMetadata.error?.code !== "42703" && withMetadata.error?.code !== "PGRST204") return withMetadata;
      const legacy = await supabase.from("products")
        .select("id, sku, name, description, unit, selling_price, display_order, is_active")
        .order("display_order", { ascending: true });
      return { ...legacy, data: legacy.data?.map((product) => ({ ...product, category: null, low_stock_alert: null })) ?? null };
    };
    const [productsRes, inventoryRes] = await Promise.all([
      fetchProducts(),
      supabase
        .from("inventory")
        .select("product_id, quantity, reserved_quantity")
        .is("branch_id", null),
    ]);

    if (productsRes.error) {
      return {
        success: false,
        message: productsRes.error.message || "Failed to fetch products.",
        error: productsRes.error.code || "DB_ERROR",
      };
    }

    const invMap = new Map<string, { quantity: number; reserved: number }>();
    if (inventoryRes.data) {
      for (const row of inventoryRes.data) {
        invMap.set(row.product_id, {
          quantity: Number(row.quantity) || 0,
          reserved: Number(row.reserved_quantity) || 0,
        });
      }
    }

    const mapped: AdminProduct[] = (productsRes.data || []).map((p) => {
      const inv = invMap.get(p.id);
      return {
        id: p.id,
        name: p.name,
        sku: p.sku,
        category: p.category || p.description || "Fruit Ice Stick",
        packType: p.unit && p.unit !== "pack"
          ? p.unit.replace(/\s*\((?:1|standard) crate\)/gi, "").replace(/\bcrates\b/gi, "Boxes").replace(/\bcrate\b/gi, "Box")
          : "Box of 10 Sticks",
        unitsPerPack: 10,
        imageUrl: "/assets/sticks/stick_strawberry.png",
        color: "#D83162",
        isAvailable: p.is_active,
        isActive: p.is_active,
        currentStock: (inv?.quantity ?? 0) * 10,
        reservedStock: (inv?.reserved ?? 0) * 10,
        minStockAlert: p.low_stock_alert ?? 100,
        sellingPrice: p.selling_price == null ? null : Number(p.selling_price),
      };
    });

    return {
      success: true,
      message: "Products and factory inventory retrieved.",
      data: mapped,
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to load products and inventory.",
      error: "SERVER_ERROR",
    };
  }
}

export interface BranchProductAssignment {
  branchId: string;
  productId: string;
  isAssigned: boolean;
}

/**
 * Fetches per-branch product assignments from public.branch_products.
 * Branch Admins are isolated to their own branch; Super Admin can inspect any branch.
 */
export async function getBranchProductAssignmentsAction(
  branchId?: string
): Promise<ActionResult<BranchProductAssignment[]>> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized || !auth.profile) {
      return {
        success: false,
        message: "Authentication required to view branch product assignments.",
        error: "UNAUTHENTICATED",
      };
    }

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const normalizedRole = auth.profile.role?.toLowerCase().replace(/-/g, "_");
    const isSuperAdmin = normalizedRole === "super_admin";

    if (!isSuperAdmin && !auth.profile.branch_id) {
      return {
        success: false,
        message: "Branch profile is not linked to an authorized branch.",
        error: "FORBIDDEN",
      };
    }

    const targetBranchId = isSuperAdmin ? branchId : auth.profile.branch_id;
    if (targetBranchId && !UUID_REGEX.test(targetBranchId)) {
      return {
        success: false,
        message: "Invalid branch identifier format (UUID required).",
        error: "INVALID_UUID",
      };
    }

    const supabase = await createServerSupabaseClient();
    let query = supabase
      .from("branch_products")
      .select("branch_id, product_id, is_assigned");

    if (targetBranchId) {
      query = query.eq("branch_id", targetBranchId);
    }

    const { data, error } = await query;
    if (error) {
      return {
        success: false,
        message: error.message || "Failed to load branch product assignments.",
        error: error.code || "DB_ERROR",
      };
    }

    return {
      success: true,
      message: "Branch product assignments retrieved.",
      data: (data || []).map((row) => ({
        branchId: row.branch_id,
        productId: row.product_id,
        isAssigned: row.is_assigned,
      })),
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to load branch product assignments.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Assigns or unassigns a single product for a branch.
 * Strictly requires Super Admin authorization.
 * Does not mutate historical orders or global product active status.
 */
export async function setBranchProductAssignmentAction(
  branchId: string,
  productId: string,
  isAssigned: boolean
): Promise<ActionResult<BranchProductAssignment>> {
  try {
    const auth = await validateSuperAdminAction();
    if (!auth.isAuthorized || !auth.user) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Super Admin privileges required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!branchId || !UUID_REGEX.test(branchId) || !productId || !UUID_REGEX.test(productId)) {
      return {
        success: false,
        message: "Invalid branch or product identifier format (UUID required).",
        error: "INVALID_UUID",
      };
    }

    const supabase = await createServerSupabaseClient();
    const { data, error } = await supabase
      .from("branch_products")
      .upsert(
        {
          branch_id: branchId,
          product_id: productId,
          is_assigned: isAssigned,
          assigned_by: auth.user.id,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "branch_id,product_id" }
      )
      .select("branch_id, product_id, is_assigned")
      .single();

    if (error || !data) {
      return {
        success: false,
        message: error?.message || "Failed to update branch product assignment.",
        error: error?.code || "DB_ERROR",
      };
    }

    await supabase.from("audit_logs").insert({
      actor_id: auth.user.id,
      action: "BRANCH_PRODUCT_ASSIGNMENT_UPDATED",
      entity_type: "branch_product",
      entity_id: `${branchId}:${productId}`,
      details: { branchId, productId, isAssigned },
    });

    return {
      success: true,
      message: `Product ${isAssigned ? "assigned to" : "unassigned from"} branch.`,
      data: {
        branchId: data.branch_id,
        productId: data.product_id,
        isAssigned: data.is_assigned,
      },
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to update branch product assignment.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Bulk-updates product assignments for a single branch.
 * Strictly requires Super Admin authorization.
 */
export async function bulkSetBranchProductsAction(
  branchId: string,
  productIds: string[],
  isAssigned: boolean
): Promise<ActionResult<{ updatedCount: number }>> {
  try {
    const auth = await validateSuperAdminAction();
    if (!auth.isAuthorized || !auth.user) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Super Admin privileges required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!branchId || !UUID_REGEX.test(branchId)) {
      return {
        success: false,
        message: "Invalid branch identifier format (UUID required).",
        error: "INVALID_UUID",
      };
    }

    const validProductIds = Array.from(new Set(productIds)).filter((id) => UUID_REGEX.test(id));
    if (validProductIds.length === 0) {
      return {
        success: false,
        message: "At least one valid product UUID is required.",
        error: "VALIDATION_ERROR",
      };
    }

    const supabase = await createServerSupabaseClient();
    const now = new Date().toISOString();
    const rows = validProductIds.map((pid) => ({
      branch_id: branchId,
      product_id: pid,
      is_assigned: isAssigned,
      assigned_by: auth.user!.id,
      updated_at: now,
    }));

    const { data, error } = await supabase
      .from("branch_products")
      .upsert(rows, { onConflict: "branch_id,product_id" })
      .select("product_id");

    if (error) {
      return {
        success: false,
        message: error.message || "Failed to update branch product assignments.",
        error: error.code || "DB_ERROR",
      };
    }

    await supabase.from("audit_logs").insert({
      actor_id: auth.user.id,
      action: "BRANCH_PRODUCTS_BULK_UPDATED",
      entity_type: "branch",
      entity_id: branchId,
      details: { branchId, productCount: validProductIds.length, isAssigned },
    });

    return {
      success: true,
      message: `${data?.length || validProductIds.length} product assignment(s) updated.`,
      data: { updatedCount: data?.length || validProductIds.length },
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to bulk update branch product assignments.",
      error: "SERVER_ERROR",
    };
  }
}

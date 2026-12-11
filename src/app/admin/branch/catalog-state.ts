import type { AdminProduct } from "@/types/admin";

export type BranchCatalogStatus =
  | "ready"
  | "unassigned"
  | "no_active_products"
  | "load_error";

export interface DbProductRow {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  unit: string | null;
  selling_price: number | null;
  is_active: boolean;
}

export interface DbQueryErrorLike {
  code?: string;
  message: string;
}

export interface BranchCatalogResolution {
  status: BranchCatalogStatus;
  products: AdminProduct[];
}

/**
 * Resolves the branch-specific product catalog state from authoritative DB rows.
 * Always fails closed on missing branch context, missing assignment data, or any
 * database/query error (including 42P01), without exposing technical error text.
 */
export function resolveBranchCatalogState(params: {
  dbProducts: DbProductRow[] | null;
  productsError: DbQueryErrorLike | null;
  branchId?: string | null;
  assignedProductIds: string[] | null;
  assignmentsError: DbQueryErrorLike | null;
}): BranchCatalogResolution {
  const { dbProducts, productsError, branchId, assignedProductIds, assignmentsError } = params;

  if (productsError || assignmentsError || !branchId || !assignedProductIds) {
    return {
      status: "load_error",
      products: [],
    };
  }

  if (!dbProducts || dbProducts.length === 0) {
    return {
      status: "no_active_products",
      products: [],
    };
  }

  const assignedSet = new Set(assignedProductIds);
  const filteredDbProducts = dbProducts.filter((p) => assignedSet.has(p.id));
  if (filteredDbProducts.length === 0) {
    return {
      status: "unassigned",
      products: [],
    };
  }

  const products: AdminProduct[] = filteredDbProducts.map((p) => ({
    id: p.id,
    name: p.name,
    sku: p.sku,
    category: p.description || "Fruit Ice Stick",
    packType: "Box of 10 Sticks",
    unitsPerPack: 10,
    imageUrl: "/assets/sticks/stick_strawberry.png",
    color: "#D83162",
    isAvailable: true,
    isActive: p.is_active,
    currentStock: 0,
    reservedStock: 0,
    minStockAlert: 100,
  }));

  return {
    status: "ready",
    products,
  };
}

import type { AdminProduct } from "@/types/admin";

export type BranchCatalogStatus =
  | "ready"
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

export function resolveBranchCatalogState(params: {
  dbProducts: DbProductRow[] | null;
  productsError: DbQueryErrorLike | null;
}): BranchCatalogResolution {
  const { dbProducts, productsError } = params;

  if (productsError || !dbProducts) {
    return {
      status: "load_error",
      products: [],
    };
  }

  const activeProducts = dbProducts.filter((product) => product.is_active);
  if (activeProducts.length === 0) {
    return { status: "no_active_products", products: [] };
  }

  const products: AdminProduct[] = activeProducts.map((p) => ({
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

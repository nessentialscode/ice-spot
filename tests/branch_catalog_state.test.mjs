import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolveBranchCatalogState } from "../src/app/admin/branch/catalog-state.ts";

const ACTIVE_PRODUCTS = [
  {
    id: "311dcb4b-a25a-4ba3-90b3-981161b7e688",
    sku: "FLV-ALPH-01",
    name: "Alphonso Mango",
    description: "Fruit Ice Stick",
    unit: "pack",
    selling_price: 25,
    is_active: true,
  },
  {
    id: "3eb4fad7-5a68-4e22-b1fd-7df8be6e17d5",
    sku: "FLV-OREO-02",
    name: "Oreo Butter",
    description: "Cream Ice Stick",
    unit: "pack",
    selling_price: 30,
    is_active: true,
  },
];

test("The shared factory catalogue exposes all active SKUs without stock balances", () => {
  const inactive = { ...ACTIVE_PRODUCTS[0], id: "inactive", is_active: false };
  const result = resolveBranchCatalogState({
    dbProducts: [...ACTIVE_PRODUCTS, inactive],
    productsError: null,
  });

  assert.equal(result.status, "ready");
  assert.deepEqual(result.products.map((product) => product.id), ACTIVE_PRODUCTS.map((product) => product.id));
  for (const product of result.products) {
    assert.equal(product.currentStock, 0);
    assert.equal(product.reservedStock, 0);
  }
});

test("An empty or inactive-only factory catalogue has no orderable products", () => {
  for (const dbProducts of [[], [{ ...ACTIVE_PRODUCTS[0], is_active: false }]]) {
    assert.deepEqual(resolveBranchCatalogState({ dbProducts, productsError: null }), {
      status: "no_active_products",
      products: [],
    });
  }
});

test("A failed catalogue query returns no products or internal error details", () => {
  const result = resolveBranchCatalogState({
    dbProducts: null,
    productsError: { code: "PGRST301", message: "JWT expired" },
  });

  assert.deepEqual(result, { status: "load_error", products: [] });
});

test("The branch order page loads active products without a branch assignment lookup", () => {
  const page = fs.readFileSync(new URL("../src/app/admin/branch/page.tsx", import.meta.url), "utf8");
  const view = fs.readFileSync(new URL("../src/app/admin/branch/BranchAdminView.tsx", import.meta.url), "utf8");

  assert.match(page, /if \(resolution\.status === "authorized" && resolution\.branch\)/);
  assert.match(page, /Promise\.allSettled\(\[[\s\S]*?\.from\("products"\)[\s\S]*?\.from\("orders"\)/);
  assert.match(page, /\.from\("products"\)[\s\S]*?\.eq\("is_active", true\)/);
  assert.doesNotMatch(page, /branch_products/);
  assert.match(view, /No Active Flavours in Catalog/);
  assert.match(view, /Factory Catalogue Unavailable/);
  assert.doesNotMatch(view, /No Flavours Assigned to This Branch|catalogError/);
});

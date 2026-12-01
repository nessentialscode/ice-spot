import test from "node:test";
import assert from "node:assert/strict";
import { resolveBranchCatalogState } from "../src/app/admin/branch/catalog-state.ts";

const SAMPLE_PRODUCTS = [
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

const OLLUR_BRANCH_ID = "bcfbc0e6-7f12-4513-8d7d-8f20bd173ddb";


test("existing and newly added active flavours appear in every linked branch", () => {
  const newFlavour = { ...SAMPLE_PRODUCTS[0], id: "new-flavour", sku: "FLV-NEW" };
  const inactiveFlavour = { ...SAMPLE_PRODUCTS[0], id: "inactive", is_active: false };
  for (const branchId of [OLLUR_BRANCH_ID, "another-linked-branch"]) {
    const catalog = resolveBranchCatalogState({
      dbProducts: [...SAMPLE_PRODUCTS, newFlavour, inactiveFlavour],
      productsError: null,
      branchId,
    });
    assert.equal(catalog.status, "ready");
    assert.deepEqual(catalog.products.map((product) => product.sku), [
      "FLV-ALPH-01", "FLV-OREO-02", "FLV-NEW",
    ]);
    assert.deepEqual(catalog.products.map((product) => product.sellingPrice), [25, 30, 25]);
    assert.ok(catalog.products.every((product) => product.currentStock === 0));
  }
});

test("empty catalog, load error, and missing branch context stay distinct", () => {
  const params = { dbProducts: [], productsError: null, branchId: OLLUR_BRANCH_ID };
  assert.equal(resolveBranchCatalogState(params).status, "no_active_products");
  assert.equal(resolveBranchCatalogState({ ...params, dbProducts: null }).status, "load_error");
  const failure = resolveBranchCatalogState({ ...params, productsError: { message: "internal" } });
  assert.deepEqual(failure, { status: "load_error", products: [] });
  assert.deepEqual(resolveBranchCatalogState({ ...params, branchId: null }), failure);
});

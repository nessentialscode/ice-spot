import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resolveBranchCatalogState } from "../src/app/admin/branch/catalog-state.ts";

const ROOT = process.cwd();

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

test("Branch catalog state resolution", async (suite) => {
  suite.test("1. Assigned products: returns only assigned active products and never exposes factory stock", () => {
    const res = resolveBranchCatalogState({
      dbProducts: SAMPLE_PRODUCTS,
      productsError: null,
      branchId: OLLUR_BRANCH_ID,
      assignedProductIds: [SAMPLE_PRODUCTS[0].id],
      assignmentsError: null,
    });

    assert.equal(res.status, "ready");
    assert.equal(res.products.length, 1);
    assert.equal(res.products[0].sku, "FLV-ALPH-01");
    assert.equal(res.products[0].currentStock, 0);
    assert.equal(res.products[0].reservedStock, 0);
  });

  suite.test("2. Unassigned branch: active products exist but 0 assigned to branch returns 'unassigned'", () => {
    const res = resolveBranchCatalogState({
      dbProducts: SAMPLE_PRODUCTS,
      productsError: null,
      branchId: OLLUR_BRANCH_ID,
      assignedProductIds: [],
      assignmentsError: null,
    });

    assert.equal(res.status, "unassigned");
    assert.equal(res.products.length, 0);
  });

  suite.test("3. Empty global catalog: 0 active products returns 'no_active_products'", () => {
    const res = resolveBranchCatalogState({
      dbProducts: [],
      productsError: null,
      branchId: OLLUR_BRANCH_ID,
      assignedProductIds: [],
      assignmentsError: null,
    });

    assert.equal(res.status, "no_active_products");
    assert.equal(res.products.length, 0);
  });

  suite.test("4. Genuine products query error returns 'load_error' without raw DB error text", () => {
    const res = resolveBranchCatalogState({
      dbProducts: null,
      productsError: { code: "PGRST301", message: "JWT expired" },
      branchId: OLLUR_BRANCH_ID,
      assignedProductIds: null,
      assignmentsError: null,
    });

    assert.equal(res.status, "load_error");
    assert.equal(res.products.length, 0);
    assert.equal("errorMessage" in res, false);
  });

  suite.test("5. Missing branch_products (42P01) or permission error fails closed with 'load_error'", () => {
    const missingTableRes = resolveBranchCatalogState({
      dbProducts: SAMPLE_PRODUCTS,
      productsError: null,
      branchId: OLLUR_BRANCH_ID,
      assignedProductIds: null,
      assignmentsError: { code: "42P01", message: "relation public.branch_products does not exist" },
    });
    assert.equal(missingTableRes.status, "load_error");
    assert.equal(missingTableRes.products.length, 0);

    const permDeniedRes = resolveBranchCatalogState({
      dbProducts: SAMPLE_PRODUCTS,
      productsError: null,
      branchId: OLLUR_BRANCH_ID,
      assignedProductIds: null,
      assignmentsError: { code: "42501", message: "permission denied for table branch_products" },
    });
    assert.equal(permDeniedRes.status, "load_error");
    assert.equal(permDeniedRes.products.length, 0);
  });

  suite.test("6. Missing branchId or null assignedProductIds fails closed with 'load_error'", () => {
    const noBranchRes = resolveBranchCatalogState({
      dbProducts: SAMPLE_PRODUCTS,
      productsError: null,
      branchId: null,
      assignedProductIds: [SAMPLE_PRODUCTS[0].id],
      assignmentsError: null,
    });
    assert.equal(noBranchRes.status, "load_error");
    assert.equal(noBranchRes.products.length, 0);

    const nullAssignRes = resolveBranchCatalogState({
      dbProducts: SAMPLE_PRODUCTS,
      productsError: null,
      branchId: OLLUR_BRANCH_ID,
      assignedProductIds: null,
      assignmentsError: null,
    });
    assert.equal(nullAssignRes.status, "load_error");
    assert.equal(nullAssignRes.products.length, 0);
  });

  suite.test("7. BranchAdminView uses 'Branch Network → Products' and does not expose raw catalogError", () => {
    const viewSource = fs.readFileSync(
      path.join(ROOT, "src/app/admin/branch/BranchAdminView.tsx"),
      "utf8"
    );
    assert.ok(viewSource.includes("No Flavours Assigned to This Branch"));
    assert.ok(viewSource.includes("No Active Flavours in Catalog"));
    assert.ok(viewSource.includes("No Authoritative Database Products Available"));
    assert.ok(viewSource.includes("Branch Network → Products"));
    assert.equal(viewSource.includes("catalogError"), false);
  });
});

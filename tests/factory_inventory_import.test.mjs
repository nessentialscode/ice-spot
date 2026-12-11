import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import { readSheet } from "read-excel-file/node";
import { zipSync, strToU8 } from "fflate";

const source = readFileSync(new URL("../src/lib/factoryInventoryImport.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { IMPORT_HEADERS, parseFactoryImport } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
const base = readFileSync(new URL("../supabase/migrations/20261023000000_icespot_initial_schema.sql", import.meta.url), "utf8");
const migration = readFileSync(new URL("../supabase/migrations/20261204085453_factory_inventory_import.sql", import.meta.url), "utf8");
const row = ["Mango", "TEST-MANGO", "Seasonal Special", "Box of 10 Sticks", 123.45, 10, 115, 0];

function workbook(values) {
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const sheetRows = values.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => {
    const cell = String.fromCharCode(65 + j) + (i + 1);
    return typeof v === "number" ? `<c r="${cell}"><v>${v}</v></c>` : `<c r="${cell}" t="inlineStr"><is><t>${v}</t></is></c>`;
  }).join("")}</row>`).join("");
  const files = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Products" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${ns}"><sheetData>${sheetRows}</sheetData></worksheet>`,
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path, xml]) => [path, strToU8(xml)]))));
}

test("reads an actual .xlsx and follows sheet order even when columns move", async () => {
  const rows = [IMPORT_HEADERS, row, ["Vanilla", "TEST-VANILLA", ...row.slice(2)]];
  const sheet = await readSheet(workbook(rows.map(r => [...r].reverse())));
  assert.deepEqual(parseFactoryImport(sheet), { rows: rows.slice(1), errors: [] });
});

test("validates headers, SKU conflicts, currency precision, 10-unit crates, and stock", () => {
  assert.match(parseFactoryImport([["Flavour Name"]]).errors.join(" "), /Missing column: SKU/);
  assert.match(parseFactoryImport([[...IMPORT_HEADERS, "SKU"], row]).errors.join(" "), /Duplicate column: SKU/);
  assert.match(parseFactoryImport([IMPORT_HEADERS, row], ["test-mango"]).errors[0], /already appears/);
  assert.match(parseFactoryImport([IMPORT_HEADERS, row, row]).errors[0], /Row 3.*already appears/);
  const bad = parseFactoryImport([IMPORT_HEADERS, [...row.slice(0, 4), 1.234, 24, -1, ""]]);
  assert.match(bad.errors[0], /positive.*10 units.*Initial Stock.*Low Stock/);
  assert.match(parseFactoryImport([IMPORT_HEADERS]).errors[0], /no product rows/);
  assert.match(parseFactoryImport([IMPORT_HEADERS, ...Array.from({ length: 201 }, (_, i) => [row[0], "SKU" + i, ...row.slice(2)])]).errors[0], /at most 200/);
});

const admin = "04d9dfb2-98d3-408e-937c-1ab53629f3c3";
const branchAdmin = "4d44e752-35e6-49e6-ac9a-117ded4aa7be";
const table = (name) => {
  const start = base.indexOf("CREATE TABLE IF NOT EXISTS public." + name + " (");
  assert.ok(start >= 0);
  return base.slice(start, base.indexOf("\n);", start) + 3);
};
const adjustStart = base.indexOf("CREATE OR REPLACE FUNCTION public.rpc_adjust_inventory(");
const adjust = base.slice(adjustStart, base.indexOf("$$;", adjustStart) + 3);
const payload = ([name, sku, category, packaging, price, units_per_crate, stock, low_alert]) =>
  ({ name, sku, category, packaging, price, units_per_crate, stock, low_alert });

test("database import enforces role, adds stock and metadata in order, and rolls back the whole batch", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE authenticated; CREATE ROLE anon;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
      INSERT INTO auth.users VALUES ('${admin}'), ('${branchAdmin}');
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true),'')::uuid;
      $$;
      CREATE FUNCTION public.is_super_admin() RETURNS boolean LANGUAGE sql STABLE AS $$
        SELECT auth.uid() = '${admin}'::uuid;
      $$;
      CREATE TABLE public.branches(id uuid PRIMARY KEY);
      CREATE TYPE public.inventory_movement_type AS ENUM ('adjustment_in','adjustment_out');
      ${table("products")}
      ${table("inventory")}
      ${table("inventory_movements")}
      ${table("audit_logs")}
      ${adjust}
    `);
    await db.exec(migration);
    const run = (items) => db.query("SELECT public.rpc_import_factory_products($1::jsonb) AS count", [JSON.stringify(items.map(payload))]);
    const user = (id) => db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [id]);
    await user(branchAdmin);
    await db.exec("SET ROLE authenticated");
    await assert.rejects(run([row]), /Super Admin privileges required/);
    await user(admin);
    const second = ["Vanilla", "TEST-VANILLA", ...row.slice(2, 6), 0, 30];
    assert.equal((await run([row, second])).rows[0].count, 2);
    await assert.rejects(run([["Cherry", "TEST-CHERRY", ...row.slice(2)], ["Again", "test-mango", ...row.slice(2)]]), /Nothing was imported/);
    await assert.rejects(run([["Mint", "TEST-MINT", ...row.slice(2, 5), 24, 20, 10]]), /Invalid product details/);
    await db.exec("RESET ROLE");
    const products = (await db.query(`
      SELECT p.sku,p.category,p.unit,p.selling_price::float8 AS price,p.low_stock_alert AS alert,i.quantity::float8 AS crates
      FROM products p JOIN inventory i ON i.product_id=p.id AND i.branch_id IS NULL ORDER BY p.display_order
    `)).rows;
    assert.deepEqual(products, [
      { sku: "TEST-MANGO", category: row[2], unit: row[3], price: 123.45, alert: 0, crates: 11.5 },
      { sku: "TEST-VANILLA", category: row[2], unit: row[3], price: 123.45, alert: 30, crates: 0 },
    ]);
    assert.deepEqual((await db.query("SELECT action FROM audit_logs ORDER BY action")).rows.map(x => x.action), ["FACTORY_PRODUCTS_IMPORTED", "INVENTORY_ADJUSTED"]);
    assert.equal((await db.query("SELECT count(*)::int AS count FROM inventory_movements")).rows[0].count, 1);
  } finally {
    await db.close();
  }
});

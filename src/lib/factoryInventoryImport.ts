export const MAX_IMPORT_ROWS = 200;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

const headers = [
  ["Flavour Name", "Flavor Name"],
  ["SKU Identifier Code", "SKU", "SKU Code"],
  ["Category"],
  ["Packaging Box Type", "Packaging Type", "Box Type", "Packaging Crate Type", "Crate Type"],
  ["Wholesale Price per Box", "Whole Sale Price per Box", "Wholesale Price per Crate", "Whole Sale Price per Crate"],
  ["Units per Box", "Unit per Box", "Units per Crate", "Unit per Crate"],
  ["Initial Stock (Units)", "Initial Stock", "Initial Stock in Units"],
  ["Low Stock Alert At", "Low Stock Alert At (Units)", "Low Stock Alert", "Low Stock Threshold"],
] as const;

export const IMPORT_HEADERS = headers.map(([header]) => header);

export type FactoryImportRow = [
  name: string, sku: string, category: string, packaging: string,
  price: number, unitsPerCrate: number, stock: number, lowAlert: number,
];

const normalizeHeader = (value: unknown) =>
  typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
const isBlank = (value: unknown) => value == null || (typeof value === "string" && !value.trim());

function numeric(value: unknown) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return NaN;
}

export function parseFactoryImport(sheet: unknown, existingSkus: readonly string[] = []) {
  const rows: FactoryImportRow[] = [];
  const errors: string[] = [];
  if (!Array.isArray(sheet) || !Array.isArray(sheet[0])) {
    return { rows, errors: ["The first worksheet must have the column names in row 1."] };
  }
  // Cap sparse/empty trailing ranges as well as the number of actual records.
  if (sheet.length > 5001 || sheet[0].length > 100) {
    return { rows, errors: ["The worksheet is too large. Use a sheet with only the inventory columns and rows."] };
  }
  const found = (sheet[0] as unknown[]).map(normalizeHeader);
  const indices = headers.map((aliases) => {
    const accepted = new Set(aliases.map(normalizeHeader));
    const matches = found.flatMap((header, i) => accepted.has(header) ? [i] : []);
    if (matches.length !== 1) errors.push(matches.length ? `Duplicate column: ${aliases[0]}.` : `Missing column: ${aliases[0]}.`);
    return matches[0];
  });
  if (errors.length) return { rows, errors };

  const seen = new Set(existingSkus.map((sku) => sku.trim().toLowerCase()));
  let count = 0;
  for (let i = 1; i < sheet.length; i++) {
    const cells: unknown = sheet[i];
    if (cells == null) continue;
    if (!Array.isArray(cells) || cells.length > 100) {
      errors.push(`Row ${i + 1}: invalid worksheet row.`);
      continue;
    }
    if ((cells as unknown[]).every(isBlank)) continue;
    if (++count > MAX_IMPORT_ROWS) return { rows: [], errors: [`Import at most ${MAX_IMPORT_ROWS} products at a time.`] };

    const values = indices.map((index) => cells[index]);
    const [name, sku, category, packaging] = values.slice(0, 4).map((value) => typeof value === "string" ? value.trim() : "");
    const [price, units, stock, alert] = values.slice(4).map(numeric);
    const rowErrors: string[] = [];
    [name, sku, category, packaging].forEach((value, j) => {
      if (!value || value.length > (j === 1 ? 80 : 160)) rowErrors.push(`${IMPORT_HEADERS[j]} must be nonempty text (max ${j === 1 ? 80 : 160} characters)`);
    });
    const key = sku.toLowerCase();
    if (sku && seen.has(key)) rowErrors.push(`SKU "${sku}" already appears in inventory or this file`);
    if (sku) seen.add(key);
    if (!Number.isFinite(price) || price < 0.01 || price > 99999999.99 || Math.abs(price - Math.round(price * 100) / 100) > 1e-9)
      rowErrors.push("Wholesale Price per Box must be positive with at most two decimals");
    if (units !== 10 || /\bbox of (?:12|24) sticks\b/i.test(packaging))
      rowErrors.push("Use the standard box of 10 units");
    const validStock = (value: number) => Number.isInteger(value) && value >= 0 && value <= 2147483647;
    if (!validStock(stock)) rowErrors.push("Initial Stock must be a nonnegative whole number of sticks");
    if (!validStock(alert)) rowErrors.push("Low Stock Alert At must be a nonnegative whole number of sticks");
    if (rowErrors.length) errors.push(`Row ${i + 1}: ${rowErrors.join("; ")}.`);
    else rows.push([name, sku, category, packaging, price, units, stock, alert]);
  }
  if (!count && !errors.length) errors.push("The worksheet has no product rows.");
  return { rows, errors };
}

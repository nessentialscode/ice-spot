export type Ledger = { name: string; group: string; opening: number; closing: number };
export type Posting = { name: string; amount: number };
export type Voucher = { id: string; date: string; number: string; type: string; narration: string; entries: Posting[] };
export type Accounts = { company: string; period: string; through_date: string; ledgers: Ledger[]; vouchers: Voucher[] };
export type Snapshot = Accounts & { synced_at: string };

function date(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}
function label(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512;
}
function money(value: unknown) {
  return Number.isSafeInteger(value) && Math.abs(Number(value)) <= 1e14;
}
// Signed integer paise. Tally represents debits as negative amounts.
export function validAccounts(data: Accounts, company: string): boolean {
  if (!data || data.company !== company || !date(data.period) || !data.period.endsWith("-01")
    || !date(data.through_date) || data.through_date.slice(0,7) !== data.period.slice(0,7)
    || !Array.isArray(data.ledgers) || !data.ledgers.length || !Array.isArray(data.vouchers)) return false;
  const names = new Set<string>();
  for (const l of data.ledgers) {
    if (!l || !label(l.name) || names.has(l.name) || !label(l.group) || !money(l.opening) || !money(l.closing)) return false;
    names.add(l.name);
  }
  const ids = new Set<string>();
  for (const v of data.vouchers) {
    if (!v || !label(v.id) || ids.has(v.id) || !date(v.date) || v.date < data.period || v.date > data.through_date
      || !label(v.type) || typeof v.number !== "string" || typeof v.narration !== "string"
      || !Array.isArray(v.entries) || v.entries.length < 2) return false;
    ids.add(v.id);
    let total = 0;
    for (const e of v.entries) {
      if (!e || !names.has(e.name) || !money(e.amount)) return false;
      total += e.amount;
      if (!Number.isSafeInteger(total)) return false;
    }
    if (total !== 0) return false;
  }
  return true;
}

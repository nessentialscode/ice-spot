import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";
import { validateSuperAdminAction } from "@/lib/supabase/server-auth";
import { validAccounts } from "@/lib/tally";
import { createServerSupabaseClient } from "@/lib/supabase/server";

function database() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
const reply = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "private, no-store" },
});
const unavailable = () => reply({ error: "Check the Tally server settings and database migration." }, 503);

export async function GET(request: Request) {
  if (!(await validateSuperAdminAction()).isAuthorized) return reply({ error: "Super Admin access required." }, 403);
  const db = await createServerSupabaseClient();
  const company = process.env.TALLY_COMPANY;
  if (!db || !company || (process.env.TALLY_SYNC_TOKEN?.length ?? 0) < 32) return unavailable();
  const { data: months, error } = await db.from("tally_accounts").select("period")
    .eq("company", company).order("period", { ascending: false });
  if (error) return unavailable();
  const periods = months.map(m => m.period);
  const period = new URL(request.url).searchParams.get("period") || periods[0];
  if (!periods.includes(period)) return reply({ periods, company, snapshot: null });
  const result = await db.from("tally_accounts").select("*").eq("company", company).eq("period", period).single();
  return result.error ? unavailable() : reply({ periods, company, snapshot: result.data });
}

export async function POST(request: Request) {
  const token = process.env.TALLY_SYNC_TOKEN;
  const company = process.env.TALLY_COMPANY;
  if (!token || token.length < 32 || !company) return unavailable();
  const actual = Buffer.from(request.headers.get("authorization") || "");
  const expected = Buffer.from("Bearer " + token);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return reply({ error: "Unauthorized" }, 401);
  const db = database();
  if (!db) return unavailable();
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 4000000) return reply({ error: "Month exceeds 4 MB." }, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return reply({ error: "Invalid JSON" }, 400); }
  if (!validAccounts(data, company)) return reply({ error: "Check company, dates, ledgers and voucher postings." }, 422);
  const { ledgers, vouchers } = data;
  const { error } = await db.rpc("sync_tally_month", { company_name: company, connector_token: token, snapshot: data });
  return error ? unavailable() : reply({ ledgers: ledgers.length, vouchers: vouchers.length });
}

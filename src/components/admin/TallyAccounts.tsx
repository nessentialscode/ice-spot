"use client";

import { useEffect, useState } from "react";
import type { Snapshot } from "@/lib/tally";
import { BookOpen, RefreshCw } from "lucide-react";

const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const balance = (p: number) => rupees.format(Math.abs(p) / 100) + (p < 0 ? " Dr" : p > 0 ? " Cr" : "");
const day = (value: string) => new Date(value).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" });
const control = "rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm";
type Result = { periods: string[]; company: string; snapshot: Snapshot | null };

export function TallyAccounts() {
  const [period, setPeriod] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setResult(undefined);
    async function load() {
      try {
        const response = await fetch("/api/tally?period=" + encodeURIComponent(period), { signal: controller.signal, cache: "no-store" });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error);
        if (!controller.signal.aborted) setResult(body);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error && !(err instanceof SyntaxError) ? err.message : "Could not load accounts.");
      }
    }
    void load();
    return () => controller.abort();
  }, [period, refresh]);
  const s = result?.snapshot;
  return <section className="space-y-5 rounded-3xl border border-rose-100 bg-white p-5 text-slate-800 md:p-8">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="flex items-center gap-2 text-xl font-bold"><BookOpen className="text-rose-600"/> Tally Accounts</h2>
        <p className="text-sm text-slate-600">{result?.company} · Read only · INR</p></div>
      <div className="flex flex-wrap gap-2">
        {s && <select aria-label="Accounting month" className={control} value={s.period} onChange={e => setPeriod(e.target.value)}>
          {result.periods.map(p => <option key={p} value={p}>{new Date(p).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "Asia/Kolkata" })}</option>)}
        </select>}
        <button className={control} onClick={() => setRefresh(n => n + 1)}><RefreshCw size={15} className="mr-2 inline"/> Refresh</button>
      </div>
    </header>
    {error ? <p role="alert" className="rounded-xl bg-rose-50 p-4 text-rose-800">{error}</p>
      : !result ? <p role="status">Loading accounts…</p>
      : s ? <Books snapshot={s}/> : <p>Waiting for the first sync. Open this company in TallyPrime and run the Ice Spot connector on its Windows PC.</p>}
  </section>;
}

function Books({ snapshot: s }: { snapshot: Snapshot }) {
  const [ledger, setLedger] = useState("");
  const [journal, setJournal] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  function show(vouchers: boolean, name = "") {
    setJournal(vouchers);
    setLedger(name);
    setQuery("");
    setLimit(50);
  }
  const match = (value: string) => value.toLowerCase().includes(query.trim().toLowerCase());
  const ledgers = s.ledgers.filter(l => match(l.name + " " + l.group));
  const vouchers = s.vouchers.filter(v => (!ledger || v.entries.some(e => e.name === ledger))
    && match([v.date, v.type, v.number, v.narration, ...v.entries.map(e => e.name)].join(" ")))
    .sort((a,b) => b.date.localeCompare(a.date));
  const count = journal ? vouchers.length : ledgers.length;
  return <>
    <div className="flex flex-wrap justify-between gap-2 rounded-xl bg-cyan-50 p-4 text-sm">
      <strong>{day(s.period)} – {day(s.through_date)}</strong>
      <span>Last synced {new Date(s.synced_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST</span>
    </div>
    <div className="flex flex-wrap gap-2">
      {["Ledgers (" + s.ledgers.length + ")", "Vouchers (" + s.vouchers.length + ")"].map((title,i) =>
        <button key={title} aria-pressed={journal === Boolean(i)} className="rounded-full bg-slate-100 px-4 py-2 font-semibold aria-pressed:bg-purple-950 aria-pressed:text-white" onClick={() => show(Boolean(i))}>{title}</button>)}
      <input type="search" aria-label="Search accounts" className={control + " min-w-0 flex-1"} placeholder={journal ? "Search number, type, ledger or narration" : "Search ledger or group"} value={query} onChange={e => { setQuery(e.target.value); setLimit(50); }}/>
    </div>
    {ledger && <button className="text-rose-700" onClick={() => show(true)}>Transactions for {ledger} ×</button>}
    {!count ? <p>No matching records for this month.</p> : journal ? <div className="divide-y">
      {vouchers.slice(0,limit).map(v => <details key={v.id} className="py-4">
        <summary className="cursor-pointer">{day(v.date)} · <strong>{v.type} {v.number}</strong> · {rupees.format(v.entries.reduce((sum,e) => sum + Math.max(0,e.amount),0)/100)}</summary>
        <div className="mt-3 rounded-xl bg-slate-50 p-4">{v.entries.map((e,i) => <div className="flex justify-between gap-4 py-1" key={i}>
          <button className="text-left text-rose-700" onClick={() => show(true,e.name)}>{e.name}</button><span className="whitespace-nowrap tabular-nums">{balance(e.amount)}</span>
        </div>)}{v.narration && <p className="mt-2 text-sm text-slate-600">{v.narration}</p>}</div>
      </details>)}
    </div> : <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm">
      <thead className="bg-rose-50"><tr>{["Ledger", "Group", "Opening", "Closing"].map(t => <th className="p-3" key={t}>{t}</th>)}</tr></thead>
      <tbody>{ledgers.slice(0,limit).map(l => <tr key={l.name} className="border-b">
        <td className="p-3"><button className="font-semibold text-rose-700 hover:underline" onClick={() => show(true,l.name)}>{l.name}</button></td>
        <td className="p-3">{l.group}</td><td className="p-3 tabular-nums">{balance(l.opening)}</td><td className="p-3 tabular-nums">{balance(l.closing)}</td>
      </tr>)}</tbody>
    </table></div>}
    {count > limit && <button className={control} onClick={() => setLimit(n => n + 50)}>Show more ({count - limit} remaining)</button>}
  </>;
}

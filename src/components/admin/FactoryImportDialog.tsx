"use client";

import { useEffect, useRef, useState } from "react";
import { FileUp, Loader2, X } from "lucide-react";
import { importFactoryProductsAction } from "@/lib/actions/inventory";
import { IMPORT_HEADERS, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, parseFactoryImport, type FactoryImportRow } from "@/lib/factoryInventoryImport";

interface Props {
  existingSkus: string[];
  onClose: () => void;
  onImported: () => Promise<boolean>;
}

export function FactoryImportDialog({ existingSkus, onClose, onImported }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<FactoryImportRow[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [fileName, setFileName] = useState("");
  const [count, setCount] = useState(0);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [phase, setPhase] = useState<"idle" | "reading" | "importing">("idle");
  const busy = phase !== "idle";

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const selectFile = async (file?: File) => {
    setRows([]);
    setErrors([]);
    setCount(0);
    setNeedsRefresh(false);
    setFileName(file?.name ?? "");
    if (!file) return;
    if (!/\.xlsx$/i.test(file.name) || file.size === 0 || file.size > MAX_IMPORT_BYTES) {
      setErrors(["Choose a nonempty .xlsx workbook up to 2 MB."]);
      return;
    }
    setPhase("reading");
    try {
      const { readSheet } = await import("read-excel-file/browser");
      const result = parseFactoryImport(await readSheet(file), existingSkus);
      setRows(result.rows);
      setErrors(result.errors);
    } catch {
      setErrors(["Could not read this workbook. Save it as an unprotected .xlsx file and try again."]);
    } finally {
      setPhase("idle");
    }
  };

  const submit = async () => {
    if (busy || errors.length || !rows.length) return;
    setPhase("importing");
    try {
      const result = await importFactoryProductsAction([IMPORT_HEADERS, ...rows]);
      if (!result.success || !result.data) {
        setErrors([result.message]);
        return;
      }
      setCount(result.data.count);
      setRows([]);
      setNeedsRefresh(!(await onImported()));
    } catch {
      setErrors(["Could not verify the import result. Reload inventory before retrying."]);
    } finally {
      setPhase("idle");
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="factory-import-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      className="m-auto w-[calc(100%-2rem)] max-w-4xl max-h-[90vh] rounded-2xl border p-0 text-slate-900 shadow-2xl backdrop:bg-slate-900/60"
    >
      <div className="flex items-start justify-between gap-3 border-b p-5">
        <div>
          <h2 id="factory-import-title" className="text-lg font-bold">Import File</h2>
          <p className="mt-1 text-sm text-slate-600">Upload an Excel sheet to add products to Factory Inventory.</p>
        </div>
        <button type="button" disabled={busy} onClick={onClose} aria-label="Close import" className="rounded-lg p-2 hover:bg-slate-100 disabled:opacity-50">
          <X className="h-5 w-5" />
        </button>
      </div>
      <div className="space-y-4 p-5">
        <label className="block text-sm font-semibold" htmlFor="factory-inventory-file">Excel file (.xlsx)</label>
        <input
          id="factory-inventory-file"
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            void selectFile(file);
          }}
          className="w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-rose-50 file:px-3 file:py-2 file:font-bold file:text-rose-800"
        />
        <p className="text-xs leading-relaxed text-slate-600">
          Put these headers in the first row of the first worksheet: {IMPORT_HEADERS.join(", ")}.
          Use one row per product, up to {MAX_IMPORT_ROWS} products. One box equals 10 sticks; enter stock and alerts in sticks.
        </p>
        {fileName && <p className="break-all text-sm font-medium">{fileName}</p>}
        {phase === "reading" && <p role="status" className="text-sm">Reading workbook...</p>}
        {errors.length > 0 && (
          <div role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-900">
            <p className="font-bold">Import blocked</p>
            <ul className="list-disc space-y-1 pl-5">{errors.slice(0, 12).map((error, i) => <li key={i}>{error}</li>)}</ul>
            {errors.length > 12 && <p>{errors.length - 12} more errors. Fix the sheet and choose it again.</p>}
          </div>
        )}
        {count > 0 && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">
          Imported {count} product{count === 1 ? "" : "s"} into Factory Inventory.
          {needsRefresh && " Refresh the portal to see the imported products."}
        </p>}
        {rows.length > 0 && !errors.length && (
          <div>
            <p className="mb-2 text-sm font-semibold">{rows.length} new product{rows.length === 1 ? "" : "s"} ready to import</p>
            <div className="max-h-64 overflow-auto rounded-xl border">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-100 text-slate-800">
                  <tr>{IMPORT_HEADERS.map((header) => <th key={header} scope="col" className="px-3 py-2">{header}</th>)}</tr>
                </thead>
                <tbody>
                  {rows.map((row) => <tr className="border-t" key={row[1]}>
                    {row.map((cell, i) => <td className="px-3 py-2" key={i}>{i === 4 ? `₹${Number(cell).toFixed(2)}` : cell}</td>)}
                  </tr>)}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-slate-600">Products are added as active. Each SKU must be new.</p>
          </div>
        )}
      </div>
      <div className="flex justify-end gap-2 border-t p-5">
        <button type="button" disabled={busy} onClick={onClose} className="rounded-xl border px-4 py-2 text-sm font-semibold disabled:opacity-50">
          {count ? "Done" : "Cancel"}
        </button>
        <button type="button" disabled={busy || errors.length > 0 || rows.length === 0} onClick={() => void submit()} className="flex items-center gap-2 rounded-xl bg-[#B51B47] px-4 py-2 text-sm font-bold text-white disabled:opacity-50">
          {phase === "importing" ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileUp className="h-4 w-4" />}
          {phase === "importing" ? "Importing..." : "Import Products"}
        </button>
      </div>
    </dialog>
  );
}

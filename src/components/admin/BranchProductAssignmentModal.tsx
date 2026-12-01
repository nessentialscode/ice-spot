"use client";

import React, { useState, useEffect, useMemo } from "react";
import { X, CheckCircle2, Loader2, PackageCheck, Search, AlertCircle } from "lucide-react";
import { AdminProduct } from "@/types/admin";
import {
  getBranchProductAssignmentsAction,
  setBranchProductAssignmentAction,
  bulkSetBranchProductsAction,
} from "@/lib/actions/inventory";

interface BranchProductAssignmentModalProps {
  isOpen: boolean;
  onClose: () => void;
  branchId: string | null;
  branchName: string;
  products: AdminProduct[];
  onToast?: (message: string, type?: "success" | "error" | "info") => void;
}

export function BranchProductAssignmentModal({
  isOpen,
  onClose,
  branchId,
  branchName,
  products,
  onToast,
}: BranchProductAssignmentModalProps) {
  const [assignedIds, setAssignedIds] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(false);
  const [savingProductId, setSavingProductId] = useState<string | null>(null);
  const [isBulkSaving, setIsBulkSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const hasValidBranchUuid = Boolean(branchId && UUID_REGEX.test(branchId));

  useEffect(() => {
    if (!isOpen || !branchId || !UUID_REGEX.test(branchId)) {
      setErrorMessage(null);
      return;
    }

    let mounted = true;
    setIsLoading(true);
    setErrorMessage(null);

    getBranchProductAssignmentsAction(branchId)
      .then((res) => {
        if (!mounted) return;
        if (!res.success) {
          setErrorMessage(res.message || "Failed to load branch product assignments.");
          return;
        }
        const nextSet = new Set<string>();
        (res.data || []).forEach((row) => {
          if (row.isAssigned) nextSet.add(row.productId);
        });
        setAssignedIds(nextSet);
      })
      .catch((err) => {
        if (mounted) {
          setErrorMessage(err?.message || "Failed to load branch product assignments.");
        }
      })
      .finally(() => {
        if (mounted) setIsLoading(false);
      });

    return () => {
      mounted = false;
    };
  }, [isOpen, branchId]);

  const filteredProducts = useMemo(() => {
    if (!searchQuery.trim()) return products;
    const q = searchQuery.toLowerCase();
    return products.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
    );
  }, [products, searchQuery]);

  if (!isOpen) return null;

  const handleToggleProduct = async (product: AdminProduct) => {
    if (!branchId || !hasValidBranchUuid || savingProductId || isBulkSaving) return;
    if (!UUID_REGEX.test(product.id)) {
      setErrorMessage("Products must be synced from Supabase (UUID required) before assigning.");
      return;
    }

    const nextAssigned = !assignedIds.has(product.id);
    setSavingProductId(product.id);
    setErrorMessage(null);

    const prev = new Set(assignedIds);
    const optimistic = new Set(assignedIds);
    if (nextAssigned) optimistic.add(product.id);
    else optimistic.delete(product.id);
    setAssignedIds(optimistic);

    try {
      const res = await setBranchProductAssignmentAction(branchId, product.id, nextAssigned);
      if (!res.success) {
        setAssignedIds(prev);
        setErrorMessage(res.message || "Failed to update assignment.");
        onToast?.(res.message || "Failed to update assignment.", "error");
      } else {
        onToast?.(
          `${product.name} ${nextAssigned ? "assigned to" : "unassigned from"} ${branchName}.`,
          "success"
        );
      }
    } catch (err: any) {
      setAssignedIds(prev);
      setErrorMessage(err?.message || "Failed to update assignment.");
    } finally {
      setSavingProductId(null);
    }
  };

  const handleBulkAssign = async (isAssigned: boolean) => {
    if (!branchId || !hasValidBranchUuid || isBulkSaving || savingProductId) return;
    const validIds = products
      .filter((p) => UUID_REGEX.test(p.id) && (isAssigned ? p.isActive : true))
      .map((p) => p.id);

    if (validIds.length === 0) return;

    setIsBulkSaving(true);
    setErrorMessage(null);
    const prev = new Set(assignedIds);
    setAssignedIds(isAssigned ? new Set(validIds) : new Set());

    try {
      const res = await bulkSetBranchProductsAction(branchId, validIds, isAssigned);
      if (!res.success) {
        setAssignedIds(prev);
        setErrorMessage(res.message || "Failed to update branch products.");
        onToast?.(res.message || "Failed to update branch products.", "error");
      } else {
        onToast?.(
          `${isAssigned ? "Assigned all active" : "Unassigned all"} products for ${branchName}.`,
          "success"
        );
      }
    } catch (err: any) {
      setAssignedIds(prev);
      setErrorMessage(err?.message || "Failed to update branch products.");
    } finally {
      setIsBulkSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in">
      <div className="bg-white rounded-[26px] max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl border border-rose-100 overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-100 bg-slate-50/70 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-rose-50 border border-rose-200 text-[#D83162] flex items-center justify-center">
              <PackageCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900">
                Assign Orderable Products — {branchName}
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                Control which globally active flavours this branch can include in orders &amp; resubmissions
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close branch product assignment modal"
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Toolbar */}
        <div className="px-6 py-3 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter flavours by name or SKU..."
              className="w-full pl-9 pr-3 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#D83162]/30"
            />
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!hasValidBranchUuid || isLoading || isBulkSaving}
              onClick={() => handleBulkAssign(true)}
              className="px-3 py-1.5 text-xs font-bold rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 transition-colors cursor-pointer disabled:opacity-50"
            >
              Assign All Active
            </button>
            <button
              type="button"
              disabled={!hasValidBranchUuid || isLoading || isBulkSaving}
              onClick={() => handleBulkAssign(false)}
              className="px-3 py-1.5 text-xs font-bold rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-200 transition-colors cursor-pointer disabled:opacity-50"
            >
              Unassign All
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto flex-1 space-y-3">
          {!hasValidBranchUuid && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
              <span>
                Branch UUID could not be resolved from Supabase. Ensure you are signed in as Super Admin and the branch exists in the database.
              </span>
            </div>
          )}

          {errorMessage && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
          )}

          {isLoading ? (
            <div className="py-12 flex flex-col items-center justify-center text-slate-400 text-xs gap-2">
              <Loader2 className="w-6 h-6 animate-spin text-[#D83162]" />
              <span>Loading branch product assignments...</span>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {filteredProducts.map((prod) => {
                const isAssigned = assignedIds.has(prod.id);
                const isSaving = savingProductId === prod.id;

                return (
                  <div
                    key={prod.id}
                    className={`border rounded-2xl p-3.5 flex items-center justify-between gap-3 transition-all ${
                      isAssigned
                        ? "bg-white border-emerald-200 shadow-2xs"
                        : "bg-slate-50/70 border-slate-200/80 opacity-85"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold text-slate-900 truncate">
                          {prod.name}
                        </span>
                        {!prod.isActive && (
                          <span className="text-[10px] font-black uppercase px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">
                            Globally Inactive
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] text-slate-500 font-medium block mt-0.5">
                        {prod.sku}
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={!hasValidBranchUuid || isSaving || isBulkSaving}
                      onClick={() => handleToggleProduct(prod)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 flex-shrink-0 ${
                        isAssigned
                          ? "bg-emerald-600 hover:bg-emerald-700 text-white"
                          : "bg-white hover:bg-slate-100 text-slate-700 border border-slate-300"
                      }`}
                    >
                      {isSaving ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : isAssigned ? (
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      ) : null}
                      <span>{isAssigned ? "Assigned" : "Assign"}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 border-t border-slate-100 bg-slate-50/60 flex items-center justify-between text-xs text-slate-500">
          <span>
            <strong>{assignedIds.size}</strong> of <strong>{products.length}</strong> products assigned
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

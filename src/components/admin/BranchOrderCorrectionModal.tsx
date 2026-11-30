"use client";

import React, { useState, useEffect } from "react";
import { AdminOrder, AdminProduct } from "@/types/admin";
import { useAdmin } from "@/context/AdminContext";
import { getInvoiceForOrderAction } from "@/lib/actions/invoices";
import { INITIAL_ADMIN_INVOICES } from "@/lib/data/adminMockData";
import { InvoiceModal } from "./InvoiceModal";
import {
  X,
  AlertTriangle,
  RotateCcw,
  Loader2,
  Calendar,
  FileText,
  Boxes,
  Minus,
  Plus,
  Send,
  Eye,
  CheckCircle2,
} from "lucide-react";

interface BranchOrderCorrectionModalProps {
  order: AdminOrder | null;
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => Promise<void> | void;
  availableProducts?: AdminProduct[];
}

export function BranchOrderCorrectionModal({
  order,
  isOpen,
  onClose,
  onSuccess,
  availableProducts = [],
}: BranchOrderCorrectionModalProps) {
  const { resubmitOrder, showToast } = useAdmin();

  // Form edit states for correction
  const [crateQuantities, setCrateQuantities] = useState<Record<string, number>>({});
  const [deliveryDate, setDeliveryDate] = useState("");
  const [branchNotes, setBranchNotes] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Invoice viewer states
  const [isInvoiceModalOpen, setIsInvoiceModalOpen] = useState(false);
  const [invoiceData, setInvoiceData] = useState<any>(null);
  const [isInvoiceLoading, setIsInvoiceLoading] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);

  // Reset local state whenever modal opens or active order changes
  useEffect(() => {
    if (order && isOpen) {
      setIsSubmitting(false);
      setErrorMessage(null);
      setInvoiceError(null);
      setIsInvoiceModalOpen(false);
      setInvoiceData(null);

      // Prepopulate notes
      setBranchNotes(order.branchNotes || "");

      // Prepopulate delivery date
      const dateVal = order.requestedDeliveryDate?.trim() || "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateVal)) {
        setDeliveryDate(dateVal);
      } else {
        const d = new Date();
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const dt = String(d.getDate()).padStart(2, "0");
        setDeliveryDate(`${y}-${m}-${dt}`);
      }

      // Prepopulate quantities: prioritize products in the order, then available catalog
      const quantities: Record<string, number> = {};
      if (availableProducts && availableProducts.length > 0) {
        availableProducts.forEach((p) => {
          quantities[p.id] = 0;
        });
      }
      order.items.forEach((it) => {
        quantities[it.productId] = it.requestedPacks || 0;
      });
      setCrateQuantities(quantities);
    }
  }, [order, isOpen, availableProducts]);

  if (!isOpen || !order) return null;

  const normalizedStatus = order.status.replace(/_/g, "-");
  const isCorrectionReq = normalizedStatus === "amendment-requested";
  const isPendingReview = normalizedStatus === "submitted" || normalizedStatus === "under-review";
  const isApproved =
    normalizedStatus === "approved" ||
    normalizedStatus === "dispatched" ||
    normalizedStatus === "delivered" ||
    normalizedStatus === "ready-for-dispatch" ||
    normalizedStatus === "preparation";
  const isCancelled = normalizedStatus === "cancelled";

  // Build list of display products for editing or viewing
  // If availableProducts are passed, merge them; otherwise use order.items
  const displayItems =
    availableProducts && availableProducts.length > 0
      ? availableProducts.map((p) => {
          const inOrder = order.items.find((it) => it.productId === p.id);
          return {
            productId: p.id,
            productName: p.name,
            sku: p.sku,
            requestedPacks: crateQuantities[p.id] || 0,
            approvedPacks: inOrder?.approvedPacks ?? 0,
          };
        })
      : order.items.map((it) => ({
          productId: it.productId,
          productName: it.productName,
          sku: it.sku,
          requestedPacks: crateQuantities[it.productId] ?? it.requestedPacks ?? 0,
          approvedPacks: it.approvedPacks ?? 0,
        }));

  // Quantity modification handlers
  const handleQuantityChange = (productId: string, delta: number) => {
    setCrateQuantities((prev) => {
      const current = prev[productId] || 0;
      const updated = Math.max(0, current + delta);
      return { ...prev, [productId]: updated };
    });
  };

  const handleDirectInput = (productId: string, val: string) => {
    const parsed = parseInt(val, 10);
    const validVal = isNaN(parsed) || parsed < 0 ? 0 : parsed;
    setCrateQuantities((prev) => ({
      ...prev,
      [productId]: validVal,
    }));
  };

  const totalCalculatedCrates = Object.values(crateQuantities).reduce(
    (acc, q) => acc + (q || 0),
    0
  );
  const totalCalculatedSticks = totalCalculatedCrates * 10;

  // Resubmit handler
  const handleResubmit = async () => {
    if (totalCalculatedCrates === 0) {
      setErrorMessage("At least one crate must be ordered to resubmit.");
      return;
    }

    setIsSubmitting(true);
    setErrorMessage(null);

    const itemsToSubmit = Object.entries(crateQuantities)
      .filter(([, qty]) => qty > 0)
      .map(([productId, qty]) => ({
        productId,
        crateQuantity: qty,
      }));

    try {
      const res = await resubmitOrder({
        orderId: order.id,
        items: itemsToSubmit,
        requestedDeliveryDate: deliveryDate,
        branchNotes: branchNotes.trim() || undefined,
      });

      if (!res.success) {
        setErrorMessage(res.message || "Failed to resubmit corrected order.");
        setIsSubmitting(false);
        return;
      }

      await onSuccess();
      onClose();
    } catch (err: any) {
      setErrorMessage(err?.message || "An unexpected error occurred during resubmission.");
      setIsSubmitting(false);
    }
  };

  // View Invoice
  const handleViewInvoice = async () => {
    setIsInvoiceLoading(true);
    setInvoiceError(null);
    try {
      const res = await getInvoiceForOrderAction(order.id);
      if (res.success && res.data) {
        setInvoiceData(res.data);
        setIsInvoiceModalOpen(true);
      } else {
        const fallback = INITIAL_ADMIN_INVOICES.find(
          (inv) => inv.orderId === order.id || inv.orderNumber === order.orderNumber
        );
        if (fallback) {
          setInvoiceData(fallback);
          setIsInvoiceModalOpen(true);
        } else {
          setInvoiceError(res.message || "No invoice generated for this order yet.");
          showToast("No invoice available for this order.", "info");
        }
      }
    } catch (err: any) {
      setInvoiceError(err?.message || "Failed to load invoice.");
      showToast("Error retrieving invoice.", "error");
    } finally {
      setIsInvoiceLoading(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-900/60 backdrop-blur-xs overflow-y-auto"
    >
      <div className="relative w-full max-w-2xl bg-white rounded-2xl sm:rounded-3xl shadow-2xl border border-slate-200 overflow-hidden my-auto max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="p-4 sm:p-6 border-b border-slate-100 flex items-center justify-between bg-slate-50/50 flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-100 text-[#E22F62] flex items-center justify-center flex-shrink-0">
              <Boxes className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 id="modal-title" className="text-base font-black text-slate-900 tracking-tight">
                  Order #{order.orderNumber}
                </h3>
                {isCorrectionReq && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-900 border border-amber-300">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                    <span>CORRECTION REQUESTED</span>
                  </span>
                )}
                {isPendingReview && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-900 border border-amber-200">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                    <span>PENDING FACTORY REVIEW</span>
                  </span>
                )}
                {isApproved && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    <span>APPROVED</span>
                  </span>
                )}
                {isCancelled && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200">
                    <span>CANCELLED</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                {order.branchName} &bull; {order.branchCode} &bull; Facility: {order.destinationFactory || "Varavoor Factory"}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            disabled={isSubmitting}
            type="button"
            className="p-2 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer disabled:opacity-50"
            aria-label="Close modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="p-4 sm:p-6 space-y-5 overflow-y-auto flex-1">
          {/* Error Message */}
          {errorMessage && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 flex-shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* 1. Correction Instruction Alert Banner */}
          {isCorrectionReq && (
            <div className="p-4 rounded-2xl bg-amber-50/90 border border-amber-300 space-y-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                <strong className="text-xs font-black uppercase tracking-wide text-amber-950">
                  Correction Required by Varavoor Central Factory
                </strong>
              </div>
              {order.branchNotes ? (
                <div className="text-xs text-amber-900 bg-white/90 border border-amber-200/90 p-3 rounded-xl font-medium">
                  <span className="font-bold">Super Admin Instructions:</span> {order.branchNotes}
                </div>
              ) : (
                <p className="text-xs text-amber-800 font-medium">
                  Please adjust your product crate quantities or requested delivery date below and click &quot;Resubmit for Review&quot;.
                </p>
              )}
            </div>
          )}

          {/* 2. Order Metadata Row */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-3.5 bg-slate-50/70 border border-slate-200/70 rounded-xl text-xs">
            <div>
              <span className="text-slate-400 font-medium block text-[10px] uppercase tracking-wider">
                Submitted
              </span>
              <span className="font-bold text-slate-800 mt-0.5 block truncate">
                {order.submittedAt || "Recent"}
              </span>
            </div>
            <div>
              <span className="text-slate-400 font-medium block text-[10px] uppercase tracking-wider">
                Requested Date
              </span>
              {isCorrectionReq ? (
                <div className="mt-0.5">
                  <input
                    type="date"
                    value={deliveryDate}
                    onChange={(e) => setDeliveryDate(e.target.value)}
                    disabled={isSubmitting}
                    className="w-full text-xs font-bold text-slate-800 bg-white border border-slate-200 rounded-lg px-2 py-1 focus:ring-2 focus:ring-amber-500/20 focus:border-amber-400"
                  />
                </div>
              ) : (
                <span className="font-bold text-slate-800 mt-0.5 block">
                  {order.requestedDeliveryDate || "Next Scheduled Run"}
                </span>
              )}
            </div>
            <div className="col-span-2 sm:col-span-1">
              <span className="text-slate-400 font-medium block text-[10px] uppercase tracking-wider">
                Authoritative UUID
              </span>
              <span className="font-mono text-[10px] text-slate-600 block mt-0.5 truncate" title={order.id}>
                {order.id}
              </span>
            </div>
          </div>

          {/* 3. Flavour Line Items */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                {isCorrectionReq ? "Adjust Flavour Requirements" : "Order Flavour Manifest"}
              </span>
              <span className="text-[11px] font-bold text-slate-500">
                {isCorrectionReq
                  ? `${totalCalculatedCrates} Crates Total (${totalCalculatedSticks} sticks)`
                  : `${order.items.reduce((s, it) => s + (it.requestedPacks || 0), 0)} Crates Requested`}
              </span>
            </div>

            <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 overflow-hidden bg-white">
              {displayItems.map((item) => {
                const crateCount = isCorrectionReq
                  ? crateQuantities[item.productId] || 0
                  : item.requestedPacks || 0;

                return (
                  <div
                    key={item.productId}
                    className="p-3 sm:px-4 flex items-center justify-between gap-3 hover:bg-slate-50/50 transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-800 truncate">
                        {item.productName}
                      </div>
                      <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                        {item.sku} &bull; 10 Sticks / Crate
                      </div>
                    </div>

                    <div className="flex items-center gap-3 flex-shrink-0">
                      {isCorrectionReq ? (
                        <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl border border-slate-200">
                          <button
                            type="button"
                            onClick={() => handleQuantityChange(item.productId, -1)}
                            disabled={crateCount <= 0 || isSubmitting}
                            className="w-7 h-7 rounded-lg bg-white hover:bg-slate-200 text-slate-700 flex items-center justify-center transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed shadow-2xs"
                            aria-label={`Decrease ${item.productName}`}
                          >
                            <Minus className="w-3.5 h-3.5" />
                          </button>
                          <input
                            type="number"
                            min="0"
                            value={crateCount}
                            onChange={(e) => handleDirectInput(item.productId, e.target.value)}
                            disabled={isSubmitting}
                            className="w-10 text-center font-black text-xs text-slate-900 bg-transparent focus:outline-hidden"
                            aria-label={`Crates of ${item.productName}`}
                          />
                          <button
                            type="button"
                            onClick={() => handleQuantityChange(item.productId, 1)}
                            disabled={isSubmitting}
                            className="w-7 h-7 rounded-lg bg-white hover:bg-slate-200 text-slate-700 flex items-center justify-center transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed shadow-2xs"
                            aria-label={`Increase ${item.productName}`}
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="text-right">
                          <span className="text-xs font-black text-slate-800">
                            {crateCount} Crates
                          </span>
                          <span className="text-[10px] text-slate-400 block font-medium">
                            {crateCount * 10} sticks
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 4. Branch Notes / Response to Factory (if editing) or Existing Notes */}
          {isCorrectionReq ? (
            <div>
              <label htmlFor="branch-correction-notes" className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1.5">
                Parlour Storage Notes / Explanation of Correction
              </label>
              <textarea
                id="branch-correction-notes"
                value={branchNotes}
                onChange={(e) => setBranchNotes(e.target.value)}
                disabled={isSubmitting}
                rows={2}
                placeholder="e.g. Adjusted quantities as requested by Super Admin, ready for dispatch scheduling."
                className="w-full text-xs text-slate-800 bg-slate-50/50 border border-slate-200 rounded-xl p-3 focus:bg-white focus:outline-hidden focus:ring-2 focus:ring-amber-500/20 focus:border-amber-400 transition-all font-medium placeholder:text-slate-400"
              />
            </div>
          ) : (
            order.branchNotes && (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs">
                <span className="font-bold text-slate-600 block mb-0.5">Notes &amp; Instructions:</span>
                <p className="text-slate-800 font-medium">{order.branchNotes}</p>
              </div>
            )
          )}
        </div>

        {/* Footer */}
        <div className="p-4 sm:p-5 border-t border-slate-100 bg-slate-50/60 flex items-center justify-between gap-3 flex-shrink-0">
          <div>
            {isApproved && (
              <button
                type="button"
                onClick={handleViewInvoice}
                disabled={isInvoiceLoading}
                className="px-3.5 py-2 text-xs font-bold text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-2xs"
              >
                {isInvoiceLoading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-500" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-slate-500" />
                )}
                <span>View Invoice</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-bold text-slate-600 hover:text-slate-800 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl transition-all cursor-pointer disabled:opacity-50"
            >
              Close
            </button>

            {isCorrectionReq && (
              <button
                type="button"
                onClick={handleResubmit}
                disabled={isSubmitting || totalCalculatedCrates === 0}
                className="px-5 py-2 text-xs font-bold text-white bg-[#0F172A] hover:bg-[#1E293B] rounded-xl shadow-xs transition-all cursor-pointer flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 text-amber-400 animate-spin" />
                    <span>Resubmitting...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5 text-amber-400" />
                    <span>Resubmit for Review</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Invoice Viewer Modal */}
      {isInvoiceModalOpen && invoiceData && (
        <InvoiceModal
          invoice={invoiceData}
          order={order}
          onClose={() => setIsInvoiceModalOpen(false)}
        />
      )}
    </div>
  );
}

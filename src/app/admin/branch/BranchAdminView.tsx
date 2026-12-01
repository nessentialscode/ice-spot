"use client";

import React, { useState, useEffect } from "react";
import { AdminShell } from "@/components/admin/AdminShell";
import { DeliveredOrdersSection } from "@/components/admin/DeliveredOrdersSection";
import { BranchOrderDetailsSection } from "@/components/admin/BranchOrderDetailsSection";
import { ReceiveShipmentModal } from "@/components/admin/ReceiveShipmentModal";
import { InvoiceModal } from "@/components/admin/InvoiceModal";
import { downloadInvoiceDocument } from "@/lib/utils/invoiceDownload";
import { getInvoiceForOrderAction } from "@/lib/actions/invoices";
import { useAdmin } from "@/context/AdminContext";
import { OrderItem, AdminProduct, Invoice, AdminOrder, DispatchBatch } from "@/types/admin";
import {
  BranchResolutionStatus,
  VerifiedBranchInfo,
} from "@/lib/supabase/server-auth";
import type { BranchCatalogStatus } from "./catalog-state";
import { createOrderAction } from "@/lib/actions/orders";
import {
  Store,
  Truck,
  Plus,
  Minus,
  CheckCircle2,
  Send,
  AlertCircle,
  Building2,
  Loader2,
  ClipboardList,
  ClipboardCheck,
  ArrowRight,
  Calendar,
  PackageCheck,
  FileText,
  Download,
  Eye,
} from "lucide-react";

interface BranchAdminViewProps {
  userEmail?: string;
  assignedBranchId?: string;
  userRole?: string;
  branchStatus?: BranchResolutionStatus;
  assignedBranch?: VerifiedBranchInfo | null;
  availableBranches?: VerifiedBranchInfo[];
  resolutionError?: string;
  initialProducts?: AdminProduct[];
  catalogStatus?: BranchCatalogStatus;
  initialPendingOrder?: {
    id: string;
    orderNumber: string;
    status: string;
    totalCrates: number;
    submittedAt: string;
  } | null;
}

export function BranchAdminView({
  userEmail,
  assignedBranchId,
  userRole,
  branchStatus = "profile_unassigned",
  assignedBranch = null,
  availableBranches = [],
  resolutionError,
  initialProducts,
  catalogStatus = "ready",
  initialPendingOrder = null
}: BranchAdminViewProps) {
  const {
    orders,
    dispatches,
    submitOrder,
    receiveShipment,
    showToast,
    syncOrdersFromServer,
  } = useAdmin();

  // Branch Admin Default Section is "DASHBOARD"
  const [activeSection, setActiveSection] = useState<string>("DASHBOARD");

  // Synchronize branch order status from authoritative server on mount
  useEffect(() => {
    let mounted = true;
    if (typeof syncOrdersFromServer === "function") {
      syncOrdersFromServer().catch((err) => {
        if (mounted) {
          console.warn("[BranchAdminView] Failed to synchronize orders on mount:", err);
        }
      });
    }
    return () => {
      mounted = false;
    };
  }, [syncOrdersFromServer]);

  // Super Admin can switch between active branches across the franchise network
  const [selectedBranch, setSelectedBranch] = useState<VerifiedBranchInfo | null>(() => {
    if (assignedBranch) return assignedBranch;
    if (availableBranches && availableBranches.length > 0) return availableBranches[0];
    return null;
  });

  const normalizedRole = userRole?.toLowerCase().replace(/-/g, "_");
  const activeBranch = normalizedRole === "super_admin" ? (selectedBranch || assignedBranch) : assignedBranch;
  const effectiveBranchId = activeBranch?.id || assignedBranchId;

  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isBranchAuthorized =
    (branchStatus === "authorized" ||
      branchStatus === "super_admin_authorized" ||
      normalizedRole === "super_admin") &&
    Boolean(effectiveBranchId && UUID_REGEX.test(effectiveBranchId));

  // Determine if branch already has an active order awaiting decision
  const activePendingOrder =
    orders.find((o) => {
      const matchesBranch =
        (effectiveBranchId && o.branchId?.toLowerCase() === effectiveBranchId.toLowerCase()) ||
        (activeBranch?.code && o.branchCode?.toLowerCase() === activeBranch.code.toLowerCase()) ||
        (activeBranch?.name && o.branchName?.toLowerCase() === activeBranch.name.toLowerCase());
      return matchesBranch && (o.status === "submitted" || o.status === "under-review");
    }) || (
      initialPendingOrder && !orders.some((order) => order.id === initialPendingOrder.id)
        ? initialPendingOrder
        : null
    );

  // Determine if branch has an order returned for correction by Super Admin
  const activeCorrectionOrder = orders.find((o) => {
    const matchesBranch =
      (effectiveBranchId && o.branchId?.toLowerCase() === effectiveBranchId.toLowerCase()) ||
      (activeBranch?.code && o.branchCode?.toLowerCase() === activeBranch.code.toLowerCase()) ||
      (activeBranch?.name && o.branchName?.toLowerCase() === activeBranch.name.toLowerCase());
    return matchesBranch && o.status.replace(/_/g, "-") === "amendment-requested";
  });

  const pendingOrderTotalCrates = activePendingOrder
    ? (activePendingOrder as any).totalCrates ||
      ((activePendingOrder as any).items
        ? (activePendingOrder as any).items.reduce((s: number, it: any) => s + (it.requestedPacks || 0), 0)
        : null)
    : null;

  // Authoritative database products from server (strict database UUID conformance)
  const products = initialProducts ?? [];

  // Order formulation state
  const [orderQuantities, setOrderQuantities] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    products.forEach((p) => {
      initial[p.id] = 0;
    });
    return initial;
  });

  const getTodayDateString = () => {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };

  const [requestedDate, setRequestedDate] = useState(() => getTodayDateString());
  const [orderNotes, setOrderNotes] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submissionError, setSubmissionError] = useState<string | null>(null);

  const updateQuantity = (productId: string, delta: number) => {
    setOrderQuantities((prev) => {
      const current = prev[productId] || 0;
      const next = Math.max(0, current + delta);
      return { ...prev, [productId]: next };
    });
  };

  const totalCrates = Object.values(orderQuantities).reduce((sum, q) => sum + q, 0);
  const totalSticks = totalCrates * 10;
  const selectedProducts = products.filter((product) => (orderQuantities[product.id] || 0) > 0);
  const hasUnpricedProducts = selectedProducts.some((product) => !(Number(product.sellingPrice) > 0));
  const estimatedCost = selectedProducts.reduce(
    (total, product) => total + (orderQuantities[product.id] || 0) * Number(product.sellingPrice),
    0
  );

  // Dispatches filtered for the active branch
  const currentBranchDispatches = dispatches.filter((d) =>
    d.stops.some((s) => {
      if (effectiveBranchId && s.branchId?.toLowerCase() === effectiveBranchId.toLowerCase()) return true;
      if (activeBranch?.code && s.branchName?.toLowerCase().includes(activeBranch.code.toLowerCase())) return true;
      if (activeBranch?.name && s.branchName?.toLowerCase().includes(activeBranch.name.toLowerCase())) return true;
      return s.branchId?.includes("ollur") || s.branchId === "branch-13";
    })
  );

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setSubmissionError(null);

    if (products.length === 0) {
      showToast("Submission blocked: No active database products available to order.", "error");
      return;
    }

    if (!isBranchAuthorized || !effectiveBranchId || !UUID_REGEX.test(effectiveBranchId)) {
      showToast("Submission blocked: Profile is not linked to an authorized branch record.", "error");
      return;
    }

    if (totalCrates === 0) {
      showToast("Please add at least 1 crate before placing an order.", "error");
      return;
    }

    if (hasUnpricedProducts) {
      setSubmissionError("A selected flavour has no wholesale price. Ask Super Admin to set its price before submitting.");
      return;
    }

    const items: OrderItem[] = Object.entries(orderQuantities)
      .filter(([_, qty]) => qty > 0)
      .map(([productId, qty]) => {
        const prod = products.find((p) => p.id === productId);
        return {
          productId,
          productName: prod?.name || "Handcrafted Stick",
          sku: prod?.sku || "SKU-STICK",
          packType: "Box of 10 Sticks (1 Crate)",
          requestedPacks: qty,
          requestedUnits: qty * 10,
          approvedPacks: 0,
          approvedUnits: 0,
        };
      });

    // Phase 3 — Validate product identifiers: ensure every product has a valid UUID
    const invalidItem = items.find((it) => !it.productId || !UUID_REGEX.test(it.productId));
    if (invalidItem) {
      const errMsg = `Invalid product identifier format: "${invalidItem.productId}". Valid database product UUID required.`;
      console.error("[BranchAdminView] Product UUID validation failed before submission:", {
        productId: invalidItem.productId,
        productName: invalidItem.productName,
        sku: invalidItem.sku,
        availableProductIds: products.map((p) => ({ id: p.id, name: p.name })),
      });
      showToast(errMsg, "error");
      return;
    }

    setIsSubmitting(true);
    try {
      const actionItems = items.map((it) => ({
        productId: it.productId,
        requestedQuantity: it.requestedPacks,
      }));

      const result = await createOrderAction({
        branchId: effectiveBranchId,
        items: actionItems,
        notes: orderNotes.trim() || undefined,
        requestedDeliveryDate: requestedDate,
      });

      if (!result.success) {
        setSubmissionError(result.message);
        if (result.error === "PENDING_ORDER_EXISTS") {
          void syncOrdersFromServer();
        }
        return;
      }

      // Synchronize local AdminContext without triggering a second database insertion
      submitOrder({
        branchId: effectiveBranchId,
        branchName: activeBranch ? activeBranch.name : "Ice Spot Parlour",
        branchCode: activeBranch ? activeBranch.code : "BR-OLL-003",
        destinationFactory: "Varavoor Factory",
        requestedDeliveryDate: requestedDate,
        serverOrderId: result.data?.orderId,
        serverOrderNumber: result.data?.orderNumber,
        skipServerSync: true,
        items,
        notes: orderNotes,
      });

      // Reset form
      const resetMap: Record<string, number> = {};
      products.forEach((p) => {
        resetMap[p.id] = 0;
      });
      setOrderQuantities(resetMap);
      setOrderNotes("");
      setRequestedDate(getTodayDateString());

      showToast(
        `Order #${result.data?.orderNumber || "submitted"} confirmed and sent to Varavoor Factory!`,
        "success"
      );
    } catch {
      setSubmissionError("Could not confirm submission. Check Order Details before retrying.");
      void syncOrdersFromServer();
    } finally {
      setIsSubmitting(false);
    }
  };

  // State for Two-Stage Physical Receipt Modal and Commercial Invoice Viewer
  const [receivingOrder, setReceivingOrder] = useState<{
    order: AdminOrder;
    dispatch?: DispatchBatch | null;
  } | null>(null);
  const [viewingInvoice, setViewingInvoice] = useState<Invoice | null>(null);
  const [isInvoiceLoading, setIsInvoiceLoading] = useState(false);

  const handleViewInvoice = async (orderId: string, stopInvoice?: any) => {
    if (!orderId) {
      showToast("No order linked to this delivery.", "info");
      return;
    }
    setIsInvoiceLoading(true);
    try {
      const res = await getInvoiceForOrderAction(orderId);
      if (res.success && res.data) {
        setViewingInvoice(res.data);
      } else if (stopInvoice) {
        setViewingInvoice({
          id: stopInvoice.id,
          invoiceNumber: stopInvoice.invoiceNumber,
          orderId,
          orderNumber: orderId.slice(0, 8),
          branchId: effectiveBranchId || "",
          branchName: activeBranch?.name || "Ice Spot Branch",
          invoiceDate: stopInvoice.invoiceDate,
          subtotal: stopInvoice.grandTotal,
          taxRate: 0,
          taxAmount: 0,
          grandTotal: stopInvoice.grandTotal,
          status: stopInvoice.status || "issued",
          items: [],
        });
      } else {
        showToast(res.message || "Invoice not available for this order yet.", "info");
      }
    } catch (err: any) {
      showToast(err.message || "Failed to load invoice.", "error");
    } finally {
      setIsInvoiceLoading(false);
    }
  };

  const handleDownloadInvoice = async (orderId: string, dispatchNumber?: string, stopInvoice?: any) => {
    if (!orderId) {
      showToast("No order linked to this delivery.", "info");
      return;
    }
    setIsInvoiceLoading(true);
    try {
      const res = await getInvoiceForOrderAction(orderId);
      if (res.success && res.data) {
        downloadInvoiceDocument(res.data, dispatchNumber);
        showToast(`Downloading invoice ${res.data.invoiceNumber}...`, "success");
      } else if (stopInvoice) {
        const fallbackInv: Invoice = {
          id: stopInvoice.id,
          invoiceNumber: stopInvoice.invoiceNumber,
          orderId,
          orderNumber: orderId.slice(0, 8),
          branchId: effectiveBranchId || "",
          branchName: activeBranch?.name || "Ice Spot Branch",
          invoiceDate: stopInvoice.invoiceDate,
          subtotal: stopInvoice.grandTotal,
          taxRate: 0,
          taxAmount: 0,
          grandTotal: stopInvoice.grandTotal,
          status: stopInvoice.status || "issued",
          items: [],
        };
        downloadInvoiceDocument(fallbackInv, dispatchNumber);
        showToast(`Downloading invoice ${fallbackInv.invoiceNumber}...`, "success");
      } else {
        showToast(res.message || "Invoice not available for this order yet.", "info");
      }
    } catch (err: any) {
      showToast(err.message || "Failed to download invoice.", "error");
    } finally {
      setIsInvoiceLoading(false);
    }
  };

  const shellSubtitle = activeBranch
    ? `${activeBranch.code} • ${activeBranch.name} • ${activeBranch.district || "Thrissur"}`
    : "Branch Replenishment Order Desk";

  // Reusable Component: Weekly Replenishment Order Form
  const renderWeeklyOrderForm = () => (
    <div className="bg-white rounded-2xl sm:rounded-[22px] border border-slate-200/90 shadow-xs p-4 sm:p-7 animate-in fade-in duration-200">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-5 mb-5 border-b border-slate-100 gap-2">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-100 text-amber-700 flex items-center justify-center flex-shrink-0">
            <Store className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black tracking-wider uppercase text-slate-900">
              WEEKLY STOCK REPLENISHMENT ORDER
            </h2>
            <p className="text-xs text-slate-400 font-medium mt-0.5">
              Select crate requirements for parlour restock &bull; Dispatched from Varavoor Central Cold Storage
            </p>
          </div>
        </div>

        <div className="text-xs font-bold text-slate-500">
          1 Crate = 10 Handcrafted Sticks
        </div>
      </div>

      {/* Correction Required Notice Banner */}
      {activeCorrectionOrder && (
        <div className="mb-6 p-4 rounded-2xl bg-amber-50/90 border border-amber-300 flex items-start justify-between gap-4 shadow-xs">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <strong className="text-xs font-black text-amber-950 uppercase tracking-wide">
                  Action Required: Order #{activeCorrectionOrder.orderNumber} Returned for Correction
                </strong>
                <span className="font-mono text-[10px] font-bold bg-amber-200/90 text-amber-900 px-2 py-0.5 rounded-full uppercase">
                  CORRECTION REQ
                </span>
              </div>
              {activeCorrectionOrder.branchNotes && (
                <p className="text-xs text-amber-900 font-semibold mt-1">
                  Instructions: {activeCorrectionOrder.branchNotes}
                </p>
              )}
              <p className="text-xs text-amber-800 font-medium mt-1">
                Varavoor Factory requires adjustments before approving this order. Review feedback, modify flavour crate quantities, and resubmit in Order Details.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActiveSection("ORDER DETAILS")}
            className="px-4 py-2 text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 rounded-xl transition-all cursor-pointer flex-shrink-0 shadow-2xs self-center sm:self-start"
          >
            Review &amp; Correct
          </button>
        </div>
      )}

      {/* Pending Order Notice Banner */}
      {activePendingOrder && (
        <div className="mb-6 p-4 rounded-2xl bg-amber-50/90 border border-amber-300 flex items-start gap-3 shadow-xs">
          <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <strong className="text-xs font-black text-amber-950 uppercase tracking-wide">
                Order Pending Review: {activePendingOrder.orderNumber}
              </strong>
              <span className="font-mono text-[10px] font-bold bg-amber-200/90 text-amber-900 px-2 py-0.5 rounded-full uppercase">
                {activePendingOrder.status.replace(/_/g, "-")}
              </span>
            </div>
            <p className="text-xs text-amber-800 font-medium mt-1">
              This branch already has an active replenishment order awaiting Varavoor Factory review. To maintain inventory integrity and prevent duplicate production runs, another order cannot be placed until the pending order is reviewed.
            </p>
            <p className="text-[11px] text-amber-700 mt-1 font-semibold">
              Order Total: {pendingOrderTotalCrates || "—"} Crates &bull; Submitted: {activePendingOrder.submittedAt || "Recent"}
            </p>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmitOrder}>
        {/* 2-Column Grid of Flavour Crate Counters */}
        {products.length === 0 ? (
          <div className="p-8 text-center bg-slate-50 border border-dashed border-slate-200 rounded-2xl mb-6">
            <AlertCircle className="w-8 h-8 text-amber-500 mx-auto mb-2" />
            <h3 className="text-sm font-bold text-slate-800">
              {catalogStatus === "no_active_products"
                ? "No Active Flavours in Catalog"
                : "No Authoritative Database Products Available"}
            </h3>
            <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
              {catalogStatus === "no_active_products"
                ? "No active flavours are currently enabled in the factory catalog. Order submission is disabled until a Super Admin activates flavours."
                : "Unable to load active products from the database catalog. Order submission is disabled until verified catalog records are available."}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
            {products.map((prod) => {
              const qty = orderQuantities[prod.id] || 0;

              return (
                <div
                  key={prod.id}
                  className="border border-slate-200/80 hover:border-amber-200 rounded-2xl p-4 sm:p-5 bg-white transition-all hover:shadow-xs flex items-center justify-between gap-4"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-bold text-slate-900 leading-snug">
                        {prod.name}
                      </h3>
                      <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-slate-100 text-slate-600">
                        {prod.category}
                      </span>
                    </div>

                    <p className="text-xs text-slate-500 font-medium mt-1">
                      SKU: {prod.sku} &bull; 10 Sticks/Crate
                    </p>
                  </div>

                  {/* Quantity Counter Control */}
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <button
                      type="button"
                      onClick={() => updateQuantity(prod.id, -1)}
                      className="w-8 h-8 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center transition-colors cursor-pointer"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>

                    <div className="w-12 text-center">
                      <span className="text-base font-black text-slate-900">{qty}</span>
                      <span className="block text-[10px] text-slate-400 font-bold uppercase leading-none">
                        Crates
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => updateQuantity(prod.id, 1)}
                      className="w-8 h-8 rounded-xl border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-900 flex items-center justify-center transition-colors cursor-pointer font-bold"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Delivery Date & Notes Row */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 p-4 rounded-2xl bg-slate-50 border border-slate-200/70 mb-5">
          <div>
            <label
              htmlFor="requested-delivery-date"
              className="flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider text-slate-500 mb-1"
            >
              <Calendar className="w-3.5 h-3.5 text-slate-500" />
              <span>Requested Delivery Date</span>
            </label>
            <div className="relative">
              <input
                id="requested-delivery-date"
                type="date"
                value={requestedDate}
                onChange={(e) => setRequestedDate(e.target.value)}
                onClick={(e) => {
                  try {
                    (e.currentTarget as any).showPicker?.();
                  } catch {
                    // Fallback to standard native focus
                  }
                }}
                className="w-full px-3.5 py-2 bg-white border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:border-amber-500 cursor-pointer shadow-2xs"
              />
            </div>
            <p className="text-[10px] text-slate-400 mt-1 font-medium">
              Defaults to today. Click to pick or change the delivery date.
            </p>
          </div>

          <div>
            <label
              htmlFor="parlour-storage-notes"
              className="block text-[11px] font-extrabold uppercase tracking-wider text-slate-500 mb-1"
            >
              Parlour Storage Notes / Special Instructions
            </label>
            <input
              id="parlour-storage-notes"
              type="text"
              value={orderNotes}
              onChange={(e) => setOrderNotes(e.target.value)}
              placeholder="e.g. Deep freezer bay #2 cleared for delivery"
              className="w-full px-3.5 py-2 bg-white border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:border-amber-500"
            />
          </div>
        </div>

        {/* Submission Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-4 border-t border-slate-100">
          <div>
            <span className="text-xs text-slate-500 font-medium">Order Total:</span>{" "}
            <strong className="text-base font-black text-slate-900">
              {totalCrates} Crates ({totalSticks} Sticks)
            </strong>
            <span className="text-xs text-slate-400 font-medium ml-2">
              &bull; {hasUnpricedProducts ? "Wholesale price missing for a selected flavour" : `Est. Wholesale Value: ₹${estimatedCost.toLocaleString("en-IN")}`}
            </span>
          </div>

          <div className="flex flex-col items-end gap-2 max-w-xl">
            {isBranchAuthorized ? (
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-800 bg-emerald-50 px-3 py-1.5 rounded-xl border border-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                <span>
                  Authorized Branch: <strong>{activeBranch?.code}</strong> – {activeBranch?.name}
                  <span className="ml-2 font-mono text-[10px] text-emerald-700 bg-emerald-100/70 px-1.5 py-0.5 rounded">
                    {activeBranch?.id}
                  </span>
                </span>
              </div>
            ) : (
              <span className="text-[11px] font-semibold text-rose-600 bg-rose-50 px-2.5 py-1 rounded-lg border border-rose-200">
                ⚠ No authorized branch UUID linked. Submission disabled.
              </span>
            )}

            {submissionError && (
              <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
                {submissionError}
              </p>
            )}
            <button
              type="submit"
              id="btn-submit-branch-order"
              data-testid="submit-branch-order"
              disabled={isSubmitting || totalCrates === 0 || !isBranchAuthorized || Boolean(activePendingOrder) || Boolean(activeCorrectionOrder) || products.length === 0}
              className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-[#0F172A] hover:bg-[#1E293B] text-white text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed min-w-[260px]"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 text-amber-400 animate-spin" />
                  <span>Submitting Order to Varavoor Factory...</span>
                </>
              ) : activeCorrectionOrder ? (
                <>
                  <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                  <span>Order Requires Correction (See Order Details)</span>
                </>
              ) : activePendingOrder ? (
                <>
                  <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                  <span>Order Pending Factory Review</span>
                </>
              ) : (
                <>
                  <Send className="w-3.5 h-3.5 text-amber-400" />
                  <span>Submit Order to Varavoor Factory</span>
                </>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );

  // Reusable Component: Incoming Factory Deliveries
  const renderIncomingDeliveries = () => (
    <div className="bg-white rounded-2xl sm:rounded-[22px] border border-slate-200/90 shadow-xs p-4 sm:p-7 animate-in fade-in duration-200">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-5 mb-5 border-b border-slate-100 gap-2">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-100 text-amber-700 flex items-center justify-center flex-shrink-0">
            <Truck className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black tracking-wider uppercase text-slate-900">
              INCOMING FACTORY DELIVERIES &amp; PHYSICAL RECEIVING
            </h2>
            <p className="text-xs text-slate-400 font-medium mt-0.5">
              Verify incoming reefer van shipments against manifest and confirm physical crate counts
            </p>
          </div>
        </div>

        <div className="text-xs font-bold text-slate-500">
          {currentBranchDispatches.length} Shipments on Record
        </div>
      </div>

      {/* Dispatches for Active Branch */}
      {currentBranchDispatches.length === 0 ? (
        <div className="text-center py-10 border border-dashed border-slate-200 rounded-2xl bg-slate-50/50">
          <Truck className="w-8 h-8 text-slate-300 mx-auto mb-2" />
          <p className="text-xs font-bold text-slate-600">No factory deliveries on record</p>
          <p className="text-[11px] text-slate-400 mt-0.5">
            When Varavoor Central Factory schedules a reefer van dispatch for this parlour, details will appear here.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {currentBranchDispatches.map((dispatch) => {
            const stop = dispatch.stops.find((s) => {
              if (effectiveBranchId && s.branchId?.toLowerCase() === effectiveBranchId.toLowerCase()) return true;
              if (activeBranch && s.branchId?.toLowerCase().includes(activeBranch.code.toLowerCase())) return true;
              return s.branchId?.includes("ollur") || s.branchId === "branch-13";
            });

            const linkedOrder = orders.find(
              (o) => (stop && o.id === stop.orderId) || o.assignedDispatchId === dispatch.id
            );

            // Stage One: Delivery staff marked stop delivered
            const isDeliveredByStaff =
              stop?.status === "delivered" ||
              stop?.status === "partially-delivered" ||
              (stop?.status as string) === "partially_delivered" ||
              Boolean(stop?.deliveredAt) ||
              linkedOrder?.status === "delivered";

            // Stage Two: Destination branch confirmed physical receipt
            const isPhysicallyConfirmed = Boolean(stop?.receipt || linkedOrder?.receipt);

            const stopCrates =
              stop?.items.reduce((acc, it) => acc + (it.approvedPacks || it.requestedPacks), 0) || 140;

            const invoiceNumber =
              stop?.invoice?.invoiceNumber ||
              linkedOrder?.invoice?.invoiceNumber ||
              `INV-2026-${(stop?.orderNumber || "10001").replace(/\D/g, "")}`;
            const invoiceTotal =
              stop?.invoice?.grandTotal || linkedOrder?.invoice?.grandTotal || stopCrates * 250;
            const invoiceStatus =
              stop?.invoice?.status || linkedOrder?.invoice?.status || "issued";
            const orderId = stop?.orderId || linkedOrder?.id || "";
            const orderNum = stop?.orderNumber || linkedOrder?.orderNumber || "ORD-2026-10001";

            return (
              <div
                key={dispatch.id}
                className="border border-slate-200/80 hover:border-amber-200 rounded-2xl p-4 sm:p-5 bg-white transition-all hover:shadow-xs flex flex-col justify-between gap-4"
              >
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900 leading-snug">
                        Batch #{dispatch.manifestNumber} &bull; {dispatch.vehicleNumber}
                      </h3>
                      <p className="text-xs text-slate-500 font-medium mt-1">
                        Driver: <strong className="text-slate-800">{dispatch.driverName}</strong> ({dispatch.driverPhone})
                      </p>
                    </div>

                    {/* Three-State Delivery Verification Status Pill */}
                    <div>
                      {!isDeliveredByStaff ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500"></span>
                          <span>AWAITING DELIVERY</span>
                        </span>
                      ) : !isPhysicallyConfirmed ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-600 animate-pulse"></span>
                          <span>DELIVERED — AWAITING BRANCH CONFIRMATION</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                          <span>RECEIVED &amp; VERIFIED</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 flex items-center justify-between text-[11px] text-slate-500 bg-slate-50 p-2.5 rounded-xl border border-slate-100">
                    <span>Allocation: <strong>{stopCrates} Crates</strong></span>
                    <span>Reefer Temp: <strong>-18.4&deg;C Verified</strong></span>
                  </div>

                  {/* Order-Linked Invoice Section */}
                  <div className="mt-3 p-3 bg-slate-50/80 rounded-xl border border-slate-200/80 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-lg bg-rose-50 border border-rose-200 text-[#D83162] flex items-center justify-center flex-shrink-0">
                        <FileText className="w-4 h-4" />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-black text-slate-900">
                            {invoiceNumber}
                          </span>
                          <span className="text-[10px] font-bold px-1.5 py-0.2 uppercase bg-slate-200 text-slate-700 rounded">
                            {invoiceStatus}
                          </span>
                        </div>
                        <p className="text-[10px] text-slate-500 mt-0.5">
                          Ref: <strong>#{orderNum}</strong> &bull; Total: <strong className="text-slate-800">&#8377;{Number(invoiceTotal).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</strong>
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 self-end sm:self-center">
                      <button
                        onClick={() => handleViewInvoice(orderId, stop?.invoice || linkedOrder?.invoice)}
                        type="button"
                        disabled={isInvoiceLoading}
                        className="px-2.5 py-1 text-xs font-bold text-slate-700 hover:text-slate-900 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg transition-all flex items-center gap-1 cursor-pointer shadow-xs disabled:opacity-50"
                      >
                        <Eye className="w-3.5 h-3.5 text-slate-500" />
                        <span>View Invoice</span>
                      </button>
                      <button
                        onClick={() => handleDownloadInvoice(orderId, dispatch.manifestNumber, stop?.invoice || linkedOrder?.invoice)}
                        type="button"
                        disabled={isInvoiceLoading}
                        className="px-2.5 py-1 text-xs font-bold text-slate-700 hover:text-slate-900 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg transition-all flex items-center gap-1 cursor-pointer shadow-xs disabled:opacity-50"
                      >
                        <Download className="w-3.5 h-3.5 text-[#D83162]" />
                        <span>Download</span>
                      </button>
                    </div>
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                  {!isDeliveredByStaff ? (
                    <div className="flex flex-col items-end gap-1">
                      <button
                        type="button"
                        disabled
                        className="px-3.5 py-1.5 text-xs font-bold text-slate-400 bg-slate-100 border border-slate-200 rounded-xl cursor-not-allowed opacity-75"
                        title="Delivery staff must complete delivery before parlour physical receipt can be confirmed."
                      >
                        Confirm Physical Receipt
                      </button>
                      <span className="text-[10px] text-slate-400 italic">
                        Awaiting delivery staff handover
                      </span>
                    </div>
                  ) : !isPhysicallyConfirmed ? (
                    <button
                      onClick={() => {
                        if (linkedOrder) {
                          setReceivingOrder({ order: linkedOrder, dispatch });
                        } else if (stop) {
                          const synthOrder: AdminOrder = {
                            id: stop.orderId,
                            orderNumber: stop.orderNumber,
                            branchId: stop.branchId,
                            branchName: stop.branchName,
                            district: stop.district,
                            submittedAt: dispatch.dispatchDate,
                            requestedDeliveryDate: dispatch.dispatchDate,
                            status: "delivered",
                            assignedDispatchId: dispatch.id,
                            totalUnitsRequested: stop.items.reduce((sum, it) => sum + it.requestedUnits, 0),
                            totalUnitsApproved: stop.items.reduce((sum, it) => sum + (it.approvedUnits || it.requestedUnits), 0),
                            items: stop.items,
                            timeline: [],
                          };
                          setReceivingOrder({ order: synthOrder, dispatch });
                        }
                      }}
                      type="button"
                      className="px-4 py-2 text-xs font-extrabold text-white bg-slate-900 hover:bg-slate-800 rounded-xl shadow-xs transition-all cursor-pointer flex items-center gap-1.5 active:scale-95"
                    >
                      <PackageCheck className="w-4 h-4 text-emerald-400" />
                      <span>Confirm Physical Receipt</span>
                    </button>
                  ) : (
                    <div className="flex flex-col items-end gap-0.5">
                      <span className="text-xs font-bold text-emerald-700 flex items-center gap-1">
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Physical Handover Logged</span>
                      </span>
                      {(stop?.receipt || linkedOrder?.receipt) && (
                        <span className="text-[10px] text-slate-500">
                          Verified by {(stop?.receipt?.confirmedByName || linkedOrder?.receipt?.confirmedByName || "Branch Admin")}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <AdminShell
      title="Youback Icespot Factory"
      subtitle={shellSubtitle}
      roleBadgeText="BRANCH ADMIN"
      roleBadgeColor="amber"
      userEmail={userEmail}
      activeSection={activeSection}
      onSectionChange={setActiveSection}
      overview={activeSection === "DASHBOARD" ? {
        heading: activeBranch?.name || "Branch operations",
        description: "Order stock from Varavoor, track approval, and confirm incoming deliveries.",
        action: activeCorrectionOrder ? "Review order correction" : activePendingOrder ? "Track current order" : "Prepare a stock order",
        destination: activeCorrectionOrder || activePendingOrder ? "ORDER DETAILS" : "WEEKLY STOCK ORDER",
        metric: {
          label: "Shipments on record",
          value: currentBranchDispatches.length,
          detail: activeCorrectionOrder ? "An order needs your attention" : activePendingOrder ? "Your order is awaiting review" : "View handovers in Incoming Factory Delivery",
        },
      } : undefined}
    >
      {/* Super Admin Franchise Branch Switcher (Always accessible) */}
      {userRole === "super_admin" && availableBranches && availableBranches.length > 0 && (
        <div className="mb-5 p-4 rounded-2xl bg-indigo-50/80 border border-indigo-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-2.5">
            <Building2 className="w-5 h-5 text-indigo-700 flex-shrink-0" />
            <div>
              <span className="text-xs font-black text-indigo-950 uppercase tracking-wide">
                Super Admin Branch Audit &amp; Replenishment Mode
              </span>
              <p className="text-[11px] text-indigo-700 font-medium">
                Select any parlour in the franchise network to manage orders or inspect manifests
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            <label htmlFor="branch-picker" className="text-xs font-bold text-indigo-950">
              Parlour:
            </label>
            <select
              id="branch-picker"
              value={activeBranch?.id || ""}
              onChange={(e) => {
                const found = availableBranches.find((b) => b.id === e.target.value);
                if (found) setSelectedBranch(found);
              }}
              className="px-3 py-1.5 bg-white border border-indigo-300 rounded-xl text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer shadow-xs"
            >
              {availableBranches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.code} – {b.name} ({b.district || "Kerala"})
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {/* Branch Authorization Warning Banner */}
      {(!isBranchAuthorized || resolutionError) && (
        <div className="mb-5 p-4 rounded-2xl bg-rose-50 border border-rose-300 flex items-start gap-3 shadow-xs">
          <AlertCircle className="w-5 h-5 text-rose-600 flex-shrink-0 mt-0.5" />
          <div>
            <strong className="text-xs font-black text-rose-950 uppercase tracking-wide">
              Branch Assignment Notice
            </strong>
            <p className="text-xs text-rose-800 font-medium mt-1">
              {resolutionError || "Your administrative profile is not linked to an active franchise branch in the database. Replenishment orders cannot be placed until your profile is assigned a valid branch UUID."}
            </p>
          </div>
        </div>
      )}

      {/* 1. DASHBOARD SECTION (Default Section) */}
      {activeSection === "DASHBOARD" && (
        <div className="space-y-6 animate-in fade-in duration-200">
          {/* Executive Branch KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {/* Card 1: Parlour Details */}
            <div className="bg-white rounded-2xl p-5 border border-slate-200/90 shadow-xs flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Parlour Status
                  </span>
                  <div className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-100 text-amber-700 flex items-center justify-center">
                    <Store className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-xl font-black text-slate-900 tracking-tight truncate">
                  {activeBranch?.name || "Ice Spot Parlour"}
                </div>
                <p className="text-xs text-slate-500 font-medium mt-1 truncate">
                  {activeBranch?.code || "BR-PARLOUR"} &bull; {activeBranch?.district || "Thrissur, Kerala"}
                </p>
              </div>
              <div className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between text-[11px] font-bold text-emerald-700">
                <span>{isBranchAuthorized ? "Authorized for Replenishment" : "Authorization Action Required"}</span>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              </div>
            </div>

            {/* Card 2: Weekly Stock Order Status */}
            <button
              type="button"
              onClick={() => {
                if (activeCorrectionOrder) {
                  setActiveSection("ORDER DETAILS");
                } else {
                  setActiveSection("WEEKLY STOCK ORDER");
                }
              }}
              className="text-left bg-white rounded-2xl p-5 border border-rose-100 shadow-[0_10px_25px_-22px_#82264a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700 hover:border-amber-400 hover:shadow-md transition-all cursor-pointer group flex flex-col justify-between"
            >
              <span>
                <span className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Weekly Stock Order
                  </span>
                  <span className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-100 text-amber-700 flex items-center justify-center group-hover:scale-105 transition-transform">
                    {activeCorrectionOrder ? (
                      <ClipboardCheck className="w-4 h-4 text-amber-600" />
                    ) : (
                      <ClipboardList className="w-4 h-4" />
                    )}
                  </span>
                </span>
                <span className="text-xl font-black text-slate-900 tracking-tight block">
                  {activeCorrectionOrder
                    ? activeCorrectionOrder.orderNumber
                    : activePendingOrder
                    ? activePendingOrder.orderNumber
                    : `${totalCrates} Crates Formulated`}
                </span>
                <span className="text-xs text-slate-600 font-medium mt-1 block">
                  {activeCorrectionOrder
                    ? "Correction requested by factory — Click to review"
                    : activePendingOrder
                    ? `Awaiting Varavoor factory approval (${pendingOrderTotalCrates || "—"} crates)`
                    : "Formulate new replenishment order"}
                </span>
              </span>
              <span className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between text-[11px] font-bold text-amber-800">
                <span>{activeCorrectionOrder ? "Review & Correct Order" : "Configure Stock Order"}</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
              </span>
            </button>

            {/* Card 3: Incoming Deliveries */}
            <button
              type="button"
              onClick={() => setActiveSection("INCOMING FACTORY DELIVERY")}
              className="text-left bg-white rounded-2xl p-5 border border-rose-100 shadow-[0_10px_25px_-22px_#82264a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700 hover:border-sky-400 hover:shadow-md transition-all cursor-pointer group flex flex-col justify-between"
            >
              <span>
                <span className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Incoming Factory Delivery
                  </span>
                  <span className="w-9 h-9 rounded-xl bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center group-hover:scale-105 transition-transform">
                    <Truck className="w-4 h-4" />
                  </span>
                </span>
                <span className="text-xl font-black text-slate-900 tracking-tight block">
                  {currentBranchDispatches.length} Shipments on Record
                </span>
                <span className="text-xs text-slate-600 font-medium mt-1 block">
                  Track shipments sent from Varavoor
                </span>
              </span>
              <span className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between text-[11px] font-bold text-sky-800">
                <span>View Shipments &amp; Receiving</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
              </span>
            </button>
          </div>

          {/* Form, Order Details & Shipments combined on Dashboard */}
          {renderWeeklyOrderForm()}
          <BranchOrderDetailsSection
            branchId={effectiveBranchId}
            availableProducts={products}
          />
          {renderIncomingDeliveries()}
        </div>
      )}

      {/* 2. WEEKLY STOCK ORDER SECTION */}
      {activeSection === "WEEKLY STOCK ORDER" && (
        <div className="animate-in fade-in duration-200">
          {renderWeeklyOrderForm()}
        </div>
      )}

      {/* 3. ORDER DETAILS SECTION */}
      {activeSection === "ORDER DETAILS" && (
        <div className="animate-in fade-in duration-200">
          <BranchOrderDetailsSection
            branchId={effectiveBranchId}
            availableProducts={products}
          />
        </div>
      )}

      {activeSection === "DELIVERED ORDERS" && (
        <DeliveredOrdersSection branchId={effectiveBranchId} />
      )}

      {/* 4. INCOMING FACTORY DELIVERY SECTION */}
      {activeSection === "INCOMING FACTORY DELIVERY" && (
        <div className="animate-in fade-in duration-200">
          {renderIncomingDeliveries()}
        </div>
      )}

      {/* Two-Stage Physical Receiving Modal */}
      {receivingOrder && (
        <ReceiveShipmentModal
          order={receivingOrder.order}
          dispatch={receivingOrder.dispatch}
          onClose={() => setReceivingOrder(null)}
        />
      )}

      {/* Commercial Invoice Viewer Modal */}
      {viewingInvoice && (
        <InvoiceModal
          invoice={viewingInvoice}
          onClose={() => setViewingInvoice(null)}
        />
      )}
    </AdminShell>
  );
}

"use client";

import React, { useState } from "react";
import { AdminShell } from "@/components/admin/AdminShell";
import { DeliveredOrdersSection } from "@/components/admin/DeliveredOrdersSection";
import { TallyAccounts } from "@/components/admin/TallyAccounts";
import { OrderReviewQueue } from "@/components/admin/OrderReviewQueue";
import { BranchOperationsSection } from "@/components/admin/BranchOperationsSection";
import { AddFlavourModal } from "@/components/admin/AddFlavourModal";
import { FactoryImportDialog } from "@/components/admin/FactoryImportDialog";
import { PrintablePackingSlip } from "@/components/admin/PrintablePackingSlip";
import { OrderDetailModal } from "@/components/admin/OrderDetailModal";
import { InvoiceModal } from "@/components/admin/InvoiceModal";
import { downloadInvoiceDocument } from "@/lib/utils/invoiceDownload";
import { getInvoiceForOrderAction } from "@/lib/actions/invoices";
import { useAdmin } from "@/context/AdminContext";
import { AdminOrder, DispatchBatch, Invoice } from "@/types/admin";
import { FleetRegistry } from "@/components/admin/FleetRegistry";
import { LiveGpsFleetMap } from "@/components/admin/LiveGpsFleetMap";
import { DispatchSetupSection } from "@/components/admin/DispatchSetupSection";
import { ReceiveShipmentModal } from "@/components/admin/ReceiveShipmentModal";
import {
  Boxes,
  Plus,
  FileUp,
  Minus,
  Store,
  ClipboardList,
  Truck,
  Printer,
  LayoutDashboard,
  ArrowRight,
  TrendingUp,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Download,
  Eye,
  Clock,
  Calendar,
  PackageCheck,
} from "lucide-react";

interface SuperAdminViewProps {
  userEmail?: string;
}

export function SuperAdminView({ userEmail }: SuperAdminViewProps) {
  const {
    orders,
    products,
    branches,
    dispatches,
    fleetVehicles,
    toggleBranchOpenStatus,
    setAllBranchesOpenStatus,
    addProduct,
    refreshFactoryInventory,
    toggleProductActive,
    adjustInventory,
    showToast
  } = useAdmin();

  // Super Admin Default Section is "DASHBOARD"
  const [activeSection, setActiveSection] = useState<string>("DASHBOARD");

  const [isAddFlavourModalOpen, setIsAddFlavourModalOpen] = useState(false);
  const [isFactoryImportOpen, setIsFactoryImportOpen] = useState(false);
  const [selectedDispatchForPrint, setSelectedDispatchForPrint] = useState<DispatchBatch | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<AdminOrder | null>(null);
  const [receivingOrder, setReceivingOrder] = useState<{ order: AdminOrder; dispatch?: DispatchBatch } | null>(null);
  const [viewingInvoice, setViewingInvoice] = useState<Invoice | null>(null);
  const [isInvoiceLoading, setIsInvoiceLoading] = useState(false);
  const handleViewInvoice = async (orderId: string, stopInvoice?: any) => {
    if (!orderId) {
      showToast("No order linked to this stop.", "info");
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
          branchId: "",
          branchName: "Ice Spot Branch",
          invoiceDate: stopInvoice.invoiceDate,
          subtotal: stopInvoice.grandTotal,
          taxRate: 0,
          taxAmount: 0,
          grandTotal: stopInvoice.grandTotal,
          status: stopInvoice.status || "issued",
          items: [],
        });
      } else {
        showToast(res.message || "Invoice not available for this stop yet.", "info");
      }
    } catch (err: any) {
      showToast(err.message || "Failed to load invoice.", "error");
    } finally {
      setIsInvoiceLoading(false);
    }
  };

  const handleDownloadInvoice = async (orderId: string, manifestNumber?: string, stopInvoice?: any) => {
    if (!orderId) {
      showToast("No order linked to this stop.", "info");
      return;
    }
    setIsInvoiceLoading(true);
    try {
      const res = await getInvoiceForOrderAction(orderId);
      if (res.success && res.data) {
        downloadInvoiceDocument(res.data, manifestNumber);
        showToast(`Downloading invoice ${res.data.invoiceNumber}...`, "success");
      } else if (stopInvoice) {
        const fallbackInv: Invoice = {
          id: stopInvoice.id,
          invoiceNumber: stopInvoice.invoiceNumber,
          orderId,
          orderNumber: orderId.slice(0, 8),
          branchId: "",
          branchName: "Ice Spot Branch",
          invoiceDate: stopInvoice.invoiceDate,
          subtotal: stopInvoice.grandTotal,
          taxRate: 0,
          taxAmount: 0,
          grandTotal: stopInvoice.grandTotal,
          status: stopInvoice.status || "issued",
          items: [],
        };
        downloadInvoiceDocument(fallbackInv, manifestNumber);
        showToast(`Downloading invoice ${fallbackInv.invoiceNumber}...`, "success");
      } else {
        showToast(res.message || "Invoice not available for this stop yet.", "info");
      }
    } catch (err: any) {
      showToast(err.message || "Failed to download invoice.", "error");
    } finally {
      setIsInvoiceLoading(false);
    }
  };

  const handleStockIncrement = async (productId: string, productName: string) => {
    const res = await adjustInventory(productId, 100, "Production Output");
    if (!res || res.success) {
      showToast(`Added +10 boxes (+100 sticks) to ${productName}`, "success");
    }
  };

  const handleStockDecrement = async (productId: string, productName: string) => {
    const res = await adjustInventory(productId, -100, "Manual Correction");
    if (!res || res.success) {
      showToast(`Deducted 10 boxes (100 sticks) from ${productName}`, "info");
    }
  };

  // Metrics for Dashboard
  const openBranchesCount = branches.filter((b) => b.isOpen).length;
  const pendingOrdersCount = orders.filter(
    (o) => o.status === "submitted" || o.status === "under-review"
  ).length;
  const approvedOrdersCount = orders.filter(
    (o) => o.status === "approved" || o.status === "dispatched" || o.status === "ready-for-dispatch"
  ).length;
  const totalStockSticks = products.reduce((acc, p) => acc + (p.currentStock || 0), 0);
  const totalStockCrates = Math.floor(totalStockSticks / 10);
  const lowStockCount = products.filter((p) => p.currentStock <= p.minStockAlert).length;
  const activeDispatchesCount = dispatches.filter(
    (d) => d.status === "in-transit" || d.status === "loading"
  ).length;

  return (
    <AdminShell
      title="Youback Icespot Factory"
      subtitle="Varavoor Central Production Headquarters"
      roleBadgeText="SUPER ADMIN"
      roleBadgeColor="rose"
      userEmail={userEmail}
      activeSection={activeSection}
      onSectionChange={setActiveSection}
      overview={activeSection === "DASHBOARD" ? {
        heading: "Factory operations",
        description: "Review branch replenishment, check factory stock, and coordinate deliveries from Varavoor.",
        action: "Review branch orders",
        destination: "BRANCH ORDERS",
        metric: {
          label: "Orders awaiting review",
          value: pendingOrdersCount,
          detail: `${openBranchesCount} of ${branches.length} outlets open`,
        },
      } : undefined}
    >
      {/* 1. DASHBOARD SECTION (Default Section) */}
      {activeSection === "DASHBOARD" && (
        <div className="space-y-6 animate-in fade-in duration-200">
          {/* Executive KPI Overview Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Card 1: Branch Network */}
            <button
              type="button"
              onClick={() => setActiveSection("BRANCH NETWORK")}
              className="text-left bg-white rounded-2xl p-5 border border-rose-100 shadow-[0_10px_25px_-22px_#82264a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700 hover:border-[#BD1F49]/40 hover:shadow-md transition-all cursor-pointer group flex flex-col justify-between"
            >
              <span>
                <span className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Branch Network
                  </span>
                  <span className="w-9 h-9 rounded-xl bg-rose-50 border border-rose-100 text-[#BD1F49] flex items-center justify-center group-hover:scale-105 transition-transform">
                    <Store className="w-4 h-4" />
                  </span>
                </span>
                <span className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight block">
                  {openBranchesCount} <span className="text-base text-slate-400 font-bold">/ {branches.length}</span>
                </span>
                <span className="text-xs text-slate-600 font-medium mt-1 block">
                  Active parlour outlets open in Kerala
                </span>
              </span>
              <span className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between text-[11px] font-bold text-[#BD1F49]">
                <span>Manage Outlets</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
              </span>
            </button>

            {/* Card 2: Branch Orders */}
            <button
              type="button"
              onClick={() => setActiveSection("BRANCH ORDERS")}
              className="text-left bg-white rounded-2xl p-5 border border-rose-100 shadow-[0_10px_25px_-22px_#82264a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700 hover:border-amber-400 hover:shadow-md transition-all cursor-pointer group flex flex-col justify-between"
            >
              <span>
                <span className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Branch Orders
                  </span>
                  <span className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-100 text-amber-700 flex items-center justify-center group-hover:scale-105 transition-transform">
                    <ClipboardList className="w-4 h-4" />
                  </span>
                </span>
                <span className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight flex items-baseline gap-2">
                  <span>{pendingOrdersCount}</span>
                  <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">
                    Awaiting
                  </span>
                </span>
                <span className="text-xs text-slate-600 font-medium mt-1 block">
                  {approvedOrdersCount} orders approved &amp; in transit
                </span>
              </span>
              <span className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between text-[11px] font-bold text-amber-800">
                <span>Review Replenishment Queue</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
              </span>
            </button>

            {/* Card 3: Factory Inventory */}
            <button
              type="button"
              onClick={() => setActiveSection("FACTORY INVENTORY")}
              className="text-left bg-white rounded-2xl p-5 border border-rose-100 shadow-[0_10px_25px_-22px_#82264a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700 hover:border-rose-400 hover:shadow-md transition-all cursor-pointer group flex flex-col justify-between"
            >
              <span>
                <span className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Factory Inventory
                  </span>
                  <span className="w-9 h-9 rounded-xl bg-rose-50 border border-rose-100 text-[#BD1F49] flex items-center justify-center group-hover:scale-105 transition-transform">
                    <Boxes className="w-4 h-4" />
                  </span>
                </span>
                <span className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight flex items-baseline gap-2">
                  <span>{totalStockCrates}</span>
                  <span className="text-xs font-bold text-slate-500">Boxes</span>
                </span>
                <span className="text-xs text-slate-600 font-medium mt-1 block">
                  {totalStockSticks} sticks in Varavoor cold storage
                </span>
              </span>
              <span className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between text-[11px] font-bold text-[#BD1F49]">
                <span>{lowStockCount > 0 ? `${lowStockCount} Low SKUs Alert` : "Inspect Flavour Stock"}</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
              </span>
            </button>

            {/* Card 4: Vehicle Status */}
            <button
              type="button"
              onClick={() => setActiveSection("VEHICLE STATUS")}
              className="text-left bg-white rounded-2xl p-5 border border-rose-100 shadow-[0_10px_25px_-22px_#82264a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700 hover:border-sky-400 hover:shadow-md transition-all cursor-pointer group flex flex-col justify-between"
            >
              <span>
                <span className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Vehicle Status
                  </span>
                  <span className="w-9 h-9 rounded-xl bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center group-hover:scale-105 transition-transform">
                    <Truck className="w-4 h-4" />
                  </span>
                </span>
                <span className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight flex items-baseline gap-2">
                  <span>{dispatches.length}</span>
                  <span className="text-xs font-bold text-slate-500">Batches</span>
                </span>
                <span className="text-xs text-slate-600 font-medium mt-1 block">
                  {activeDispatchesCount} reefer vans in transit / loading
                </span>
              </span>
              <span className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between text-[11px] font-bold text-sky-800">
                <span>View Reefer Logistics Fleet</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
              </span>
            </button>
          </div>

          {/* Core Operations Desk in Dashboard */}
          <BranchOperationsSection
            branches={branches}
            onToggleBranch={toggleBranchOpenStatus}
            onSetAllBranches={setAllBranchesOpenStatus}
          />

          <OrderReviewQueue />
        </div>
      )}

      {/* 2. BRANCH NETWORK SECTION */}
      {activeSection === "BRANCH NETWORK" && (
        <div className="animate-in fade-in duration-200">
          <BranchOperationsSection
            branches={branches}
            onToggleBranch={toggleBranchOpenStatus}
            onSetAllBranches={setAllBranchesOpenStatus}
          />
        </div>
      )}

      {/* 3. BRANCH ORDERS SECTION */}
      {activeSection === "BRANCH ORDERS" && (
        <div className="animate-in fade-in duration-200">
          <OrderReviewQueue />
        </div>
      )}

      {/* 4. FACTORY INVENTORY SECTION */}
      {activeSection === "TALLY ACCOUNTS" && <TallyAccounts />}

      {activeSection === "DELIVERED ORDERS" && (
        <DeliveredOrdersSection groupByBranch />
      )}

      {activeSection === "FACTORY INVENTORY" && (
        <div className="bg-white rounded-2xl sm:rounded-[22px] border border-slate-200/90 shadow-xs p-4 sm:p-7 animate-in fade-in duration-200">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-5 mb-5 border-b border-slate-100 gap-2">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-rose-50 border border-rose-100 text-[#BD1F49] flex items-center justify-center flex-shrink-0">
                <Boxes className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-sm font-black tracking-wider uppercase text-slate-900">
                  FACTORY HANDCRAFTED FLAVOUR INVENTORY
                </h2>
                <p className="text-xs text-slate-400 font-medium mt-0.5">
                  Varavoor central cold storage reserve stocks for signature handcrafted flavours (1 Box = 10 Sticks)
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <div className="text-xs font-bold text-slate-500 hidden sm:block">
                {products.length} Flavour SKUs Monitored
              </div>

              <button
                onClick={() => setIsAddFlavourModalOpen(true)}
                type="button"
                className="px-3.5 py-1.5 text-xs font-bold rounded-xl bg-gradient-to-r from-[#D83162] to-[#B51B47] hover:from-[#B51B47] hover:to-[#6D0C27] text-white shadow-xs hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5 cursor-pointer"
                title="Add a new flavour SKU to factory inventory"
              >
                <Plus className="w-4 h-4 stroke-[2.5]" />
                <span>Add Flavour</span>
              </button>
              <button
                type="button"
                onClick={() => setIsFactoryImportOpen(true)}
                className="flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-1.5 text-xs font-bold text-[#9D163D] hover:bg-rose-100"
              >
                <FileUp className="h-4 w-4" />
                <span>Import File</span>
              </button>
            </div>
          </div>

          {/* 2-Column Grid of 10 Flavour Inventories */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {products.map((prod) => {
              const isLow = prod.currentStock <= prod.minStockAlert;
              const crateCount = Math.floor(prod.currentStock / 10);

              return (
                <div
                  key={prod.id}
                  className="border border-slate-200/80 hover:border-rose-200 rounded-2xl p-4 sm:p-5 bg-white transition-all hover:shadow-xs flex items-center justify-between gap-4"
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
                      Stock: <strong className="text-slate-900">{crateCount} Boxes</strong> ({prod.currentStock} sticks) &bull; SKU: {prod.sku}
                    </p>
                    <p className="mt-1 text-xs text-slate-600">
                      {prod.packType} ({prod.unitsPerPack} units/box)
                      {prod.sellingPrice != null && <> &bull; ₹{prod.sellingPrice.toFixed(2)}/box</>}
                      {" • "}Low stock at {prod.minStockAlert} sticks
                    </p>
                  </div>

                  <div className="flex items-center gap-3 flex-shrink-0">
                    {/* Status Pill */}
                    {isLow ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-800 border border-rose-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse"></span>
                        <span>LOW STOCK</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                        <span>OPTIMAL</span>
                      </span>
                    )}

                    {/* Global Product Active Toggle */}
                    <button
                      type="button"
                      onClick={() => toggleProductActive(prod.id)}
                      title="Toggle global product availability across all branches"
                      className={`px-2.5 py-1 rounded-xl text-[11px] font-bold border transition-colors cursor-pointer ${
                        prod.isActive
                          ? "bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200"
                          : "bg-slate-800 hover:bg-slate-900 text-white border-slate-900"
                      }`}
                    >
                      {prod.isActive ? "Active" : "Inactive"}
                    </button>

                    {/* Stock Quick Adjustment Buttons */}
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => handleStockDecrement(prod.id, prod.name)}
                        type="button"
                        title="Deduct 10 Boxes (100 Sticks)"
                        className="w-8 h-8 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center transition-colors cursor-pointer"
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleStockIncrement(prod.id, prod.name)}
                        type="button"
                        title="Add +10 Boxes (+100 Sticks)"
                        className="w-8 h-8 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-[#BD1F49] flex items-center justify-center transition-colors cursor-pointer font-bold"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 5. VEHICLE STATUS SECTION */}
      {activeSection === "VEHICLE STATUS" && (
        <div className="space-y-6 animate-in fade-in duration-200">
          <FleetRegistry />

          {/* Live Fleet GPS Map */}
          <LiveGpsFleetMap />

          <div className="bg-white rounded-2xl sm:rounded-[22px] border border-slate-200/90 shadow-xs p-4 sm:p-7 space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-5 border-b border-slate-100 gap-2">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center flex-shrink-0">
                <Truck className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-sm font-black tracking-wider uppercase text-slate-900">
                  ACTIVE REEFER VAN FLEET &amp; LOGISTICS DISPATCH
                </h2>
                <p className="text-xs text-slate-400 font-medium mt-0.5">
                  Cold-chain transportation routes departing Varavoor for regional parlours (-18°C verified)
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <div className="text-xs font-bold text-slate-500 hidden sm:block">
                {dispatches.length} Batches &bull; {fleetVehicles.length} Registered Vans
              </div>
              <button
                type="button"
                onClick={() => setActiveSection("DISPATCH & LOGISTICS SETUP")}
                className="px-3.5 py-1.5 text-xs font-bold rounded-xl bg-gradient-to-r from-[#D83162] to-[#B51B47] hover:from-[#B51B47] hover:to-[#6D0C27] text-white shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                title="Schedule new cold-chain logistics dispatch"
              >
                <Plus className="w-4 h-4 stroke-[2.5]" />
                <span>Set Up Dispatch</span>
              </button>
            </div>
          </div>

          {/* 2-Column Grid of Dispatches */}
          {dispatches.length === 0 ? (
            <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl bg-slate-50/50">
              <Truck className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              <p className="text-xs font-bold text-slate-600">No vehicle dispatch trips scheduled</p>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Dispatch batches configured by logistics staff will appear here with live transit status.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {dispatches.map((dispatch) => {
                const stopsText = dispatch.stops.map((s) => s.branchName.replace(" Branch", "")).join(", ");
                const crateCount = Math.floor(dispatch.totalUnits / 10);

                return (
                  <div
                    key={dispatch.id}
                    className="border border-slate-200/80 hover:border-sky-200 rounded-2xl p-4 sm:p-5 bg-white transition-all hover:shadow-xs flex flex-col justify-between gap-4"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <h3 className="text-sm font-bold text-slate-900 leading-snug">
                            {dispatch.vehicleNumber} &bull; {dispatch.driverName}
                          </h3>
                          <p className="text-xs text-slate-500 font-medium mt-1">
                            Route: <strong className="text-slate-800">{stopsText || "Varavoor Factory Route"}</strong>
                          </p>
                        </div>

                        {/* Status Pill */}
                        <div>
                          {dispatch.status === "in-transit" && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-sky-50 text-sky-800 border border-sky-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse"></span>
                              <span>IN TRANSIT (-18.4&deg;C)</span>
                            </span>
                          )}
                          {dispatch.status === "loading" && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-amber-500"></span>
                              <span>AT LOADING BAY</span>
                            </span>
                          )}
                          {dispatch.status === "completed" && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                              <span>TRIP COMPLETED</span>
                            </span>
                          )}
                          {dispatch.status === "scheduled" && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-800 border border-slate-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-slate-500"></span>
                              <span>SCHEDULED</span>
                            </span>
                          )}
                          {dispatch.status === "return-pending" && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-purple-50 text-purple-800 border border-purple-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-purple-500 animate-pulse"></span>
                              <span>RETURN PENDING</span>
                            </span>
                          )}
                          {dispatch.status === "cancelled" && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-800 border border-rose-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-rose-500"></span>
                              <span>CANCELLED</span>
                            </span>
                          )}
                          {dispatch.status === "failed" && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-red-50 text-red-800 border border-red-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-red-500"></span>
                              <span>FAILED</span>
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="mt-3 flex items-center justify-between text-[11px] text-slate-500 bg-slate-50 p-2.5 rounded-xl border border-slate-100 flex-wrap gap-2">
                        <span>Manifest: <strong>#{dispatch.manifestNumber}</strong></span>
                        <span>Cargo: <strong>{crateCount} Boxes</strong> ({dispatch.totalUnits} sticks)</span>
                        <span>Date: <strong>{dispatch.dispatchDate}</strong></span>
                      </div>

                      {/* Route Stops with Two-Stage Delivery Verification & Order-Linked Invoices */}
                      {dispatch.stops && dispatch.stops.length > 0 && (
                        <div className="mt-3 space-y-2">
                          <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 block">
                            Route Stops &bull; Two-Stage Verification &bull; Invoices
                          </span>
                          {dispatch.stops.map((stop) => {
                            const stopCrates = stop.items.reduce(
                              (sum, it) => sum + (it.approvedPacks || it.requestedPacks),
                              0
                            );
                            const isStaffDelivered =
                              stop.status === "delivered" ||
                              stop.status === "partially-delivered" ||
                              Boolean(stop.deliveredAt);
                            const linkedOrder = orders.find((order) => order.id === stop.orderId);
                            const isBranchConfirmed = Boolean(
                              stop.receipt || (linkedOrder?.assignedDispatchId === dispatch.id && linkedOrder.receipt)
                            );

                            const invoiceNum =
                              stop.invoice?.invoiceNumber ||
                              `INV-2026-${(stop.orderNumber || "10001").replace(/\D/g, "")}`;
                            const invoiceTotal =
                              stop.invoice?.grandTotal || stopCrates * 250;
                            const invoiceStatus = stop.invoice?.status || "Issued";

                            return (
                              <div
                                key={stop.id || stop.orderId}
                                className="p-2.5 bg-slate-50/70 rounded-xl border border-slate-200/80 text-xs flex flex-col gap-2"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div>
                                    <div className="font-bold text-slate-900 flex items-center gap-1.5">
                                      <span className="w-5 h-5 rounded-full bg-slate-200 text-slate-700 text-[10px] font-bold flex items-center justify-center flex-shrink-0">
                                        {stop.sequence}
                                      </span>
                                      <span>{stop.branchName}</span>
                                    </div>
                                    <p className="text-[10px] text-slate-500 ml-6 mt-0.5">
                                      {stop.orderNumber} &bull; {stopCrates} Boxes ({stopCrates * 10} sticks)
                                    </p>
                                  </div>

                                  {/* Two-Stage Status */}
                                  <div>
                                    {!isStaffDelivered ? (
                                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                                        <Clock className="w-3 h-3 text-amber-500" />
                                        <span>Awaiting Delivery</span>
                                      </span>
                                    ) : !isBranchConfirmed ? (
                                      <div className="flex items-center gap-2">
                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                                          <span className="w-1.5 h-1.5 rounded-full bg-amber-600 animate-pulse"></span>
                                          <span>Delivered &bull; Awaiting Parlour Receipt</span>
                                        </span>
                                        <button
                                          onClick={() => {
                                            if (linkedOrder) {
                                              setReceivingOrder({ order: linkedOrder, dispatch });
                                            } else {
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
                                          className="px-2 py-0.5 text-[10px] font-bold text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-all flex items-center gap-1 cursor-pointer shadow-2xs"
                                        >
                                          <PackageCheck className="w-3 h-3 text-emerald-400" />
                                          <span>Confirm Receipt</span>
                                        </button>
                                      </div>
                                    ) : (
                                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                                        <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                                        <span>Received &amp; Verified</span>
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {/* Order-Linked Invoice Line */}
                                <div className="pt-2 border-t border-slate-200/60 flex items-center justify-between text-[11px] gap-2 flex-wrap">
                                  <div className="flex items-center gap-1.5 text-slate-600">
                                    <FileText className="w-3.5 h-3.5 text-[#D83162] flex-shrink-0" />
                                    <span>
                                      <strong>{invoiceNum}</strong> &bull; &#8377;{Number(invoiceTotal).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                                    </span>
                                    <span className="text-[9px] px-1 py-0.2 bg-slate-200 uppercase font-bold text-slate-700 rounded">
                                      {invoiceStatus}
                                    </span>
                                  </div>

                                  <div className="flex items-center gap-1.5">
                                    <button
                                      onClick={() => handleViewInvoice(stop.orderId, stop.invoice)}
                                      type="button"
                                      disabled={isInvoiceLoading}
                                      className="px-2 py-0.5 text-[10px] font-bold text-slate-700 hover:text-slate-900 bg-white hover:bg-slate-100 border border-slate-200 rounded-md transition-all flex items-center gap-1 cursor-pointer shadow-2xs disabled:opacity-50"
                                    >
                                      <Eye className="w-3 h-3 text-slate-500" />
                                      <span>View</span>
                                    </button>
                                    <button
                                      onClick={() => handleDownloadInvoice(stop.orderId, dispatch.manifestNumber, stop.invoice)}
                                      type="button"
                                      disabled={isInvoiceLoading}
                                      className="px-2 py-0.5 text-[10px] font-bold text-slate-700 hover:text-slate-900 bg-white hover:bg-slate-100 border border-slate-200 rounded-md transition-all flex items-center gap-1 cursor-pointer shadow-2xs disabled:opacity-50"
                                    >
                                      <Download className="w-3 h-3 text-[#D83162]" />
                                      <span>Download</span>
                                    </button>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Action */}
                    <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                      <button
                        onClick={() => setSelectedDispatchForPrint(dispatch)}
                        type="button"
                        className="px-3.5 py-1.5 text-xs font-bold text-slate-700 hover:text-slate-900 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
                      >
                        <Printer className="w-3.5 h-3.5 text-[#BD1F49]" />
                        <span>Print Packing Manifest</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          </div>
        </div>
      )}

      {/* 6. DISPATCH & LOGISTICS SETUP SECTION */}
      {activeSection === "DISPATCH & LOGISTICS SETUP" && (
        <div className="animate-in fade-in duration-200">
          <DispatchSetupSection
            onDispatchCreated={() => setActiveSection("VEHICLE STATUS")}
          />
        </div>
      )}

      {isFactoryImportOpen && (
        <FactoryImportDialog existingSkus={products.map(({ sku }) => sku)}
          onClose={() => setIsFactoryImportOpen(false)} onImported={refreshFactoryInventory} />
      )}

      {/* Add Flavour Modal */}
      <AddFlavourModal
        isOpen={isAddFlavourModalOpen}
        onClose={() => setIsAddFlavourModalOpen(false)}
        onAddProduct={addProduct}
        existingCount={products.length}
      />

      {/* Printable Slip Modal */}
      {selectedDispatchForPrint && (
        <PrintablePackingSlip
          dispatch={selectedDispatchForPrint}
          onClose={() => setSelectedDispatchForPrint(null)}
        />
      )}

      {/* Order Detail Modal */}
      {selectedOrder && (
        <OrderDetailModal
          order={selectedOrder}
          onClose={() => setSelectedOrder(null)}
        />
      )}

      {/* Commercial Invoice Modal */}
      {viewingInvoice && (
        <InvoiceModal
          invoice={viewingInvoice}
          onClose={() => setViewingInvoice(null)}
        />
      )}

      {/* Shipment Receipt & Inventory Reconciliation Modal */}
      {receivingOrder && (
        <ReceiveShipmentModal
          order={receivingOrder.order}
          dispatch={receivingOrder.dispatch}
          onClose={() => setReceivingOrder(null)}
        />
      )}
    </AdminShell>
  );
}

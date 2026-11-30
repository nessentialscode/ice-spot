"use client";

import React, { useState, useMemo } from "react";
import {
  Truck,
  Boxes,
  Calendar,
  Clock,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  ShieldAlert,
  UserCheck,
  Package,
  Layers,
  ChevronDown,
  Info,
  Check,
} from "lucide-react";
import { useAdmin } from "@/context/AdminContext";
import { AdminOrder, FleetVehicle, OrderItem } from "@/types/admin";
import { getItemCrates, getItemSticks, STICKS_PER_CRATE } from "@/lib/actions/dispatch-helpers";

interface DispatchSetupSectionProps {
  onDispatchCreated?: (dispatchId: string, manifestNumber: string) => void;
}

export function DispatchSetupSection({ onDispatchCreated }: DispatchSetupSectionProps) {
  const {
    orders,
    products,
    branches,
    fleetVehicles,
    dispatches,
    createDispatchBatch,
    showToast,
  } = useAdmin();

  // Selected Order IDs for this dispatch batch
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [selectedVehicleNumber, setSelectedVehicleNumber] = useState<string>("");
  const [selectedDriverName, setSelectedDriverName] = useState<string>("");
  const [selectedDriverPhone, setSelectedDriverPhone] = useState<string>("+91 94470 12345");
  const [departureTime, setDepartureTime] = useState<string>("07:30 AM");
  const [loadingBay, setLoadingBay] = useState<string>("Bay 2 (Cold Reefer)");
  const [dispatchNotes, setDispatchNotes] = useState<string>("");

  // Priority Override State
  const [isPriorityOverridden, setIsPriorityOverridden] = useState<boolean>(false);
  const [priorityOverrideReason, setPriorityOverrideReason] = useState<string>("");

  // Confirmation Modal State
  const [isConfirmationOpen, setIsConfirmationOpen] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Active Dispatches (for vehicle availability check)
  const activeDispatchVehicleNumbers = useMemo(() => {
    return new Set(
      dispatches
        .filter((d) => d.status === "in-transit" || d.status === "loading" || d.status === "scheduled")
        .map((d) => d.vehicleNumber.trim().toUpperCase())
    );
  }, [dispatches]);

  // Available Fleet Vehicles (vehicles returned to factory / not in active transit)
  const availableVehicles = useMemo(() => {
    return fleetVehicles.filter(
      (v) => !activeDispatchVehicleNumbers.has(v.registrationNumber.trim().toUpperCase())
    );
  }, [fleetVehicles, activeDispatchVehicleNumbers]);

  // Set default vehicle when available
  React.useEffect(() => {
    if (!selectedVehicleNumber && availableVehicles.length > 0) {
      setSelectedVehicleNumber(availableVehicles[0].registrationNumber);
    }
    if (!selectedDriverName) {
      setSelectedDriverName("Shafeeq Varavoor");
    }
  }, [availableVehicles, selectedVehicleNumber, selectedDriverName]);

  // 1. FILTER & SORT ELIGIBLE APPROVED ORDERS IN STRICT PRIORITY ORDER
  // Priority rule: Earliest requested delivery date first, earliest submission timestamp as tie-breaker
  const eligibleOrders = useMemo(() => {
    const unassigned = orders.filter((o) => {
      const isApproved =
        o.status === "approved" ||
        o.status === "preparation" ||
        o.status === "ready-for-dispatch";

      // Check if attached to active dispatch
      const isAlreadyDispatched = Boolean(o.assignedDispatchId) || dispatches.some(
        (d) =>
          (d.status === "in-transit" || d.status === "loading" || d.status === "scheduled") &&
          d.stops.some((s) => s.orderId === o.id)
      );

      return isApproved && !isAlreadyDispatched;
    });

    // Sort strictly: 1. requestedDeliveryDate (asc), 2. createdAt / orderNumber (asc)
    return unassigned.sort((a, b) => {
      const dateA = a.requestedDeliveryDate ? new Date(a.requestedDeliveryDate).getTime() : Infinity;
      const dateB = b.requestedDeliveryDate ? new Date(b.requestedDeliveryDate).getTime() : Infinity;
      if (dateA !== dateB) return dateA - dateB;

      const rawA = a.createdAt || a.submittedAt;
      const rawB = b.createdAt || b.submittedAt;
      const timeA = rawA ? new Date(rawA).getTime() : 0;
      const timeB = rawB ? new Date(rawB).getTime() : 0;
      return timeA - timeB;
    });
  }, [orders, dispatches]);

  // 2. CALCULATE FACTORY INVENTORY SEPARATION:
  // - Physical On-Hand
  // - Dispatched Reserved (locked in active dispatches)
  // - Pending Commitments (sum of approved quantities for higher/equal priority approved orders)
  // - Net Available Stock = Physical - Dispatched Reserved - Pending Commitments
  const stockPositionMap = useMemo(() => {
    const map = new Map<
      string,
      {
        productName: string;
        sku: string;
        physicalSticks: number;
        physicalCrates: number;
        dispatchedReservedSticks: number;
        dispatchedReservedCrates: number;
        pendingCommitmentsSticks: number;
        pendingCommitmentsCrates: number;
        availableSticks: number;
        availableCrates: number;
      }
    >();

    // Dispatched reserved from active dispatches
    const activeReservedSticksMap = new Map<string, number>();
    dispatches
      .filter((d) => d.status === "in-transit" || d.status === "loading" || d.status === "scheduled")
      .forEach((d) => {
        d.stops.forEach((s) => {
          s.items?.forEach((it) => {
            const pId = it.productId;
            if (pId) {
              const sticks = getItemSticks(it);
              activeReservedSticksMap.set(pId, (activeReservedSticksMap.get(pId) || 0) + sticks);
            }
          });
        });
      });

    // Pending commitments from all unassigned approved orders
    const pendingCommitmentsSticksMap = new Map<string, number>();
    eligibleOrders.forEach((ord) => {
      ord.items?.forEach((it) => {
        const pId = it.productId;
        if (pId) {
          const sticks = getItemSticks(it);
          pendingCommitmentsSticksMap.set(pId, (pendingCommitmentsSticksMap.get(pId) || 0) + sticks);
        }
      });
    });

    products.forEach((p) => {
      const physicalSticks = p.currentStock || 0;
      const physicalCrates = Math.floor(physicalSticks / STICKS_PER_CRATE);

      const dispatchedReservedSticks = activeReservedSticksMap.get(p.id) || 0;
      const dispatchedReservedCrates = Math.ceil(dispatchedReservedSticks / STICKS_PER_CRATE);

      const pendingCommitmentsSticks = pendingCommitmentsSticksMap.get(p.id) || 0;
      const pendingCommitmentsCrates = Math.ceil(pendingCommitmentsSticks / STICKS_PER_CRATE);

      const availableSticks = Math.max(0, physicalSticks - dispatchedReservedSticks);
      const availableCrates = Math.floor(availableSticks / STICKS_PER_CRATE);

      map.set(p.id, {
        productName: p.name,
        sku: p.sku,
        physicalSticks,
        physicalCrates,
        dispatchedReservedSticks,
        dispatchedReservedCrates,
        pendingCommitmentsSticks,
        pendingCommitmentsCrates,
        availableSticks,
        availableCrates,
      });
    });

    return map;
  }, [products, dispatches, eligibleOrders]);

  // Selected Orders calculation
  const selectedOrders = useMemo(() => {
    return eligibleOrders.filter((o) => selectedOrderIds.includes(o.id));
  }, [eligibleOrders, selectedOrderIds]);

  // Cargo Required for Selected Orders
  const selectedCargoRequirements = useMemo(() => {
    const cargoMap = new Map<
      string,
      {
        productId: string;
        productName: string;
        sku: string;
        crates: number;
        sticks: number;
        availableCrates: number;
        isShortage: boolean;
      }
    >();

    selectedOrders.forEach((ord) => {
      ord.items?.forEach((it) => {
        if (!it.productId) return;
        const crates = getItemCrates(it);
        const sticks = getItemSticks(it);
        const existing = cargoMap.get(it.productId);
        const stockPos = stockPositionMap.get(it.productId);
        const availCrates = stockPos ? stockPos.availableCrates : 0;

        if (existing) {
          existing.crates += crates;
          existing.sticks += sticks;
          existing.isShortage = existing.crates > availCrates;
        } else {
          cargoMap.set(it.productId, {
            productId: it.productId,
            productName: it.productName,
            sku: it.sku || "",
            crates,
            sticks,
            availableCrates: availCrates,
            isShortage: crates > availCrates,
          });
        }
      });
    });

    return Array.from(cargoMap.values());
  }, [selectedOrders, stockPositionMap]);

  const totalSelectedCrates = selectedCargoRequirements.reduce((sum, c) => sum + c.crates, 0);
  const totalSelectedSticks = selectedCargoRequirements.reduce((sum, c) => sum + c.sticks, 0);
  const hasStockShortage = selectedCargoRequirements.some((c) => c.isShortage);

  // 3. PRIORITY VIOLATION DETECTION (Rule 11)
  // Check if any selected order is lower-priority than an unselected order competing for the same stock
  const priorityViolation = useMemo(() => {
    if (selectedOrderIds.length === 0) return null;

    // Find the lowest priority index among selected orders
    let highestSelectedIndex = -1;
    selectedOrders.forEach((so) => {
      const idx = eligibleOrders.findIndex((eo) => eo.id === so.id);
      if (idx > highestSelectedIndex) highestSelectedIndex = idx;
    });

    // Check if any earlier index order in eligibleOrders was skipped
    for (let i = 0; i < highestSelectedIndex; i++) {
      const skippedOrder = eligibleOrders[i];
      if (!selectedOrderIds.includes(skippedOrder.id)) {
        return {
          skippedOrderNumber: skippedOrder.orderNumber,
          skippedBranchName: skippedOrder.branchName,
          skippedDate: skippedOrder.requestedDeliveryDate || "Earliest",
        };
      }
    }

    return null;
  }, [selectedOrderIds, selectedOrders, eligibleOrders]);

  const toggleOrderSelection = (orderId: string) => {
    setErrorMessage(null);
    setSelectedOrderIds((prev) =>
      prev.includes(orderId) ? prev.filter((id) => id !== orderId) : [...prev, orderId]
    );
  };

  const handleSelectAllInPriorityOrder = () => {
    setErrorMessage(null);
    if (selectedOrderIds.length === eligibleOrders.length) {
      setSelectedOrderIds([]);
    } else {
      setSelectedOrderIds(eligibleOrders.map((o) => o.id));
    }
  };

  // Open Pre-Dispatch Confirmation Screen
  const handleProceedToConfirmation = () => {
    setErrorMessage(null);
    if (selectedOrderIds.length === 0) {
      setErrorMessage("Please select at least one approved order to dispatch.");
      return;
    }
    if (!selectedVehicleNumber.trim()) {
      setErrorMessage("Please select or assign a delivery vehicle.");
      return;
    }
    if (!selectedDriverName.trim()) {
      setErrorMessage("Please assign a verified delivery driver.");
      return;
    }
    if (hasStockShortage) {
      setErrorMessage("Cannot dispatch: Factory stock is insufficient for the selected quantities.");
      return;
    }
    if (priorityViolation && !isPriorityOverridden) {
      setErrorMessage(
        `Priority queue violation: Higher-priority order #${priorityViolation.skippedOrderNumber} (${priorityViolation.skippedBranchName}) is queued ahead. Provide a priority override reason to proceed.`
      );
      return;
    }
    if (priorityViolation && isPriorityOverridden && priorityOverrideReason.trim().length < 5) {
      setErrorMessage("Priority override requires a mandatory audit reason (minimum 5 characters).");
      return;
    }

    setIsConfirmationOpen(true);
  };

  // Final Dispatch Creation Execution (Super Admin only)
  const handleConfirmAndAuthorizeDispatch = async () => {
    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      // Build order allocations
      const orderAllocations: { orderId: string; productId: string; quantityLoaded: number }[] = [];
      selectedOrders.forEach((ord) => {
        ord.items?.forEach((it) => {
          if (it.productId && getItemCrates(it) > 0) {
            orderAllocations.push({
              orderId: ord.id,
              productId: it.productId,
              quantityLoaded: getItemCrates(it),
            });
          }
        });
      });

      // Aggregate cargo items
      const items = selectedCargoRequirements.map((c) => ({
        productId: c.productId,
        quantityLoaded: c.crates,
      }));

      const res = await createDispatchBatch({
        vehicleNumber: selectedVehicleNumber.trim().toUpperCase(),
        driverId: "drv-01",
        driverName: selectedDriverName.trim(),
        orderIds: selectedOrderIds,
        notes: dispatchNotes.trim() || undefined,
        departureTime: departureTime || undefined,
        items,
        orderAllocations,
        priorityOverride: Boolean(priorityViolation && isPriorityOverridden),
        overrideReason: priorityViolation && isPriorityOverridden ? priorityOverrideReason.trim() : undefined,
      });

      if (typeof res === "object" && res.success) {
        showToast(
          `Dispatch ${res.manifestNumber || "Manifest"} successfully created! Factory stock reserved.`,
          "success"
        );
        setIsConfirmationOpen(false);
        setSelectedOrderIds([]);
        setIsPriorityOverridden(false);
        setPriorityOverrideReason("");
        if (onDispatchCreated && res.dispatchId && res.manifestNumber) {
          onDispatchCreated(res.dispatchId, res.manifestNumber);
        }
      } else {
        const msg = typeof res === "object" ? res.message : res;
        setErrorMessage(msg || "Failed to create dispatch batch.");
      }
    } catch (err: any) {
      setErrorMessage(err?.message || "Internal error during dispatch creation.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      {/* Header Banner */}
      <div className="bg-white rounded-2xl sm:rounded-[22px] border border-slate-200/90 shadow-xs p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-100">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 text-[#BD1F49] flex items-center justify-center flex-shrink-0 shadow-xs">
              <Truck className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm sm:text-base font-black tracking-wider uppercase text-slate-900">
                  DISPATCH &amp; LOGISTICS SETUP DESK
                </h2>
                <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-rose-100 text-[#BD1F49] border border-rose-200">
                  Super Admin Exclusive
                </span>
              </div>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                Authoritative multi-stop reefer scheduling, queue priority enforcement &amp; factory stock reservation
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={handleSelectAllInPriorityOrder}
              className="px-3 py-1.5 text-xs font-bold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl transition-all shadow-xs cursor-pointer"
            >
              {selectedOrderIds.length === eligibleOrders.length ? "Deselect All" : "Select All in Priority Order"}
            </button>
            <button
              type="button"
              onClick={handleProceedToConfirmation}
              disabled={selectedOrderIds.length === 0}
              className="px-4 py-2 text-xs font-black rounded-xl bg-gradient-to-r from-[#D83162] to-[#B51B47] hover:from-[#B51B47] hover:to-[#6D0C27] text-white shadow-xs disabled:opacity-50 transition-all flex items-center gap-2 cursor-pointer"
            >
              <span>Review &amp; Authorize Dispatch</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Global Error Notice */}
        {errorMessage && (
          <div className="mt-4 p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 flex-shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Priority Violation Banner */}
        {priorityViolation && (
          <div className="mt-4 p-4 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-950 space-y-2">
            <div className="flex items-center gap-2 font-black text-amber-900">
              <ShieldAlert className="w-4 h-4 text-amber-700 flex-shrink-0" />
              <span>Strict Priority Queue Alert (Mandatory Business Rule 11)</span>
            </div>
            <p className="text-amber-800">
              Order <strong>#{priorityViolation.skippedOrderNumber}</strong> for{" "}
              <strong>{priorityViolation.skippedBranchName}</strong> has an earlier requested delivery date (
              <strong>{priorityViolation.skippedDate}</strong>) and was skipped. Lower-priority orders cannot consume stock committed to a higher-priority order without a mandatory audit reason.
            </p>
            <div className="pt-2 flex flex-col sm:flex-row sm:items-center gap-3">
              <label className="flex items-center gap-2 cursor-pointer font-bold text-slate-800">
                <input
                  type="checkbox"
                  checked={isPriorityOverridden}
                  onChange={(e) => setIsPriorityOverridden(e.target.checked)}
                  className="w-4 h-4 rounded text-[#BD1F49] border-slate-300 focus:ring-[#BD1F49]"
                />
                <span>Authorize Priority Override</span>
              </label>

              {isPriorityOverridden && (
                <input
                  type="text"
                  placeholder="Enter mandatory audit reason (e.g. Urgent festival stock request approved by management)"
                  value={priorityOverrideReason}
                  onChange={(e) => setPriorityOverrideReason(e.target.value)}
                  className="flex-1 px-3 py-1.5 text-xs bg-white border border-amber-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 font-medium"
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Grid: Left Column (Eligible Orders Table) & Right Column (Fleet & Stock Matrix) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: Eligible Orders Priority Queue (2 Cols) */}
        <div className="lg:col-span-2 space-y-4">
          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-black uppercase tracking-wider text-slate-900">
                  Approved Order Queue (Sorted by Priority)
                </h3>
                <span className="text-[10px] font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full">
                  {eligibleOrders.length} Ready for Dispatch
                </span>
              </div>
              <span className="text-[11px] font-bold text-slate-500">
                {selectedOrderIds.length} Selected ({totalSelectedCrates} Crates)
              </span>
            </div>

            {eligibleOrders.length === 0 ? (
              <div className="text-center py-12 border border-dashed border-slate-200 rounded-xl bg-slate-50/50">
                <Package className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                <p className="text-xs font-bold text-slate-700">No approved orders waiting for dispatch</p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Orders approved by Super Admin in the Order Review Queue will appear here for vehicle scheduling.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {eligibleOrders.map((order, idx) => {
                  const isSelected = selectedOrderIds.includes(order.id);
                  const crates = order.items?.reduce((sum, it) => sum + getItemCrates(it), 0) || 0;
                  const sticks = crates * STICKS_PER_CRATE;

                  return (
                    <div
                      key={order.id}
                      onClick={() => toggleOrderSelection(order.id)}
                      className={`p-3.5 sm:p-4 rounded-xl transition-all cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${isSelected
                        ? "bg-rose-50/70 border border-rose-200 shadow-xs"
                        : "hover:bg-slate-50 border border-transparent"
                        }`}
                    >
                      <div className="flex items-start gap-3">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => { }}
                          className="mt-1 w-4 h-4 rounded text-[#BD1F49] border-slate-300 focus:ring-[#BD1F49] cursor-pointer"
                        />
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="w-5 h-5 rounded-full bg-slate-200 text-slate-800 text-[10px] font-black flex items-center justify-center">
                              #{idx + 1}
                            </span>
                            <span className="text-xs font-black text-slate-900">
                              {order.orderNumber}
                            </span>
                            <span className="text-xs font-bold text-[#BD1F49]">
                              &bull; {order.branchName}
                            </span>
                          </div>

                          <div className="flex items-center gap-3 mt-1 text-[11px] text-slate-500">
                            <span className="flex items-center gap-1 font-semibold text-slate-700">
                              <Calendar className="w-3.5 h-3.5 text-slate-400" />
                              Req Delivery: <strong>{order.requestedDeliveryDate || "Immediate"}</strong>
                            </span>
                            <span className="flex items-center gap-1">
                              <Clock className="w-3.5 h-3.5 text-slate-400" />
                              Submitted: {order.submittedAt || "Recent"}
                            </span>
                          </div>

                          {/* Product Items Summary */}
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {order.items?.map((it, iIdx) => {
                              const itCrates = getItemCrates(it);
                              if (itCrates === 0) return null;
                              return (
                                <span
                                  key={it.productId || iIdx}
                                  className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-700 shadow-2xs"
                                >
                                  {it.productName}: <strong>{itCrates} Crates</strong> ({itCrates * 10} sticks)
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      </div>

                      {/* Right Quantity & Selection Pill */}
                      <div className="text-right flex-shrink-0 flex sm:flex-col items-center sm:items-end justify-between sm:justify-center">
                        <div className="text-xs font-black text-slate-900">
                          {crates} Crates
                        </div>
                        <div className="text-[10px] text-slate-400 font-medium">
                          ({sticks} sticks)
                        </div>
                        <div className="mt-1">
                          {isSelected ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-[#BD1F49] bg-rose-100 px-2 py-0.5 rounded-full border border-rose-200">
                              <Check className="w-3 h-3" />
                              Added to Trip
                            </span>
                          ) : (
                            <span className="text-[10px] font-bold text-slate-400">
                              Click to attach
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Vehicle Assignment & Inventory Balance Matrix (1 Col) */}
        <div className="space-y-4">
          {/* 1. Fleet Vehicle & Driver Assignment */}
          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100">
              <span className="text-xs font-black uppercase tracking-wider text-slate-900 flex items-center gap-1.5">
                <Truck className="w-4 h-4 text-sky-700" />
                Fleet Vehicle &amp; Driver Assignment
              </span>
              <span className="text-[10px] font-bold text-sky-800 bg-sky-50 px-2 py-0.5 rounded-full">
                {availableVehicles.length} Available
              </span>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                  Reefer Logistics Vehicle
                </label>
                <select
                  value={selectedVehicleNumber}
                  onChange={(e) => setSelectedVehicleNumber(e.target.value)}
                  className="w-full text-xs font-bold text-slate-900 bg-slate-50 border border-slate-200 rounded-xl p-2.5 focus:outline-none focus:ring-2 focus:ring-[#BD1F49]"
                >
                  {availableVehicles.map((v) => (
                    <option key={v.id} value={v.registrationNumber}>
                      {v.registrationNumber} &bull; {v.modelOrType} ({v.capacityCrates} Crates)
                    </option>
                  ))}
                  {availableVehicles.length === 0 && (
                    <option value="">No vehicles returned to factory</option>
                  )}
                </select>
              </div>

              <div>
                <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                  Assigned Delivery Driver
                </label>
                <input
                  type="text"
                  value={selectedDriverName}
                  onChange={(e) => setSelectedDriverName(e.target.value)}
                  placeholder="Driver Full Name"
                  className="w-full text-xs font-bold text-slate-900 bg-slate-50 border border-slate-200 rounded-xl p-2.5 focus:outline-none focus:ring-2 focus:ring-[#BD1F49]"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                    Departure Time
                  </label>
                  <input
                    type="text"
                    value={departureTime}
                    onChange={(e) => setDepartureTime(e.target.value)}
                    placeholder="07:30 AM"
                    className="w-full text-xs font-bold text-slate-900 bg-slate-50 border border-slate-200 rounded-xl p-2.5 focus:outline-none focus:ring-2 focus:ring-[#BD1F49]"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                    Loading Bay
                  </label>
                  <input
                    type="text"
                    value={loadingBay}
                    onChange={(e) => setLoadingBay(e.target.value)}
                    placeholder="Bay 2"
                    className="w-full text-xs font-bold text-slate-900 bg-slate-50 border border-slate-200 rounded-xl p-2.5 focus:outline-none focus:ring-2 focus:ring-[#BD1F49]"
                  />
                </div>
              </div>

              <div>
                <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                  Dispatch Manifest Notes
                </label>
                <textarea
                  rows={2}
                  value={dispatchNotes}
                  onChange={(e) => setDispatchNotes(e.target.value)}
                  placeholder="Special instructions for cold chain handler (-18°C verified)"
                  className="w-full text-xs font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-xl p-2 focus:outline-none focus:ring-2 focus:ring-[#BD1F49]"
                />
              </div>
            </div>
          </div>

          {/* 2. Factory Stock Reservation Breakdown Matrix */}
          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5 space-y-3">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100">
              <span className="text-xs font-black uppercase tracking-wider text-slate-900 flex items-center gap-1.5">
                <Boxes className="w-4 h-4 text-[#BD1F49]" />
                Factory Stock Position Matrix
              </span>
              <span className="text-[10px] font-bold text-slate-400">
                1 Crate = 10 Sticks
              </span>
            </div>

            <div className="divide-y divide-slate-100 text-xs">
              {Array.from(stockPositionMap.values()).map((pos) => {
                const req = selectedCargoRequirements.find((c) => c.productName === pos.productName);
                const isShort = req && req.crates > pos.availableCrates;

                return (
                  <div key={pos.sku} className="py-2.5 space-y-1">
                    <div className="flex items-center justify-between font-bold text-slate-900">
                      <span>{pos.productName}</span>
                      <span className={isShort ? "text-rose-600 font-black" : "text-slate-700"}>
                        {req ? `${req.crates} Crates req` : "0 req"}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-1 text-[10px] text-slate-500 bg-slate-50 p-2 rounded-lg">
                      <div>
                        <span className="block text-slate-400 font-semibold">On-Hand</span>
                        <strong className="text-slate-800">{pos.physicalCrates} Crates</strong>
                      </div>
                      <div>
                        <span className="block text-slate-400 font-semibold">Reserved</span>
                        <strong className="text-slate-800">{pos.dispatchedReservedCrates} Crates</strong>
                      </div>
                      <div>
                        <span className="block text-slate-400 font-semibold">Available</span>
                        <strong className={pos.availableCrates > 0 ? "text-emerald-700 font-black" : "text-rose-700 font-black"}>
                          {pos.availableCrates} Crates
                        </strong>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* 4. PRE-DISPATCH CONFIRMATION SCREEN / MODAL (Rule 80-90) */}
      {isConfirmationOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs animate-in fade-in">
          <div className="bg-white rounded-2xl sm:rounded-[24px] max-w-2xl w-full border border-slate-200 shadow-2xl p-6 sm:p-7 space-y-5 animate-in zoom-in-95">
            <div className="flex items-start justify-between pb-4 border-b border-slate-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 text-[#BD1F49] flex items-center justify-center shadow-xs">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-black uppercase tracking-tight text-slate-900">
                    Pre-Dispatch Confirmation &amp; Reservation Authorization
                  </h3>
                  <p className="text-xs text-slate-500 font-medium mt-0.5">
                    Super Admin authorization required to lock cargo and generate packing manifest
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsConfirmationOpen(false)}
                className="text-slate-400 hover:text-slate-600 text-sm font-bold p-1"
              >
                ✕
              </button>
            </div>

            {/* Trip Details Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 p-3.5 rounded-xl border border-slate-100 text-xs">
              <div>
                <span className="text-[10px] font-bold text-slate-400 uppercase block">Vehicle</span>
                <strong className="text-slate-900 font-black">{selectedVehicleNumber}</strong>
              </div>
              <div>
                <span className="text-[10px] font-bold text-slate-400 uppercase block">Driver</span>
                <strong className="text-slate-900 font-bold">{selectedDriverName}</strong>
              </div>
              <div>
                <span className="text-[10px] font-bold text-slate-400 uppercase block">Departure</span>
                <strong className="text-slate-900 font-bold">{departureTime}</strong>
              </div>
              <div>
                <span className="text-[10px] font-bold text-slate-400 uppercase block">Total Cargo</span>
                <strong className="text-[#BD1F49] font-black">{totalSelectedCrates} Crates</strong>
              </div>
            </div>

            {/* Attached Orders & Stops */}
            <div className="space-y-2">
              <span className="text-[11px] font-black uppercase tracking-wider text-slate-500 block">
                Destination Route Stops ({selectedOrders.length})
              </span>
              <div className="space-y-1.5 max-h-36 overflow-y-auto">
                {selectedOrders.map((ord, idx) => {
                  const crates = ord.items?.reduce((sum, it) => sum + getItemCrates(it), 0) || 0;
                  return (
                    <div
                      key={ord.id}
                      className="flex items-center justify-between text-xs p-2.5 rounded-lg bg-white border border-slate-200"
                    >
                      <div className="flex items-center gap-2">
                        <span className="w-5 h-5 rounded-full bg-slate-100 text-slate-700 text-[10px] font-bold flex items-center justify-center">
                          {idx + 1}
                        </span>
                        <strong className="text-slate-900">{ord.branchName}</strong>
                        <span className="text-slate-400 text-[11px]">({ord.orderNumber})</span>
                      </div>
                      <div className="font-bold text-slate-800">
                        {crates} Crates ({crates * STICKS_PER_CRATE} sticks)
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Product-Wise Reservation Impact */}
            <div className="space-y-2">
              <span className="text-[11px] font-black uppercase tracking-wider text-slate-500 block">
                Factory Stock Reservation Impact
              </span>
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-[10px] font-black uppercase text-slate-500 border-b border-slate-200">
                    <tr>
                      <th className="py-2 px-3">Product</th>
                      <th className="py-2 px-3 text-center">Available Stock</th>
                      <th className="py-2 px-3 text-center">To Reserve</th>
                      <th className="py-2 px-3 text-right">Remaining Stock</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {selectedCargoRequirements.map((c) => {
                      const remaining = c.availableCrates - c.crates;
                      return (
                        <tr key={c.productId}>
                          <td className="py-2 px-3 font-bold text-slate-800">{c.productName}</td>
                          <td className="py-2 px-3 text-center font-bold text-slate-700">{c.availableCrates} Crates</td>
                          <td className="py-2 px-3 text-center font-black text-[#BD1F49]">{c.crates} Crates</td>
                          <td className={`py-2 px-3 text-right font-black ${remaining >= 0 ? "text-emerald-700" : "text-rose-700"}`}>
                            {remaining} Crates
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Modal Actions */}
            <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setIsConfirmationOpen(false)}
                disabled={isSubmitting}
                className="px-4 py-2 text-xs font-bold text-slate-600 hover:text-slate-800 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl transition-all cursor-pointer"
              >
                Back to Setup
              </button>

              <button
                type="button"
                onClick={handleConfirmAndAuthorizeDispatch}
                disabled={isSubmitting}
                className="px-5 py-2.5 text-xs font-black rounded-xl bg-gradient-to-r from-[#D83162] to-[#B51B47] hover:from-[#B51B47] hover:to-[#6D0C27] text-white shadow-md disabled:opacity-50 transition-all flex items-center gap-2 cursor-pointer"
              >
                {isSubmitting ? (
                  <span>Reserving Stock &amp; Generating Manifest...</span>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Authorize &amp; Create Dispatch Batch</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, ChevronRight, PackageCheck, Store } from "lucide-react";
import { useAdmin } from "@/context/AdminContext";
import { getAuthoritativeBranchesAction, type AuthoritativeBranchRecord } from "@/lib/actions/branches";
import { OrderDetailModal } from "./OrderDetailModal";

type DeliveredOrdersSectionProps =
  | { groupByBranch: true; branchId?: never }
  | { branchId?: string; groupByBranch?: false };

export function DeliveredOrdersSection({ branchId, groupByBranch }: DeliveredOrdersSectionProps) {
  const { orders } = useAdmin();
  const [branches, setBranches] = useState<AuthoritativeBranchRecord[]>([]);
  const [branchError, setBranchError] = useState(false);
  const [isLoadingBranches, setIsLoadingBranches] = useState(Boolean(groupByBranch));
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);

  useEffect(() => {
    if (!groupByBranch) return;
    let cancelled = false;
    async function loadBranches() {
      try {
        const result = await getAuthoritativeBranchesAction();
        if (cancelled) return;
        if (result.success && result.data) {
          setBranches(result.data.filter((branch) => branch.code !== "BR-VRV-001"));
        } else {
          setBranchError(true);
        }
      } catch {
        if (!cancelled) setBranchError(true);
      } finally {
        if (!cancelled) setIsLoadingBranches(false);
      }
    }
    void loadBranches();
    return () => { cancelled = true; };
  }, [groupByBranch]);

  const deliveredByBranch = new Map<string, typeof orders>();
  for (const order of orders) {
    if (order.status !== "delivered") continue;
    const branchOrders = deliveredByBranch.get(order.branchId) ?? [];
    branchOrders.push(order);
    deliveredByBranch.set(order.branchId, branchOrders);
  }

  const selectedBranch = branches.find((branch) => branch.id === selectedBranchId);
  const visibleBranchId = groupByBranch ? selectedBranch?.id : branchId;
  const deliveredOrders = visibleBranchId ? deliveredByBranch.get(visibleBranchId) ?? [] : [];
  const selectedOrder = deliveredOrders.find((order) => order.id === selectedOrderId);
  const showBranchCards = groupByBranch && !selectedBranch;

  return (
    <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-4 sm:p-7">
      <header className="flex items-center gap-3 border-b border-slate-100 pb-4">
        <PackageCheck className="h-5 w-5 text-emerald-700" aria-hidden="true" />
        <h2 className="text-sm font-black uppercase tracking-wider text-slate-900">Delivered Orders</h2>
      </header>

      {showBranchCards ? (
        isLoadingBranches ? (
          <p role="status" className="text-sm text-slate-500">Loading branches…</p>
        ) : branchError ? (
          <p role="alert" className="text-sm text-rose-700">Could not load the branch list. Reopen Delivered Orders to try again.</p>
        ) : branches.length === 0 ? (
          <p className="text-sm text-slate-500">No branches found.</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {branches.map((branch) => {
              const count = deliveredByBranch.get(branch.id)?.length ?? 0;
              return (
                <button
                  key={branch.id}
                  type="button"
                  onClick={() => setSelectedBranchId(branch.id)}
                  className="flex items-center gap-3 rounded-xl border border-slate-200 px-4 py-4 text-left hover:border-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-700"
                >
                  <Store className="h-5 w-5 shrink-0 text-slate-500" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-sm font-bold text-slate-900">{branch.name}</span>
                    <span className="mt-1 block text-xs text-slate-600">{branch.code} · {count} delivered</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )
      ) : (
        <>
          {selectedBranch && (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => setSelectedBranchId(null)}
                className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-3 py-2 text-xs font-bold text-slate-800"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" /> All branches
              </button>
              <h3 className="text-sm font-bold text-slate-900">{selectedBranch.name}</h3>
            </div>
          )}
          {deliveredOrders.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-200 p-6 text-sm text-slate-600">
              No delivered orders for this branch yet.
            </p>
          ) : (
            <ul className="grid gap-3 lg:grid-cols-2">
              {deliveredOrders.map((order) => (
                <li key={order.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 p-4">
                  <div>
                    <p className="text-sm font-bold text-slate-900">{order.orderNumber}</p>
                    <p className="mt-1 text-xs font-semibold text-emerald-700">Delivered</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedOrderId(order.id)}
                    aria-label={`View details for ${order.orderNumber}`}
                    className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white"
                  >
                    View Details
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {selectedOrder && (
        <OrderDetailModal
          key={selectedOrder.id}
          order={selectedOrder}
          userRole={groupByBranch ? "super_admin" : "branch_admin"}
          onClose={() => setSelectedOrderId(null)}
        />
      )}
    </section>
  );
}

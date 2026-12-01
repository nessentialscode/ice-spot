"use client";

import React, { useEffect, useRef } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { useAdmin } from "@/context/AdminContext";
import {
  LayoutDashboard,
  ClipboardList,
  ClipboardCheck,
  Boxes,
  Truck,
  Store,
  MapPin,
  ExternalLink,
  RotateCcw,
  Calendar,
  X
} from "lucide-react";

export interface NavItem {
  id: string;
  label: string;
  icon: React.ElementType;
  badge?: string | number;
  badgeColor?: "rose" | "amber" | "sky" | "slate" | "indigo";
}

interface AdminSidebarProps {
  currentSection?: string;
  onSectionChange?: (section: string) => void;
  sections?: NavItem[];
  isMobileOpen?: boolean;
  onCloseMobile?: () => void;
  roleBadgeText?: string;
  roleBadgeColor?: "rose" | "amber" | "sky";
  userEmail?: string;
  // Legacy compatibility props
  currentTab?: string;
  onTabChange?: (tab: string) => void;
  userRole?: string;
}

export function AdminSidebar({
  currentSection,
  onSectionChange,
  sections,
  isMobileOpen = false,
  onCloseMobile,
  roleBadgeText,
  roleBadgeColor = "rose",
  userEmail,
  currentTab,
  onTabChange,
  userRole,
}: AdminSidebarProps) {
  const pathname = usePathname();
  const { orders, products, dispatches, resetDemoData } = useAdmin();

  const mobileDrawer = useRef<HTMLElement>(null);
  useEffect(() => {
    if (isMobileOpen) mobileDrawer.current?.focus();
  }, [isMobileOpen]);

  // Determine active section (supports new currentSection or legacy currentTab)
  const activeSectionId = currentSection || currentTab;

  // Real-time badge counts
  const pendingOrdersCount = orders.filter(
    (o) => o.status === "submitted" || o.status === "under-review"
  ).length;
  const lowStockCount = products.filter(
    (p) => p.currentStock <= p.minStockAlert
  ).length;
  const activeDispatchesCount = dispatches.filter(
    (d) => d.status === "in-transit" || d.status === "loading"
  ).length;
  const branchCorrectionCount = orders.filter((o) => {
    const s = o.status.replace(/_/g, "-");
    return s === "amendment-requested";
  }).length;
  const approvedOrdersCount = orders.filter((o) => {
    const s = o.status.replace(/_/g, "-");
    return (s === "approved" || s === "preparation" || s === "ready-for-dispatch") && !o.assignedDispatchId;
  }).length;

  // 1. EXACT SUPER ADMIN SECTIONS
  const superAdminNav: NavItem[] = [
    { id: "DASHBOARD", label: "DASHBOARD", icon: LayoutDashboard },
    { id: "BRANCH NETWORK", label: "BRANCH NETWORK", icon: Store },
    {
      id: "BRANCH ORDERS",
      label: "BRANCH ORDERS",
      icon: ClipboardList,
      badge: pendingOrdersCount > 0 ? pendingOrdersCount : undefined,
      badgeColor: "amber",
    },
    { id: "DELIVERED ORDERS", label: "DELIVERED ORDERS", icon: Truck },
    {
      id: "FACTORY INVENTORY",
      label: "FACTORY INVENTORY",
      icon: Boxes,
      badge: lowStockCount > 0 ? `${lowStockCount} Low` : undefined,
      badgeColor: "rose",
    },
    {
      id: "DISPATCH & LOGISTICS SETUP",
      label: "DISPATCH & LOGISTICS SETUP",
      icon: Calendar,
      badge: approvedOrdersCount > 0 ? `${approvedOrdersCount} Ready` : undefined,
      badgeColor: "rose",
    },
    {
      id: "VEHICLE STATUS",
      label: "VEHICLE STATUS",
      icon: Truck,
      badge: activeDispatchesCount > 0 ? activeDispatchesCount : undefined,
      badgeColor: "sky",
    },
  ];

  // 2. EXACT BRANCH ADMIN SECTIONS
  const branchAdminNav: NavItem[] = [
    { id: "DASHBOARD", label: "DASHBOARD", icon: LayoutDashboard },
    { id: "WEEKLY STOCK ORDER", label: "WEEKLY STOCK ORDER", icon: ClipboardList },
    {
      id: "ORDER DETAILS",
      label: "ORDER DETAILS",
      icon: ClipboardCheck,
      badge: branchCorrectionCount > 0 ? `${branchCorrectionCount} Action` : undefined,
      badgeColor: "amber",
    },
    { id: "DELIVERED ORDERS", label: "DELIVERED ORDERS", icon: Truck },
    { id: "INCOMING FACTORY DELIVERY", label: "INCOMING FACTORY DELIVERY", icon: Truck },
  ];

  // 3. EXACT STAFF ADMIN SECTIONS
  const staffAdminNav: NavItem[] = [
    { id: "VEHICLE DISPATCH & TRIP SETUP", label: "VEHICLE DISPATCH & TRIP SETUP", icon: Truck },
    { id: "BRANCHES & ROUTE STOP", label: "BRANCHES & ROUTE STOP", icon: MapPin },
    { id: "ORDERED STOCK", label: "ORDERED STOCK", icon: Boxes },
    {
      id: "INCOMING BRANCH ORDERS",
      label: "INCOMING BRANCH ORDERS",
      icon: ClipboardList,
      badge: pendingOrdersCount > 0 ? pendingOrdersCount : undefined,
      badgeColor: "amber",
    },
  ];

  // Pick navigation items
  let navItems = sections;
  if (!navItems || navItems.length === 0) {
    if (pathname?.includes("/admin/branch") || roleBadgeText?.toUpperCase().includes("BRANCH")) {
      navItems = branchAdminNav;
    } else if (
      pathname?.includes("/admin/delivery") ||
      roleBadgeText?.toUpperCase().includes("STAFF") ||
      roleBadgeText?.toUpperCase().includes("DELIVERY")
    ) {
      navItems = staffAdminNav;
    } else {
      navItems = superAdminNav;
    }
  }

  // Active role text
  const currentRoleBadge =
    roleBadgeText ||
    (pathname?.includes("/admin/branch")
      ? "BRANCH ADMIN"
      : pathname?.includes("/admin/delivery")
      ? "STAFF ADMIN"
      : "SUPER ADMIN");

  const portalHomeHref = pathname?.includes("/admin/branch")
    ? "/admin/branch"
    : pathname?.includes("/admin/delivery")
    ? "/admin/delivery"
    : "/admin/super-admin";

  const handleItemClick = (id: string) => {
    if (typeof onSectionChange === "function") {
      onSectionChange(id);
    }
    if (typeof onTabChange === "function") {
      onTabChange(id);
    }
    if (typeof onCloseMobile === "function") {
      onCloseMobile();
    }
  };

  const badgeColorClasses: Record<string, string> = {
    rose: "bg-rose-100 text-rose-900",
    amber: "bg-amber-100 text-amber-950",
    sky: "bg-sky-100 text-sky-950",
    indigo: "bg-indigo-100 text-indigo-950",
    slate: "bg-slate-100 text-slate-800",
  };

  const sidebarContent = (
    <div className="flex flex-col h-full w-[260px] bg-[linear-gradient(158deg,#351325,#211521_64%,#1c141d)] text-rose-50 border-r border-[#4b2439]">
      {/* Brand Header */}
      <div className="h-[74px] px-5 flex items-center justify-between flex-shrink-0 border-b border-white/10">
        <Link href={portalHomeHref} className="flex items-center hover:opacity-90 transition-opacity">
          <Image
            src="/assets/icespot-brand-logo.png"
            alt="IceSpot - Live in Freshness"
            width={140}
            height={48}
            priority
            className="h-10 w-auto object-contain"
          />
        </Link>
        {onCloseMobile && (
          <button
            onClick={onCloseMobile}
            type="button"
            className="lg:hidden text-rose-50 hover:text-white p-2 rounded-lg hover:bg-white/10 transition-colors"
            aria-label="Close navigation"
            title="Close sidebar"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <div className="mx-3 mt-4 rounded-xl border border-white/10 bg-white/5 px-3 py-2.5">
        <p className="text-xs font-bold text-rose-50">{currentRoleBadge}</p>
      </div>

      <nav aria-label="Admin navigation" className="flex-1 space-y-1 overflow-y-auto px-3 py-4">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeSectionId === item.id;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleItemClick(item.id)}
              aria-current={isActive ? "page" : undefined}
              title={item.label}
              className={`group relative flex w-full min-h-11 items-center justify-between gap-1.5 rounded-xl px-3 py-2 text-left text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-200 ${
                isActive
                  ? "bg-[#a72652] text-white shadow-sm"
                  : "text-rose-50/85 hover:bg-white/10 hover:text-white"
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {Icon && (typeof Icon === "function" || typeof Icon === "object") ? (
                  <Icon
                    className={`w-4 h-4 flex-shrink-0 ${
                      isActive ? "text-white" : "text-rose-200/80 group-hover:text-white"
                    }`}
                  />
                ) : null}
                <span className="text-[11px] font-bold leading-snug">{item.label}</span>
              </div>

              {item.badge !== undefined && (
                <span
                  className={`text-[9px] font-black px-1.5 py-0.5 rounded-full flex-shrink-0 ${
                    item.badgeColor && badgeColorClasses[item.badgeColor]
                      ? badgeColorClasses[item.badgeColor]
                      : "bg-rose-100 text-rose-900"
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Sidebar Bottom Utility */}
      <div className="p-3 border-t border-white/10 space-y-1.5 flex-shrink-0">
        <Link
          href="/"
          className="w-full flex items-center justify-center gap-1.5 py-2 px-3 text-[11px] font-bold text-rose-50 hover:bg-white/10 rounded-xl transition-colors border border-white/15"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span>Public Website</span>
        </Link>

        {!userEmail && <button
          type="button"
          onClick={() => {
            if (typeof window !== "undefined" && localStorage.getItem("icespot_auth_email")) {
              alert("Active database session: Resetting demo data is disabled.");
              return;
            }
            if (confirm("Reset demo data to initial sample values? Any uncommitted changes will revert.")) {
              resetDemoData();
            }
          }}
          className="w-full flex items-center justify-center gap-1.5 py-1.5 text-[10px] font-medium text-slate-400 hover:text-slate-200 transition-colors"
        >
          <RotateCcw className="w-3 h-3" />
          <span>Reset Demo Data</span>
        </button>}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Persistent Expanded Sidebar (Fixed at 260px) */}
      <aside className="hidden lg:flex fixed top-0 bottom-0 left-0 z-40 w-[260px]">
        {sidebarContent}
      </aside>

      {/* Mobile Backdrop & Drawer */}
      {isMobileOpen && (
        <div
          onClick={onCloseMobile}
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs lg:hidden transition-opacity"
        />
      )}

      {isMobileOpen && (
        <aside
          ref={mobileDrawer}
          tabIndex={-1}
          id="mobile-admin-navigation"
          aria-label="Mobile navigation"
          onKeyDown={(event) => {
            if (event.key === "Escape") onCloseMobile?.();
          }}
          className="fixed inset-y-0 left-0 z-50 w-[260px] lg:hidden"
        >
          {sidebarContent}
        </aside>
      )}
    </>
  );
}

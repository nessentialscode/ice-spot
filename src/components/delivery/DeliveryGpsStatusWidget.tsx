"use client";

import React from "react";
import {
  Navigation,
  CheckCircle2,
  AlertTriangle,
  Radio,
  RefreshCw,
  MapPin,
  Clock,
  ShieldAlert,
} from "lucide-react";
import { UseDeliveryGpsTrackingReturn } from "@/hooks/useDeliveryGpsTracking";

interface DeliveryGpsStatusWidgetProps {
  tracking: UseDeliveryGpsTrackingReturn;
  vehicleNumber?: string;
  isTripActive: boolean;
}

export function DeliveryGpsStatusWidget({
  tracking,
  vehicleNumber,
  isTripActive,
}: DeliveryGpsStatusWidgetProps) {
  const {
    gpsStatus,
    permissionStatus,
    coords,
    lastSuccessfulUpdate,
    isStale,
    staleSeconds,
    warningMessage,
    isTransmitting,
    requestPermissionAndStart,
  } = tracking;

  if (!isTripActive) {
    return null;
  }

  const isLive = gpsStatus === "active" && !isStale;

  return (
    <div className="bg-white rounded-2xl border border-sky-100 shadow-[0_4px_20px_rgba(2,132,199,0.06)] p-4 sm:p-5 transition-all space-y-3">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-3">
        <div className="flex items-center gap-2.5">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 transition-colors ${
              isLive
                ? "bg-emerald-50 text-emerald-600 border border-emerald-200"
                : isStale
                ? "bg-amber-50 text-amber-600 border border-amber-200"
                : "bg-slate-100 text-slate-500 border border-slate-200"
            }`}
          >
            <Navigation className={`w-5 h-5 ${isLive ? "animate-pulse" : ""}`} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-black uppercase tracking-wider text-slate-900">
                Live GPS Fleet Telemetry
              </h3>
              {vehicleNumber && (
                <span className="text-[11px] font-bold text-sky-700 bg-sky-50 px-2 py-0.5 rounded-md border border-sky-200">
                  {vehicleNumber}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 font-medium">
              Transmitting vehicle coordinates to Varavoor Central Factory every 10 seconds
            </p>
          </div>
        </div>

        {/* Status Badges */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* Main Status Pill */}
          {isLive ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-300">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>
              <Radio className="w-3.5 h-3.5 text-emerald-600" />
              <span>GPS ACTIVE</span>
            </span>
          ) : isStale ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-800 border border-amber-300">
              <span className="w-2 h-2 rounded-full bg-amber-500"></span>
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
              <span>GPS STALE ({staleSeconds}s)</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-700 border border-slate-300">
              <span className="w-2 h-2 rounded-full bg-slate-400"></span>
              <span>GPS INACTIVE</span>
            </span>
          )}

          {/* Transmitting Spinner Indicator */}
          {isTransmitting && (
            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-sky-600 bg-sky-50 px-2 py-0.5 rounded border border-sky-100">
              <RefreshCw className="w-2.5 h-2.5 animate-spin" />
              <span>Syncing...</span>
            </span>
          )}
        </div>
      </div>

      {/* Telemetry Metrics Row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
        <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-0.5">
            Permission
          </span>
          <span className="font-semibold text-slate-800 flex items-center gap-1">
            {permissionStatus === "granted" ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                <span className="text-emerald-700 font-bold">Granted</span>
              </>
            ) : permissionStatus === "denied" ? (
              <>
                <ShieldAlert className="w-3.5 h-3.5 text-rose-600" />
                <span className="text-rose-700 font-bold">Denied</span>
              </>
            ) : (
              <span className="text-amber-700 font-bold capitalize">{permissionStatus}</span>
            )}
          </span>
        </div>

        <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-0.5">
            Last Ping
          </span>
          <span className="font-semibold text-slate-800 flex items-center gap-1">
            <Clock className="w-3.5 h-3.5 text-slate-400" />
            <span>
              {lastSuccessfulUpdate
                ? `${lastSuccessfulUpdate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
                : "Awaiting ping"}
            </span>
          </span>
        </div>

        <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-0.5">
            Speed &amp; Heading
          </span>
          <span className="font-semibold text-slate-800">
            {coords?.speed !== null && coords?.speed !== undefined
              ? `${coords.speed} km/h`
              : "Stationary"}
            {coords?.heading !== null && coords?.heading !== undefined && ` • ${coords.heading}°`}
          </span>
        </div>

        <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-0.5">
            Coordinates
          </span>
          <span className="font-mono text-[11px] text-slate-700 truncate block">
            {coords
              ? `${coords.latitude.toFixed(4)}, ${coords.longitude.toFixed(4)}`
              : "Acquiring..."}
          </span>
        </div>
      </div>

      {/* Warning Banner (Non-blocking physical delivery guarantee) */}
      {warningMessage && (
        <div className="p-3 bg-amber-50/90 border border-amber-200/90 rounded-xl text-xs text-amber-900 flex items-start justify-between gap-3 animate-in fade-in">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-amber-950">GPS Transmission Notice</p>
              <p className="text-[11px] text-amber-800 mt-0.5 leading-relaxed">{warningMessage}</p>
              <p className="text-[10px] font-black text-amber-900/80 uppercase tracking-wider mt-1">
                ✓ Non-blocking delivery guarantee: You may continue physical deliveries as normal.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={requestPermissionAndStart}
            className="px-2.5 py-1 text-[11px] font-bold bg-amber-200 hover:bg-amber-300 text-amber-900 rounded-lg transition-colors flex items-center gap-1 flex-shrink-0"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Retry GPS</span>
          </button>
        </div>
      )}

      {/* Informative Footer */}
      <div className="flex items-center justify-between text-[10px] text-slate-400 font-medium pt-1">
        <span>Updates every 10s &bull; High accuracy enabled</span>
        <span>Tracking active only while this portal tab is open</span>
      </div>
    </div>
  );
}

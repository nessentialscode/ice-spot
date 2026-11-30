"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  Truck,
  Navigation,
  MapPin,
  RefreshCw,
  AlertTriangle,
  Clock,
  Radio,
  ExternalLink,
  ChevronRight,
  Shield,
  Layers,
  ZoomIn,
  ZoomOut,
  Crosshair,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { ActiveVehicleGps } from "@/types/gps";
import { getActiveDispatchesGpsAction } from "@/lib/actions/gps-tracking";

interface LiveGpsFleetMapProps {
  initialVehicles?: ActiveVehicleGps[];
  className?: string;
}

// Varavoor Central Factory Headquarters Reference Location
const VARAVOOR_FACTORY = {
  name: "Varavoor Central Factory Hub",
  latitude: 10.7202,
  longitude: 76.2415,
};

// Regional Kerala Parlour Reference Coordinates for Route Pins
const BRANCH_COORDINATES: Record<string, { lat: number; lng: number; name: string }> = {
  "BR-OLL-003": { lat: 10.4721, lng: 76.2372, name: "Ollur Parlour" },
  "BR-TCR-002": { lat: 10.5276, lng: 76.2144, name: "Thrissur Round" },
  "BR-WKY-004": { lat: 10.6653, lng: 76.2511, name: "Wadakkanchery Hub" },
  "BR-KOD-005": { lat: 10.2185, lng: 76.1963, name: "Kodungallur Parlour" },
  "BR-CHV-006": { lat: 10.5982, lng: 76.0245, name: "Chavakkad Coastal" },
  "BR-GUR-007": { lat: 10.5947, lng: 76.0422, name: "Guruvayur Temple Rd" },
  "BR-ERN-008": { lat: 9.9816, lng: 76.2999, name: "Ernakulam Hub" },
  "BR-PLK-009": { lat: 10.7867, lng: 76.6548, name: "Palakkad Town" },
};

function latLngToWorldPixel(lat: number, lng: number, zoom: number) {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * scale;
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const clampedSin = Math.max(-0.9999, Math.min(0.9999, sinLat));
  const y = (0.5 - Math.log((1 + clampedSin) / (1 - clampedSin)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function worldPixelToLatLng(x: number, y: number, zoom: number) {
  const scale = 256 * Math.pow(2, zoom);
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lng };
}

export function LiveGpsFleetMap({ initialVehicles = [], className = "" }: LiveGpsFleetMapProps) {
  const [vehicles, setVehicles] = useState<ActiveVehicleGps[]>(initialVehicles);
  const [selectedVehicleId, setSelectedVehicleId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date>(new Date());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [zoomLevel, setZoomLevel] = useState<number>(11);
  const [centerCoords, setCenterCoords] = useState<{ lat: number; lng: number }>({
    lat: VARAVOOR_FACTORY.latitude,
    lng: VARAVOOR_FACTORY.longitude,
  });

  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 480,
  });

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef<boolean>(false);
  const dragStartRef = useRef<{ mouseX: number; mouseY: number; centerPxX: number; centerPxY: number }>({
    mouseX: 0,
    mouseY: 0,
    centerPxX: 0,
    centerPxY: 0,
  });

  const isMountedRef = useRef<boolean>(true);

  // Measure viewport size
  useEffect(() => {
    if (!mapContainerRef.current) return;
    const updateSize = () => {
      if (mapContainerRef.current) {
        setViewportSize({
          width: mapContainerRef.current.clientWidth || 800,
          height: mapContainerRef.current.clientHeight || 480,
        });
      }
    };
    updateSize();
    window.addEventListener("resize", updateSize);
    return () => window.removeEventListener("resize", updateSize);
  }, []);

  // Fetch active fleet GPS from server
  const loadFleetGps = useCallback(async (silent = false) => {
    if (!silent) setIsLoading(true);
    try {
      const res = await getActiveDispatchesGpsAction();
      if (!isMountedRef.current) return;

      if (res.success && res.data) {
        setVehicles(res.data);
        setLastRefreshedAt(new Date());
        setErrorMessage(null);

        if (!selectedVehicleId && res.data.length > 0) {
          const firstWithGps = res.data.find((v) => v.currentLocation);
          if (firstWithGps) {
            setSelectedVehicleId(firstWithGps.dispatchId);
          }
        }
      } else if (!res.success) {
        setErrorMessage(res.message || "Failed to load live fleet tracking.");
      }
    } catch (err: any) {
      if (isMountedRef.current) {
        setErrorMessage(err?.message || "Failed to refresh vehicle locations.");
      }
    } finally {
      if (isMountedRef.current && !silent) {
        setIsLoading(false);
      }
    }
  }, [selectedVehicleId]);

  // Initial load and Realtime listener setup
  useEffect(() => {
    isMountedRef.current = true;
    loadFleetGps();

    // Supabase Realtime Subscription for live updates
    let channel: any = null;
    try {
      const supabase = createClient();
      channel = supabase
        .channel("admin-gps-fleet-tracking")
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "dispatch_tracking",
          },
          (payload: any) => {
            const updatedRow = payload.new;
            if (!updatedRow || !updatedRow.dispatch_id) return;

            setVehicles((prev) =>
              prev.map((v) => {
                if (v.dispatchId === updatedRow.dispatch_id) {
                  return {
                    ...v,
                    currentLocation: {
                      latitude: Number(updatedRow.latitude),
                      longitude: Number(updatedRow.longitude),
                      accuracy: updatedRow.accuracy ? Number(updatedRow.accuracy) : null,
                      speed: updatedRow.speed ? Number(updatedRow.speed) : null,
                      heading: updatedRow.heading ? Number(updatedRow.heading) : null,
                    },
                    lastUpdatedAt: updatedRow.recorded_at || updatedRow.updated_at || new Date().toISOString(),
                    isGpsActive: updatedRow.is_active,
                    isStale: false,
                    lastSeenSeconds: 0,
                  };
                }
                return v;
              })
            );
            setLastRefreshedAt(new Date());
          }
        )
        .subscribe();
    } catch (subErr) {
      console.warn("[LiveGpsFleetMap] Realtime subscription fallback to polling:", subErr);
    }

    // Polling fallback every 10 seconds
    const intervalTimer = setInterval(() => {
      loadFleetGps(true);
    }, 10_000);

    return () => {
      isMountedRef.current = false;
      clearInterval(intervalTimer);
      if (channel) {
        try {
          const supabase = createClient();
          supabase.removeChannel(channel);
        } catch { }
      }
    };
  }, [loadFleetGps]);

  // Selected vehicle focus
  const selectedVehicle = vehicles.find((v) => v.dispatchId === selectedVehicleId) || null;

  const handleCenterOnVehicle = (v: ActiveVehicleGps) => {
    setSelectedVehicleId(v.dispatchId);
    if (v.currentLocation) {
      setCenterCoords({
        lat: v.currentLocation.latitude,
        lng: v.currentLocation.longitude,
      });
      setZoomLevel(13);
    }
  };

  const handleCenterOnFactory = () => {
    setCenterCoords({
      lat: VARAVOOR_FACTORY.latitude,
      lng: VARAVOOR_FACTORY.longitude,
    });
    setZoomLevel(11);
  };

  const activeCount = vehicles.filter((v) => v.isGpsActive && !v.isStale).length;
  const staleVehicles = vehicles.filter((v) => v.isStale && v.currentLocation);

  // Slippy Map Math & Visible Tiles Calculation
  const centerPx = latLngToWorldPixel(centerCoords.lat, centerCoords.lng, zoomLevel);
  const leftPx = centerPx.x - viewportSize.width / 2;
  const topPx = centerPx.y - viewportSize.height / 2;

  const minTileX = Math.floor(leftPx / 256);
  const maxTileX = Math.floor((leftPx + viewportSize.width) / 256);
  const minTileY = Math.floor(topPx / 256);
  const maxTileY = Math.floor((topPx + viewportSize.height) / 256);

  const tiles: { x: number; y: number; screenX: number; screenY: number; key: string }[] = [];
  const maxTileIdx = Math.pow(2, zoomLevel);

  for (let ty = minTileY; ty <= maxTileY; ty++) {
    for (let tx = minTileX; tx <= maxTileX; tx++) {
      if (ty >= 0 && ty < maxTileIdx) {
        const wrappedX = ((tx % maxTileIdx) + maxTileIdx) % maxTileIdx;
        tiles.push({
          x: wrappedX,
          y: ty,
          screenX: tx * 256 - leftPx,
          screenY: ty * 256 - topPx,
          key: `${zoomLevel}-${tx}-${ty}`,
        });
      }
    }
  }

  // Pan / Drag Handling
  const handleMouseDown = (e: React.MouseEvent) => {
    isDraggingRef.current = true;
    dragStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      centerPxX: centerPx.x,
      centerPxY: centerPx.y,
    };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDraggingRef.current) return;
    const dx = e.clientX - dragStartRef.current.mouseX;
    const dy = e.clientY - dragStartRef.current.mouseY;
    const newCenterPxX = dragStartRef.current.centerPxX - dx;
    const newCenterPxY = dragStartRef.current.centerPxY - dy;
    const newCoords = worldPixelToLatLng(newCenterPxX, newCenterPxY, zoomLevel);
    setCenterCoords(newCoords);
  };

  const handleMouseUp = () => {
    isDraggingRef.current = false;
  };

  // Factory Screen Position
  const factoryPx = latLngToWorldPixel(VARAVOOR_FACTORY.latitude, VARAVOOR_FACTORY.longitude, zoomLevel);
  const factoryScreenX = factoryPx.x - leftPx;
  const factoryScreenY = factoryPx.y - topPx;

  return (
    <div className={`bg-white rounded-2xl sm:rounded-[24px] border border-slate-200/90 shadow-xs overflow-hidden flex flex-col ${className}`}>
      {/* Top Header Bar */}
      <div className="p-4 sm:p-5 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/60">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-200 text-sky-700 flex items-center justify-center flex-shrink-0 shadow-xs">
            <Radio className="w-5 h-5 animate-pulse text-sky-600" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-black uppercase tracking-wider text-slate-900">
                LIVE REEFER FLEET GPS TRACKING
              </h3>
              <span className="text-[10px] font-bold text-sky-700 bg-sky-100/70 px-2 py-0.5 rounded-full border border-sky-200">
                OpenStreetMap Realtime
              </span>
            </div>
            <p className="text-xs text-slate-500 font-medium mt-0.5">
              Live geographic positioning from Varavoor Central Factory reefer delivery vans
            </p>
          </div>
        </div>

        {/* Right Status Controls */}
        <div className="flex items-center gap-2.5">
          <div className="text-right hidden sm:block">
            <div className="text-[11px] font-bold text-slate-700 flex items-center justify-end gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
              <span>{activeCount} of {vehicles.length} Transmitting</span>
            </div>
            <div className="text-[10px] text-slate-400 font-medium">
              Last synced: {lastRefreshedAt.toLocaleTimeString()}
            </div>
          </div>

          <button
            type="button"
            onClick={() => loadFleetGps(false)}
            disabled={isLoading}
            className="p-2 bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 rounded-xl transition-all shadow-xs disabled:opacity-50 flex items-center gap-1.5 text-xs font-bold cursor-pointer"
            title="Refresh fleet telemetry"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin text-sky-600" : ""}`} />
            <span className="hidden sm:inline">Sync</span>
          </button>
        </div>
      </div>

      {/* Stale Warning Banner (Non-blocking physical delivery safeguard) */}
      {staleVehicles.length > 0 && (
        <div className="bg-amber-50 border-b border-amber-200 px-4 py-2.5 text-xs text-amber-900 flex items-center justify-between gap-3 animate-in fade-in">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0" />
            <span>
              <strong>GPS Telemetry Notice:</strong>{" "}
              {staleVehicles.map((v) => `${v.vehicleNumber} (${v.staleSeconds}s delayed)`).join(", ")}.
              Showing last known coordinates. Physical delivery is proceeding normally.
            </span>
          </div>
          <span className="text-[10px] font-black uppercase text-amber-800 bg-amber-100 px-2 py-0.5 rounded border border-amber-300 flex-shrink-0">
            Delivery Active
          </span>
        </div>
      )}

      {/* Error Message if fetch failed */}
      {errorMessage && (
        <div className="bg-rose-50 border-b border-rose-200 px-4 py-2 text-xs text-rose-800 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 flex-shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Main Map & Fleet Panel Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 min-h-[480px] divide-y lg:divide-y-0 lg:divide-x divide-slate-100">
        {/* Left Column: Interactive OpenStreetMap Tile Canvas (2 cols) */}
        <div
          ref={mapContainerRef}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
          className="lg:col-span-2 relative bg-slate-100 overflow-hidden select-none cursor-grab active:cursor-grabbing min-h-[420px]"
        >
          {/* 1. OpenStreetMap Slippy Tiles */}
          <div className="absolute inset-0 pointer-events-none">
            {tiles.map((t) => (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                key={t.key}
                src={`https://tile.openstreetmap.org/${zoomLevel}/${t.x}/${t.y}.png`}
                alt=""
                className="absolute w-[256px] h-[256px] pointer-events-none select-none"
                style={{
                  left: `${t.screenX}px`,
                  top: `${t.screenY}px`,
                  filter: "brightness(0.97) contrast(1.05)",
                }}
                loading="lazy"
                draggable={false}
              />
            ))}
          </div>

          {/* 2. Map Overlay UI Controls */}
          <div className="absolute top-4 left-4 z-20 flex flex-col gap-2">
            <div className="bg-white/95 backdrop-blur-md rounded-xl p-1.5 border border-slate-200 shadow-md flex flex-col gap-1">
              <button
                type="button"
                onClick={() => setZoomLevel((z) => Math.min(15, z + 1))}
                className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-700 transition-colors"
                title="Zoom in"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setZoomLevel((z) => Math.max(9, z - 1))}
                className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-700 transition-colors"
                title="Zoom out"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={handleCenterOnFactory}
                className="p-1.5 hover:bg-rose-50 rounded-lg text-[#BD1F49] transition-colors"
                title="Center on Varavoor Factory"
              >
                <Crosshair className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* 3. Geographic Markers: Varavoor Central Factory */}
          <div
            className="absolute z-10 -translate-x-1/2 -translate-y-1/2 flex flex-col items-center pointer-events-auto"
            style={{ left: `${factoryScreenX}px`, top: `${factoryScreenY}px` }}
          >
            <div className="w-8 h-8 rounded-full bg-[#BD1F49] border-2 border-white shadow-lg flex items-center justify-center text-white ring-4 ring-rose-500/20 animate-pulse">
              <MapPin className="w-4 h-4" />
            </div>
            <div className="mt-1 bg-white/95 backdrop-blur-xs px-2 py-0.5 rounded-md shadow-xs border border-rose-200 text-[10px] font-black text-rose-950 uppercase tracking-tight whitespace-nowrap">
              Varavoor HQ
            </div>
          </div>

          {/* 4. Geographic Markers: Branch Outlets */}
          {Object.entries(BRANCH_COORDINATES).map(([code, b]) => {
            const bPx = latLngToWorldPixel(b.lat, b.lng, zoomLevel);
            const bx = bPx.x - leftPx;
            const by = bPx.y - topPx;
            if (bx < -50 || bx > viewportSize.width + 50 || by < -50 || by > viewportSize.height + 50) return null;

            return (
              <div
                key={code}
                className="absolute z-10 -translate-x-1/2 -translate-y-1/2 flex flex-col items-center pointer-events-none opacity-85"
                style={{ left: `${bx}px`, top: `${by}px` }}
              >
                <div className="w-4 h-4 rounded-full bg-slate-700 border-2 border-white shadow-sm flex items-center justify-center text-white">
                  <span className="w-1 h-1 rounded-full bg-white"></span>
                </div>
                <span className="text-[9px] font-bold text-slate-700 bg-white/80 px-1 py-0.2 rounded mt-0.5 shadow-2xs whitespace-nowrap">
                  {b.name}
                </span>
              </div>
            );
          })}

          {/* 5. Geographic Markers: Active Reefer Vehicles */}
          {vehicles.map((v) => {
            if (!v.currentLocation) return null;
            const vPx = latLngToWorldPixel(v.currentLocation.latitude, v.currentLocation.longitude, zoomLevel);
            const vx = vPx.x - leftPx;
            const vy = vPx.y - topPx;
            const isSelected = v.dispatchId === selectedVehicleId;

            return (
              <div
                key={v.dispatchId}
                onClick={(e) => {
                  e.stopPropagation();
                  handleCenterOnVehicle(v);
                }}
                className={`absolute z-30 -translate-x-1/2 -translate-y-1/2 flex flex-col items-center cursor-pointer transition-transform ${isSelected ? "scale-110 z-40" : "hover:scale-105"
                  }`}
                style={{ left: `${vx}px`, top: `${vy}px` }}
              >
                <div
                  className={`relative p-2 rounded-2xl shadow-xl border-2 flex items-center justify-center text-white ${v.isStale
                    ? "bg-amber-600 border-amber-300 ring-4 ring-amber-500/20"
                    : isSelected
                      ? "bg-sky-600 border-white ring-4 ring-sky-500/30"
                      : "bg-slate-900 border-slate-700"
                    }`}
                >
                  <Truck className="w-4 h-4" />
                  {/* Heading Direction Arrow */}
                  {typeof v.currentLocation.heading === "number" && (
                    <div
                      className="absolute -top-1 -right-1 w-3.5 h-3.5 rounded-full bg-white text-slate-900 flex items-center justify-center shadow-xs text-[8px]"
                      style={{ transform: `rotate(${v.currentLocation.heading}deg)` }}
                    >
                      <Navigation className="w-2.5 h-2.5 fill-current" />
                    </div>
                  )}
                </div>

                <div className="mt-1 bg-white/95 backdrop-blur-md px-2 py-0.5 rounded-md shadow-md border border-slate-200 text-center whitespace-nowrap">
                  <div className="text-[10px] font-black text-slate-900 leading-tight">
                    {v.vehicleNumber}
                  </div>
                  <div className="text-[9px] text-slate-500 font-medium">
                    {typeof v.currentLocation.speed === "number" ? `${Math.round(v.currentLocation.speed * 3.6)} km/h` : "In Transit"}
                  </div>
                </div>
              </div>
            );
          })}

          {/* OSM Attribution */}
          <div className="absolute bottom-1 right-2 z-20 text-[9px] text-slate-500 bg-white/80 px-1.5 py-0.5 rounded shadow-2xs">
            &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer" className="underline hover:text-slate-800">OpenStreetMap contributors</a>
          </div>
        </div>

        {/* Right Column: Fleet List & Selected Dispatch Inspector (1 col) */}
        <div className="p-4 sm:p-5 flex flex-col justify-between bg-white divide-y divide-slate-100 max-h-[500px] overflow-y-auto">
          <div>
            <div className="flex items-center justify-between pb-3 mb-3">
              <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                Active Logistics Vans ({vehicles.length})
              </span>
              <span className="text-[10px] font-bold text-sky-700 bg-sky-50 px-2 py-0.5 rounded-full border border-sky-100">
                10s Telemetry
              </span>
            </div>

            {vehicles.length === 0 ? (
              <div className="text-center py-10 border border-dashed border-slate-200 rounded-xl">
                <Truck className="w-7 h-7 text-slate-300 mx-auto mb-2" />
                <p className="text-xs font-bold text-slate-600">No active trips on the road</p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Reefer dispatches departing Varavoor will appear here.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {vehicles.map((v) => {
                  const isSelected = v.dispatchId === selectedVehicleId;
                  const hasGps = Boolean(v.currentLocation);

                  return (
                    <div
                      key={v.dispatchId}
                      onClick={() => handleCenterOnVehicle(v)}
                      className={`p-3 rounded-xl border transition-all cursor-pointer ${isSelected
                        ? "bg-sky-50/70 border-sky-300 shadow-xs"
                        : "bg-white hover:bg-slate-50 border-slate-200/80"
                        }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-black text-slate-900">
                              {v.vehicleNumber}
                            </span>
                            <span className="text-[10px] font-bold text-slate-500">
                              &bull; {v.driverName}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            Manifest: <strong className="text-slate-800">#{v.manifestNumber}</strong>
                          </p>
                        </div>

                        {/* Status Badge */}
                        <div>
                          {!hasGps ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full">
                              <span className="w-1.5 h-1.5 rounded-full bg-slate-400"></span>
                              GPS Inactive
                            </span>
                          ) : v.isStale ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded-full border border-amber-200">
                              <AlertTriangle className="w-3 h-3 text-amber-600" />
                              Stale ({v.staleSeconds}s)
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-full border border-emerald-200">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                              Live Telemetry
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Stops Preview */}
                      {v.routeSummary && (
                        <div className="mt-2 pt-2 border-t border-slate-100 text-[10px] text-slate-500 flex items-center gap-1">
                          <MapPin className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                          <span className="truncate">{v.routeSummary}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Bottom Selected Details Panel */}
          {selectedVehicle && (
            <div className="pt-3 mt-3 border-t border-slate-100 text-xs space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-black uppercase text-slate-400">
                  Selected Telemetry
                </span>
                <span className="text-[10px] font-bold text-slate-700">
                  {selectedVehicle.vehicleNumber}
                </span>
              </div>

              {selectedVehicle.currentLocation ? (
                <div className="grid grid-cols-2 gap-2 text-[11px] bg-slate-50 p-2.5 rounded-xl border border-slate-100">
                  <div>
                    <span className="text-slate-400 block text-[9px] uppercase font-bold">Coordinates</span>
                    <strong className="text-slate-800 font-mono">
                      {selectedVehicle.currentLocation.latitude.toFixed(4)}&deg;N, {selectedVehicle.currentLocation.longitude.toFixed(4)}&deg;E
                    </strong>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[9px] uppercase font-bold">Speed / Heading</span>
                    <strong className="text-slate-800">
                      {typeof selectedVehicle.currentLocation.speed === "number"
                        ? `${Math.round(selectedVehicle.currentLocation.speed * 3.6)} km/h`
                        : "Stationary"}
                      {typeof selectedVehicle.currentLocation.heading === "number"
                        ? ` &bull; ${Math.round(selectedVehicle.currentLocation.heading)}&deg;`
                        : ""}
                    </strong>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[9px] uppercase font-bold">GPS Accuracy</span>
                    <strong className="text-slate-800">
                      &plusmn;{selectedVehicle.currentLocation.accuracy ? `${Math.round(selectedVehicle.currentLocation.accuracy)}m` : "High"}
                    </strong>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[9px] uppercase font-bold">Last Position</span>
                    <strong className="text-slate-800">
                      {selectedVehicle.lastUpdatedAt
                        ? new Date(selectedVehicle.lastUpdatedAt).toLocaleTimeString()
                        : "Recent"}
                    </strong>
                  </div>
                </div>
              ) : (
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-100 text-[11px] text-slate-500 text-center">
                  Driver has not yet transmitted GPS coordinates for this dispatch trip.
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { GpsCoordinates, GpsPermissionStatus, GpsStatus } from "@/types/gps";
import { updateDeliveryGpsAction, stopDeliveryGpsAction } from "@/lib/actions/gps-tracking";

interface UseDeliveryGpsTrackingOptions {
  dispatchId: string | null;
  isTripActive: boolean; // True when dispatch is in-transit
  intervalMs?: number; // Default 10,000ms (10 seconds)
  staleThresholdMs?: number; // Default 30,000ms (30 seconds)
}

export interface UseDeliveryGpsTrackingReturn {
  gpsStatus: GpsStatus;
  permissionStatus: GpsPermissionStatus;
  coords: GpsCoordinates | null;
  lastSuccessfulUpdate: Date | null;
  isStale: boolean;
  staleSeconds: number;
  warningMessage: string | null;
  isTransmitting: boolean;
  requestPermissionAndStart: () => void;
}

const DEFAULT_INTERVAL_MS = 10_000; // 10 seconds
const DEFAULT_STALE_MS = 30_000; // 30 seconds
const COORD_EPSILON = 0.00005; // ~5 meters tolerance for duplicate suppression

export function useDeliveryGpsTracking({
  dispatchId,
  isTripActive,
  intervalMs = DEFAULT_INTERVAL_MS,
  staleThresholdMs = DEFAULT_STALE_MS,
}: UseDeliveryGpsTrackingOptions): UseDeliveryGpsTrackingReturn {
  const [gpsStatus, setGpsStatus] = useState<GpsStatus>("inactive");
  const [permissionStatus, setPermissionStatus] = useState<GpsPermissionStatus>("prompt");
  const [coords, setCoords] = useState<GpsCoordinates | null>(null);
  const [lastSuccessfulUpdate, setLastSuccessfulUpdate] = useState<Date | null>(null);
  const [isStale, setIsStale] = useState<boolean>(false);
  const [staleSeconds, setStaleSeconds] = useState<number>(0);
  const [warningMessage, setWarningMessage] = useState<string | null>(null);
  const [isTransmitting, setIsTransmitting] = useState<boolean>(false);

  const lastCoordsRef = useRef<GpsCoordinates | null>(null);
  const lastTransmitTimeRef = useRef<number>(0);
  const updateTimerRef = useRef<NodeJS.Timeout | null>(null);
  const heartbeatTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isTripActiveRef = useRef<boolean>(isTripActive);
  const dispatchIdRef = useRef<string | null>(dispatchId);

  useEffect(() => {
    isTripActiveRef.current = isTripActive;
    dispatchIdRef.current = dispatchId;
  }, [isTripActive, dispatchId]);

  // Transmits coordinates to Supabase via server action
  const transmitLocation = useCallback(async (currentCoords: GpsCoordinates) => {
    const activeDispatchId = dispatchIdRef.current;
    if (!activeDispatchId || !isTripActiveRef.current) return;

    // Check for duplicate updates within the interval to avoid unnecessary writes
    const now = Date.now();
    const timeSinceLastTransmit = now - lastTransmitTimeRef.current;
    const prev = lastCoordsRef.current;

    if (
      prev &&
      timeSinceLastTransmit < intervalMs &&
      Math.abs(prev.latitude - currentCoords.latitude) < COORD_EPSILON &&
      Math.abs(prev.longitude - currentCoords.longitude) < COORD_EPSILON
    ) {
      // Coordinates have not moved and interval has not elapsed; skip duplicate write
      return;
    }

    setIsTransmitting(true);
    try {
      const res = await updateDeliveryGpsAction({
        dispatchId: activeDispatchId,
        latitude: currentCoords.latitude,
        longitude: currentCoords.longitude,
        accuracy: currentCoords.accuracy ?? null,
        speed: currentCoords.speed ?? null,
        heading: currentCoords.heading ?? null,
      });

      if (res.success) {
        const updateDate = new Date();
        lastCoordsRef.current = currentCoords;
        lastTransmitTimeRef.current = now;
        setLastSuccessfulUpdate(updateDate);
        setGpsStatus("active");
        setIsStale(false);
        setStaleSeconds(0);
        setWarningMessage(null);
      } else {
        // GPS failure must never throw fatal error or block delivery
        console.warn("[GPS Tracking] Location transmit error:", res.message);
        setWarningMessage(`Server sync warning: ${res.message}. Physical delivery is NOT blocked.`);
      }
    } catch (err: any) {
      console.warn("[GPS Tracking] Location transmit exception:", err?.message || err);
      setWarningMessage("Network connection interrupted. Retrying in 10s... Physical delivery is NOT blocked.");
    } finally {
      setIsTransmitting(false);
    }
  }, [intervalMs]);

  // Geolocation position success handler
  const handlePositionSuccess = useCallback((pos: GeolocationPosition) => {
    const newCoords: GpsCoordinates = {
      latitude: pos.coords.latitude,
      longitude: pos.coords.longitude,
      accuracy: pos.coords.accuracy ? Math.round(pos.coords.accuracy * 10) / 10 : null,
      speed: pos.coords.speed ? Math.round(pos.coords.speed * 3.6 * 10) / 10 : null, // convert m/s to km/h
      heading: pos.coords.heading ? Math.round(pos.coords.heading) : null,
    };

    setCoords(newCoords);
    setPermissionStatus("granted");

    // Transmit location immediately
    transmitLocation(newCoords);
  }, [transmitLocation]);

  // Geolocation position error handler
  const handlePositionError = useCallback((error: GeolocationPositionError) => {
    console.warn("[GPS Tracking] Geolocation error:", error.code, error.message);

    switch (error.code) {
      case error.PERMISSION_DENIED:
        setPermissionStatus("denied");
        setGpsStatus("permission_denied");
        setWarningMessage(
          "Location access was denied. Please allow location access in your browser settings to transmit live vehicle position. Physical delivery is NOT blocked."
        );
        break;
      case error.POSITION_UNAVAILABLE:
        setGpsStatus("unavailable");
        setWarningMessage(
          "GPS position unavailable. Ensure device location is enabled. Physical delivery is NOT blocked."
        );
        break;
      case error.TIMEOUT:
        setWarningMessage(
          "GPS position request timed out. Retrying in 10s... Physical delivery is NOT blocked."
        );
        break;
      default:
        setGpsStatus("error");
        setWarningMessage(
          `GPS error: ${error.message}. Physical delivery is NOT blocked.`
        );
        break;
    }
  }, []);

  // Request location and execute single fetch
  const fetchCurrentLocation = useCallback(() => {
    if (typeof window === "undefined" || !("geolocation" in navigator)) {
      setPermissionStatus("unsupported");
      setGpsStatus("unavailable");
      setWarningMessage("Browser does not support Geolocation API. Physical delivery is NOT blocked.");
      return;
    }

    try {
      navigator.geolocation.getCurrentPosition(
        handlePositionSuccess,
        handlePositionError,
        {
          enableHighAccuracy: true,
          timeout: 8000,
          maximumAge: 4000,
        }
      );
    } catch (e: any) {
      console.warn("[GPS Tracking] Failed to initiate getCurrentPosition:", e?.message || e);
    }
  }, [handlePositionSuccess, handlePositionError]);

  // Public trigger to prompt user or restart tracking
  const requestPermissionAndStart = useCallback(() => {
    setWarningMessage(null);
    fetchCurrentLocation();
  }, [fetchCurrentLocation]);

  // Check initial permission status if Permission API supported
  useEffect(() => {
    if (typeof window !== "undefined" && "permissions" in navigator) {
      navigator.permissions
        .query({ name: "geolocation" as PermissionName })
        .then((perm) => {
          if (perm.state === "granted") setPermissionStatus("granted");
          else if (perm.state === "denied") setPermissionStatus("denied");
          else setPermissionStatus("prompt");

          perm.onchange = () => {
            if (perm.state === "granted") setPermissionStatus("granted");
            else if (perm.state === "denied") setPermissionStatus("denied");
            else setPermissionStatus("prompt");
          };
        })
        .catch(() => {
          // Ignore permissions query failure
        });
    }
  }, []);

  // Primary tracking lifecycle: Starts when trip is in-transit, stops when trip concludes
  useEffect(() => {
    if (!isTripActive || !dispatchId) {
      // Stop tracking
      setGpsStatus("inactive");
      setIsStale(false);
      setStaleSeconds(0);
      setWarningMessage(null);

      if (updateTimerRef.current) {
        clearInterval(updateTimerRef.current);
        updateTimerRef.current = null;
      }
      if (heartbeatTimerRef.current) {
        clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }

      // If active dispatch was tracking and finished, send stop action
      if (dispatchId) {
        stopDeliveryGpsAction(dispatchId).catch(() => {});
      }
      return;
    }

    // Trip is active: initiate tracking
    fetchCurrentLocation();

    // 1. Position update timer (every 10 seconds)
    updateTimerRef.current = setInterval(() => {
      if (isTripActiveRef.current) {
        fetchCurrentLocation();
      }
    }, intervalMs);

    // 2. Staleness monitor timer (every 1 second)
    heartbeatTimerRef.current = setInterval(() => {
      if (!isTripActiveRef.current) return;

      const lastPing = lastTransmitTimeRef.current;
      if (lastPing > 0) {
        const elapsedMs = Date.now() - lastPing;
        const elapsedSec = Math.max(0, Math.round(elapsedMs / 1000));
        setStaleSeconds(elapsedSec);

        if (elapsedMs > staleThresholdMs) {
          setIsStale(true);
          setGpsStatus("inactive");
          setWarningMessage(
            `GPS updates have stopped (${elapsedSec}s since last transmission). Physical delivery is NOT blocked.`
          );
        } else {
          setIsStale(false);
        }
      }
    }, 1000);

    return () => {
      if (updateTimerRef.current) {
        clearInterval(updateTimerRef.current);
        updateTimerRef.current = null;
      }
      if (heartbeatTimerRef.current) {
        clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
    };
  }, [isTripActive, dispatchId, intervalMs, staleThresholdMs, fetchCurrentLocation]);

  return {
    gpsStatus,
    permissionStatus,
    coords,
    lastSuccessfulUpdate,
    isStale,
    staleSeconds,
    warningMessage,
    isTransmitting,
    requestPermissionAndStart,
  };
}

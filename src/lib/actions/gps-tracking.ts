"use server";

import { createServerSupabaseClient } from "@/lib/supabase/server";
import {
  validateDeliveryStaffAction,
  validateSuperAdminAction,
  validateGpsViewerAction,
} from "@/lib/supabase/server-auth";
import { ActiveVehicleGps, GpsCoordinates } from "@/types/gps";
import { ActionResult } from "./dispatches";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GPS_STALE_THRESHOLD_MS = 30_000; // 30 seconds threshold for stale coordinate warnings

export interface UpdateDeliveryGpsInput {
  dispatchId: string;
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
}

/**
 * Updates the single latest GPS coordinate for an active delivery trip.
 * Strictly verifies caller identity, dispatch assignment, and active status.
 */
export async function updateDeliveryGpsAction(
  input: UpdateDeliveryGpsInput
): Promise<ActionResult<{ dispatchId: string; recordedAt: string }>> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized || !auth.user) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Delivery Staff or Super Admin privileges required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    if (!input.dispatchId || !UUID_REGEX.test(input.dispatchId)) {
      return {
        success: false,
        message: "Invalid dispatch identifier format. Valid UUID required.",
        error: "INVALID_IDENTIFIER",
      };
    }

    // Validate geographic coordinate boundaries
    if (
      typeof input.latitude !== "number" ||
      isNaN(input.latitude) ||
      input.latitude < -90.0 ||
      input.latitude > 90.0
    ) {
      return {
        success: false,
        message: `Invalid latitude coordinate: ${input.latitude}. Must be between -90.0 and 90.0.`,
        error: "INVALID_COORDINATES",
      };
    }

    if (
      typeof input.longitude !== "number" ||
      isNaN(input.longitude) ||
      input.longitude < -180.0 ||
      input.longitude > 180.0
    ) {
      return {
        success: false,
        message: `Invalid longitude coordinate: ${input.longitude}. Must be between -180.0 and 180.0.`,
        error: "INVALID_COORDINATES",
      };
    }

    const supabase = await createServerSupabaseClient();

    // 1. Validate dispatch existence, assignment, and status
    const { data: dispatch, error: dspError } = await supabase
      .from("dispatches")
      .select("id, delivery_staff_id, status, dispatch_number, vehicle_number")
      .eq("id", input.dispatchId)
      .maybeSingle();

    if (dspError || !dispatch) {
      return {
        success: false,
        message: `Dispatch trip ${input.dispatchId} not found in database.`,
        error: "DISPATCH_NOT_FOUND",
      };
    }

    const isSuperAdmin = auth.profile?.role === "super_admin";
    const isAssignedDriver = dispatch.delivery_staff_id === auth.user.id;

    if (!isSuperAdmin && !isAssignedDriver) {
      return {
        success: false,
        message: "Unauthorized: You are not assigned to this delivery dispatch trip.",
        error: "FORBIDDEN",
      };
    }

    // 2. Reject location updates on concluded trips
    const inactiveStatuses = ["completed", "cancelled", "failed"];
    if (inactiveStatuses.includes(dispatch.status)) {
      return {
        success: false,
        message: `Cannot update GPS position for dispatch ${dispatch.dispatch_number}: Trip is already ${dispatch.status}.`,
        error: "TRIP_INACTIVE",
      };
    }

    // 3. Attempt database update via RPC
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_update_delivery_gps_location", {
      p_dispatch_id: input.dispatchId,
      p_latitude: input.latitude,
      p_longitude: input.longitude,
      p_accuracy: input.accuracy ?? null,
      p_speed: input.speed ?? null,
      p_heading: input.heading ?? null,
    });

    if (rpcError) {
      // If RPC is missing or fails, fall back to direct upsert on dispatch_tracking
      const { error: upsertErr } = await supabase
        .from("dispatch_tracking")
        .upsert(
          {
            dispatch_id: input.dispatchId,
            delivery_staff_id: dispatch.delivery_staff_id || auth.user.id,
            latitude: input.latitude,
            longitude: input.longitude,
            accuracy: input.accuracy ?? null,
            speed: input.speed ?? null,
            heading: input.heading ?? null,
            is_active: true,
            recorded_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          { onConflict: "dispatch_id" }
        );

      if (upsertErr) {
        // GPS failure must never throw unhandled fatal errors or crash
        console.warn("[GPS Tracking] Database location update failed:", upsertErr.message);
        return {
          success: false,
          message: `GPS location write failed: ${upsertErr.message}`,
          error: "DATABASE_WRITE_ERROR",
        };
      }
    }

    const recordedAt = rpcData?.recorded_at || new Date().toISOString();
    return {
      success: true,
      message: "GPS position recorded successfully.",
      data: {
        dispatchId: input.dispatchId,
        recordedAt,
      },
    };
  } catch (err: any) {
    console.warn("[GPS Tracking] Exception during GPS position update:", err?.message || err);
    return {
      success: false,
      message: err?.message || "Internal error recording vehicle position.",
      error: "INTERNAL_ERROR",
    };
  }
}

/**
 * Retrieves the latest GPS locations of all active delivery vehicles.
 * Strictly restricted to Super Admin and Factory Admin.
 * Strictly forbidden to Branch Admin.
 */
export async function getActiveDispatchesGpsAction(): Promise<ActionResult<ActiveVehicleGps[]>> {
  try {
    const auth = await validateGpsViewerAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Live GPS fleet tracking is restricted to Super Admin and Factory Headquarters.",
        error: auth.error || "FORBIDDEN",
      };
    }

    const supabase = await createServerSupabaseClient();

    // 1. Fetch active dispatches
    const { data: dispatchesData, error: dspErr } = await supabase
      .from("dispatches")
      .select(`
        id,
        dispatch_number,
        vehicle_number,
        status,
        delivery_staff_id,
        created_at,
        dispatched_at,
        profiles:delivery_staff_id (
          id,
          full_name,
          phone:id
        ),
        dispatch_orders (
          id,
          order_id,
          sequence,
          status,
          orders (
            id,
            order_number,
            branches (
              id,
              name,
              code
            )
          )
        )
      `)
      .in("status", ["in_transit", "loading", "scheduled"])
      .order("dispatched_at", { ascending: false });

    if (dspErr) {
      console.warn("[GPS Tracking] Error fetching active dispatches:", dspErr.message);
      return {
        success: false,
        message: `Failed to load active fleet dispatches: ${dspErr.message}`,
        error: "DISPATCHES_FETCH_FAILED",
      };
    }

    const activeDispatches = dispatchesData || [];
    if (activeDispatches.length === 0) {
      return {
        success: true,
        message: "No active dispatches currently on the road.",
        data: [],
      };
    }

    const activeDispatchIds = activeDispatches.map((d: any) => d.id);

    // 2. Fetch latest tracking coordinates
    const { data: trackingData, error: trackErr } = await supabase
      .from("dispatch_tracking")
      .select("dispatch_id, latitude, longitude, accuracy, speed, heading, is_active, recorded_at, updated_at")
      .in("dispatch_id", activeDispatchIds);

    const trackingMap = new Map<string, any>();
    if (!trackErr && trackingData) {
      trackingData.forEach((row: any) => {
        trackingMap.set(row.dispatch_id, row);
      });
    }

    const now = Date.now();

    // 3. Assemble ActiveVehicleGps list with staleness computation
    const result: ActiveVehicleGps[] = activeDispatches.map((dsp: any) => {
      const track = trackingMap.get(dsp.id);
      const profile = dsp.profiles;
      const driverName = profile?.full_name || "Logistics Driver";
      const manifestNum = `DSP-VRV-${String(dsp.dispatch_number).padStart(3, "0")}`;

      const stops = (dsp.dispatch_orders || []).sort((a: any, b: any) => a.sequence - b.sequence);
      const routeBranches = stops
        .map((s: any) => s.orders?.branches?.name?.replace(/\s*Branch/i, ""))
        .filter(Boolean);
      const routeSummary = routeBranches.join(" → ") || "Varavoor Regional Delivery Route";

      let currentLocation: GpsCoordinates | null = null;
      let lastUpdatedAt: string | null = null;
      let isGpsActive = false;
      let isStale = false;
      let staleSeconds = 0;

      if (track && track.latitude !== null && track.longitude !== null) {
        currentLocation = {
          latitude: Number(track.latitude),
          longitude: Number(track.longitude),
          accuracy: track.accuracy !== null ? Number(track.accuracy) : null,
          speed: track.speed !== null ? Number(track.speed) : null,
          heading: track.heading !== null ? Number(track.heading) : null,
        };
        lastUpdatedAt = track.updated_at || track.recorded_at;

        if (lastUpdatedAt) {
          const updateTime = new Date(lastUpdatedAt).getTime();
          const diffMs = now - updateTime;
          staleSeconds = Math.max(0, Math.round(diffMs / 1000));
          if (diffMs > GPS_STALE_THRESHOLD_MS) {
            isStale = true;
          }
        }

        isGpsActive = Boolean(track.is_active && !isStale);
      }

      return {
        dispatchId: dsp.id,
        manifestNumber: manifestNum,
        vehicleNumber: dsp.vehicle_number || "KL-08-REEFER",
        driverId: dsp.delivery_staff_id || "",
        driverName,
        driverPhone: "+91 94470 00000",
        status: (dsp.status === "in_transit" ? "in-transit" : dsp.status) as any,
        stopsCount: stops.length,
        routeSummary,
        currentLocation,
        lastUpdatedAt,
        isGpsActive,
        isStale,
        staleSeconds,
      };
    });

    return {
      success: true,
      message: `Retrieved ${result.length} active fleet vehicle(s).`,
      data: result,
    };
  } catch (err: any) {
    console.warn("[GPS Tracking] Exception fetching active dispatches GPS:", err?.message || err);
    return {
      success: false,
      message: err?.message || "Internal error loading fleet tracking data.",
      error: "INTERNAL_ERROR",
    };
  }
}

/**
 * Stops live GPS tracking for a dispatch trip upon trip completion or cancellation.
 */
export async function stopDeliveryGpsAction(
  dispatchId: string
): Promise<ActionResult<{ dispatchId: string }>> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Unauthorized.",
        error: auth.error || "FORBIDDEN",
      };
    }

    if (!dispatchId || !UUID_REGEX.test(dispatchId)) {
      return {
        success: false,
        message: "Invalid dispatch identifier format.",
        error: "INVALID_IDENTIFIER",
      };
    }

    const supabase = await createServerSupabaseClient();

    // Call RPC or delete tracking record directly
    const { error: rpcErr } = await supabase.rpc("rpc_stop_delivery_gps_tracking", {
      p_dispatch_id: dispatchId,
    });

    if (rpcErr) {
      await supabase.from("dispatch_tracking").delete().eq("dispatch_id", dispatchId);
    }

    return {
      success: true,
      message: "GPS tracking stopped for dispatch.",
      data: { dispatchId },
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "Failed to stop GPS tracking.",
      error: "INTERNAL_ERROR",
    };
  }
}

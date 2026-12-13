"use server";

import { revalidatePath } from "next/cache";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import {
  validateAuthenticatedAction,
  validateDeliveryStaffAction,
} from "@/lib/supabase/server-auth";
import { FleetVehicle } from "@/types/admin";
import type { ActionResult } from "./inventory";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapRowToFleetVehicle(row: {
  id: string;
  registration_number: string;
  model_or_type: string;
  capacity_crates: number;
  status: string;
}): FleetVehicle {
  const status =
    row.status === "in-service" || row.status === "maintenance"
      ? row.status
      : "available";
  return {
    id: row.id,
    registrationNumber: row.registration_number,
    modelOrType: row.model_or_type,
    capacityCrates: Number(row.capacity_crates) || 24,
    status,
  };
}

/**
 * Fetches all registered fleet vehicles from public.fleet_vehicles.
 */
export async function getFleetVehiclesAction(): Promise<ActionResult<FleetVehicle[]>> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: "Authentication required to view fleet vehicles.",
        error: "UNAUTHENTICATED",
      };
    }

    const supabase = await createServerSupabaseClient();
    const { data, error } = await supabase
      .from("fleet_vehicles")
      .select("id, registration_number, model_or_type, capacity_crates, status")
      .order("created_at", { ascending: false });

    if (error) {
      return {
        success: false,
        message: error.message || "Failed to load fleet vehicles.",
        error: error.code || "DB_ERROR",
      };
    }

    return {
      success: true,
      message: "Fleet vehicles loaded.",
      data: (data || []).map(mapRowToFleetVehicle),
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "Failed to load fleet vehicles.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Registers a new fleet vehicle in public.fleet_vehicles.
 * Allowed for Delivery Staff and Super Admin.
 */
export async function registerFleetVehicleAction(input: {
  registrationNumber: string;
  modelOrType?: string;
  capacityCrates?: number;
}): Promise<ActionResult<FleetVehicle>> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized || !auth.profile) {
      return {
        success: false,
        message: auth.message || "Delivery Staff or Super Admin authority required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    const reg = (input.registrationNumber || "").trim().toUpperCase();
    if (!reg) {
      return {
        success: false,
        message: "Vehicle registration number cannot be blank.",
        error: "VALIDATION_ERROR",
      };
    }

    const modelOrType = (input.modelOrType || "").trim() || "Insulated Reefer Van";
    const capacityCrates =
      input.capacityCrates && Number.isFinite(input.capacityCrates) && input.capacityCrates > 0
        ? Math.round(input.capacityCrates)
        : 24;

    const supabase = await createServerSupabaseClient();
    const { data, error } = await supabase
      .from("fleet_vehicles")
      .insert({
        registration_number: reg,
        model_or_type: modelOrType,
        capacity_crates: capacityCrates,
        status: "available",
        created_by: auth.profile.id,
      })
      .select("id, registration_number, model_or_type, capacity_crates, status")
      .single();

    if (error || !data) {
      const isDuplicate = error?.code === "23505" || error?.message?.includes("duplicate");
      return {
        success: false,
        message: isDuplicate
          ? `Vehicle with registration ${reg} already exists.`
          : error?.message || "Failed to register vehicle.",
        error: isDuplicate ? "DUPLICATE_REGISTRATION" : error?.code || "DB_ERROR",
      };
    }

    try {
      revalidatePath("/admin/delivery");
      revalidatePath("/admin/super-admin");
    } catch {
      // Ignore outside request context
    }

    return {
      success: true,
      message: `Vehicle ${reg} registered successfully.`,
      data: mapRowToFleetVehicle(data),
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "Failed to register vehicle.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Updates an existing fleet vehicle in public.fleet_vehicles.
 * Allowed for Delivery Staff and Super Admin.
 */
export async function updateFleetVehicleAction(
  id: string,
  input: {
    registrationNumber: string;
    modelOrType?: string;
    capacityCrates?: number;
    status?: FleetVehicle["status"];
  }
): Promise<ActionResult<FleetVehicle>> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Delivery Staff or Super Admin authority required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    if (!id || !UUID_REGEX.test(id)) {
      return {
        success: false,
        message: "Invalid vehicle identifier.",
        error: "INVALID_UUID",
      };
    }

    const reg = (input.registrationNumber || "").trim().toUpperCase();
    if (!reg) {
      return {
        success: false,
        message: "Vehicle registration number cannot be blank.",
        error: "VALIDATION_ERROR",
      };
    }

    if (input.status !== undefined && !["available", "in-service", "maintenance"].includes(input.status)) {
      return { success: false, message: "Select a valid fleet status.", error: "VALIDATION_ERROR" };
    }

    const modelOrType = (input.modelOrType || "").trim() || "Reefer Van";
    const capacityCrates =
      input.capacityCrates && Number.isFinite(input.capacityCrates) && input.capacityCrates > 0
        ? Math.round(input.capacityCrates)
        : 24;

    const supabase = await createServerSupabaseClient();
    const { data, error } = await supabase
      .from("fleet_vehicles")
      .update({
        registration_number: reg,
        model_or_type: modelOrType,
        capacity_crates: capacityCrates,
        status: input.status,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .select("id, registration_number, model_or_type, capacity_crates, status")
      .single();

    if (error || !data) {
      const isDuplicate = error?.code === "23505" || error?.message?.includes("duplicate");
      return {
        success: false,
        message: isDuplicate
          ? `Another vehicle with registration ${reg} already exists.`
          : error?.message || "Failed to update vehicle details.",
        error: isDuplicate ? "DUPLICATE_REGISTRATION" : error?.code || "DB_ERROR",
      };
    }

    try {
      revalidatePath("/admin/delivery");
      revalidatePath("/admin/super-admin");
    } catch {
      // Ignore outside request context
    }

    return {
      success: true,
      message: `Vehicle ${reg} details updated.`,
      data: mapRowToFleetVehicle(data),
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "Failed to update vehicle details.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Deletes a fleet vehicle from public.fleet_vehicles.
 * Allowed for Delivery Staff and Super Admin.
 */
export async function deleteFleetVehicleAction(id: string): Promise<ActionResult> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Delivery Staff or Super Admin authority required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    if (!id || !UUID_REGEX.test(id)) {
      return {
        success: false,
        message: "Invalid vehicle identifier.",
        error: "INVALID_UUID",
      };
    }

    const supabase = await createServerSupabaseClient();
    const { error } = await supabase.from("fleet_vehicles").delete().eq("id", id);

    if (error) {
      return {
        success: false,
        message: error.message || "Failed to remove vehicle.",
        error: error.code || "DB_ERROR",
      };
    }

    try {
      revalidatePath("/admin/delivery");
      revalidatePath("/admin/super-admin");
    } catch {
      // Ignore outside request context
    }

    return {
      success: true,
      message: "Vehicle removed successfully.",
    };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "Failed to remove vehicle.",
      error: "SERVER_ERROR",
    };
  }
}

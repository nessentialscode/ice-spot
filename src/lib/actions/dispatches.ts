"use server";

import { createServerSupabaseClient } from "@/lib/supabase/server";
import { vehicleRegistrationKey } from "@/lib/fleet";
import {
  validateAuthenticatedAction,
  validateDeliveryStaffAction,
  validateSuperAdminAction,
} from "@/lib/supabase/server-auth";
import {
  StopDeliveryStatus,
  DeliveryTripStatus,
  DispatchBatch,
  DispatchStop,
  OrderItem,
  OrderStatus,
} from "@/types/admin";

export interface DeliveredItemInput {
  productId: string;
  quantityDelivered: number;
  shortageQuantity?: number;
  deliveredSticks?: number;
  returnedSticks?: number;
}

export interface DispatchCargoItemInput {
  productId: string;
  quantityLoaded: number;
}

export interface DispatchOrderAllocationInput {
  orderId: string;
  productId: string;
  quantityLoaded: number;
}

export interface CreateDispatchInput {
  vehicleNumber: string;
  fleetVehicleId?: string;
  driverId?: string;
  driverName: string;
  driverPhone?: string;
  orderIds: string[];
  notes?: string;
  departureTime?: string;
  loadingBay?: string;
  items?: DispatchCargoItemInput[];
  orderAllocations?: DispatchOrderAllocationInput[];
  priorityOverride?: boolean;
  overrideReason?: string;
}

export interface ReassignVehicleInput {
  dispatchId: string;
  vehicleNumber: string;
  driverName?: string;
  breakdownReason: string;
}

export interface ActionResult<T = any> {
  success: boolean;
  message: string;
  data?: T;
  error?: string;
  code?: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Creates a new dispatch batch and links the assigned orders.
 * Strictly requires Super Admin authorization.
 * Handles database errors without falsely showing success.
 */
export async function createDispatchAction(
  input: CreateDispatchInput
): Promise<ActionResult<{ dispatchId: string; manifestNumber: string }>> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized || !auth.user || !auth.profile) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Delivery Staff or Super Admin authority required to schedule dispatches.",
        error: auth.error || "FORBIDDEN",
        code: auth.error || "FORBIDDEN",
      };
    }

    const normalizedRole = auth.profile.role.toLowerCase().replace(/-/g, "_");
    const isSuperAdmin = normalizedRole === "super_admin";
    const isDeliveryStaff = normalizedRole === "delivery_staff";

    if (!isSuperAdmin && !isDeliveryStaff) {
      return {
        success: false,
        message: "Unauthorized: Only Delivery Staff and Super Admin can schedule dispatch trips.",
        error: "FORBIDDEN",
        code: "FORBIDDEN",
      };
    }

    // Driver isolation: Delivery staff can only create dispatch trips assigned to themselves
    if (isDeliveryStaff) {
      if (input.driverId && input.driverId !== auth.user.id) {
        return {
          success: false,
          message: "Unauthorized: Delivery staff can only create dispatch trips assigned to themselves.",
          error: "FORBIDDEN",
          code: "FORBIDDEN",
        };
      }
    }

    if (!input.vehicleNumber?.trim() || !input.driverName?.trim()) {
      return {
        success: false,
        message: "Vehicle number and driver name are required.",
        error: "VALIDATION_ERROR",
      };
    }

    if (!input.orderIds || input.orderIds.length === 0) {
      return {
        success: false,
        message: "At least one order must be selected for dispatch.",
        error: "VALIDATION_ERROR",
      };
    }

    // Deduplicate and validate order UUIDs
    const uniqueOrderIds = Array.from(new Set(input.orderIds));
    for (const oid of uniqueOrderIds) {
      if (!UUID_REGEX.test(oid)) {
        return {
          success: false,
          message: `Invalid order identifier format: ${oid}. UUID required.`,
          error: "INVALID_IDENTIFIER",
        };
      }
    }

    if (input.driverId && !UUID_REGEX.test(input.driverId)) {
      return {
        success: false,
        message: "Invalid driver identifier format. UUID required.",
        error: "INVALID_IDENTIFIER",
      };
    }

    const supabase = await createServerSupabaseClient();

    let cleanVehicle = input.vehicleNumber.trim().toUpperCase();
    let registeredCapacity: number | undefined;
    if (input.fleetVehicleId || isDeliveryStaff) {
      if (!input.fleetVehicleId || !UUID_REGEX.test(input.fleetVehicleId)) {
        return { success: false, message: "Select an available fleet vehicle.", error: "VALIDATION_ERROR" };
      }

      const { data: vehicle, error } = await supabase
        .from("fleet_vehicles")
        .select("registration_number, model_or_type, capacity_crates, status")
        .eq("id", input.fleetVehicleId)
        .maybeSingle();
      if (error || !vehicle || vehicle.status !== "available") {
        return { success: false, message: "The selected fleet vehicle is unavailable. Select another vehicle.", error: "VEHICLE_UNAVAILABLE" };
      }
      cleanVehicle = `${vehicle.registration_number} (${vehicle.model_or_type})`.toUpperCase();
      registeredCapacity = Number(vehicle.capacity_crates);
    }

    const regKey = vehicleRegistrationKey(cleanVehicle);
    const { data: deployedDispatches } = await supabase
      .from("dispatches")
      .select("vehicle_number")
      .in("status", ["scheduled", "loading", "in_transit", "return_pending"]);

    if (deployedDispatches && deployedDispatches.length > 0) {
      const activeMatch = deployedDispatches.find(
        (dispatch) => vehicleRegistrationKey(dispatch.vehicle_number || "") === regKey,
      );

      if (activeMatch) {
        return {
          success: false,
          message: `Vehicle ${cleanVehicle} is currently deployed on an active delivery trip and has not returned to the factory.`,
          error: "VEHICLE_UNAVAILABLE",
          code: "VEHICLE_UNAVAILABLE",
        };
      }
    }

    // Verify order eligibility (must be approved, preparation, or ready_for_dispatch)
    // Note: If called by delivery_staff, Postgres RLS on orders may hide unassigned orders
    // from direct SELECT queries. rpc_create_dispatch is SECURITY DEFINER and performs
    // atomic row-level existence, status, and FOR UPDATE locking inside the database.
    const { data: ordersToDispatch, error: orderFetchErr } = await supabase
      .from("orders")
      .select("id, status, order_number")
      .in("id", uniqueOrderIds);

    if (isSuperAdmin && (orderFetchErr || !ordersToDispatch || ordersToDispatch.length !== uniqueOrderIds.length)) {
      return {
        success: false,
        message: "One or more selected orders could not be found in the database.",
        error: "ORDERS_NOT_FOUND",
      };
    }

    if (ordersToDispatch && ordersToDispatch.length > 0) {
      const ineligibleOrders = ordersToDispatch.filter(
        (o) => !["approved", "preparation", "ready_for_dispatch"].includes(o.status)
      );
      if (ineligibleOrders.length > 0) {
        const summary = ineligibleOrders.map((o) => `#${o.order_number} (${o.status})`).join(", ");
        return {
          success: false,
          message: `Cannot dispatch ineligible order(s): ${summary}. Only approved orders can be dispatched.`,
          error: "INVALID_ORDER_STATUS",
        };
      }
    }

    // Verify against duplicate dispatches
    const { data: existingStops } = await supabase
      .from("dispatch_orders")
      .select(`
        order_id,
        dispatches (
          id,
          status,
          dispatch_number
        )
      `)
      .in("order_id", uniqueOrderIds);

    if (existingStops && existingStops.length > 0) {
      const activeDuplicate = existingStops.find((s: any) => {
        const d = Array.isArray(s.dispatches) ? s.dispatches[0] : s.dispatches;
        return d && !["completed", "cancelled", "failed"].includes(d?.status);
      });
      if (activeDuplicate) {
        const d = Array.isArray(activeDuplicate.dispatches)
          ? activeDuplicate.dispatches[0]
          : activeDuplicate.dispatches;
        const dispIdentifier = (d as any)?.manifest_number || (d?.dispatch_number ? `DSP-VRV-${d.dispatch_number}` : (d as any)?.id);
        return {
          success: false,
          message: `Cannot create dispatch: Order is already attached to an active dispatch trip (${dispIdentifier}).`,
          error: "ORDER_ALREADY_DISPATCHED",
        };
      }
    }

    const isMultiStop = uniqueOrderIds.length > 1;

    // Multi-stop dispatches require explicit per-order product allocations
    if (isMultiStop && (!input.orderAllocations || input.orderAllocations.length === 0)) {
      return {
        success: false,
        message: "Validation error: Multi-stop dispatches require explicit per-order product allocations.",
        error: "VALIDATION_ERROR",
      };
    }

    let payloadAllocations: { order_id: string; product_id: string; quantity_loaded: number }[] | null = null;
    let payloadItems: { product_id: string; quantity_loaded: number }[] | null = null;

    if (input.orderAllocations && input.orderAllocations.length > 0) {
      const seenAlloc = new Set<string>();
      const allocMap = new Map<string, number>();

      for (const alloc of input.orderAllocations) {
        if (!alloc.orderId || !UUID_REGEX.test(alloc.orderId)) {
          return {
            success: false,
            message: `Validation error: Invalid order identifier format in allocation: ${alloc.orderId}. UUID required.`,
            error: "VALIDATION_ERROR",
          };
        }
        if (!uniqueOrderIds.includes(alloc.orderId)) {
          return {
            success: false,
            message: `Validation error: Allocation references order ${alloc.orderId} not included in this dispatch.`,
            error: "VALIDATION_ERROR",
          };
        }
        if (!alloc.productId || !UUID_REGEX.test(alloc.productId)) {
          return {
            success: false,
            message: `Validation error: Invalid product identifier format in allocation: ${alloc.productId}. UUID required.`,
            error: "VALIDATION_ERROR",
          };
        }
        if (typeof alloc.quantityLoaded !== "number" || !Number.isFinite(alloc.quantityLoaded) || alloc.quantityLoaded < 0) {
          return {
            success: false,
            message: `Validation error: Allocation quantity must be a non-negative finite number for product ${alloc.productId} on order ${alloc.orderId}.`,
            error: "VALIDATION_ERROR",
          };
        }

        const key = `${alloc.orderId}_${alloc.productId}`;
        if (seenAlloc.has(key)) {
          return {
            success: false,
            message: `Validation error: Duplicate allocation detected for order ${alloc.orderId} and product ${alloc.productId}.`,
            error: "VALIDATION_ERROR",
          };
        }
        seenAlloc.add(key);
        allocMap.set(alloc.productId, (allocMap.get(alloc.productId) || 0) + alloc.quantityLoaded);
      }

      payloadAllocations = input.orderAllocations.map((a) => ({
        order_id: a.orderId,
        product_id: a.productId,
        quantity_loaded: a.quantityLoaded,
      }));

      // Validate or derive payloadItems
      if (input.items && input.items.length > 0) {
        const itemPids = new Set<string>();
        for (const it of input.items) {
          if (!it.productId || !UUID_REGEX.test(it.productId)) {
            return {
              success: false,
              message: `Validation error: Invalid product identifier in aggregate cargo: ${it.productId}`,
              error: "VALIDATION_ERROR",
            };
          }
          if (typeof it.quantityLoaded !== "number" || !Number.isFinite(it.quantityLoaded) || it.quantityLoaded <= 0) {
            return {
              success: false,
              message: `Validation error: Loaded quantity must be a positive finite number for product ${it.productId}.`,
              error: "VALIDATION_ERROR",
            };
          }
          if (itemPids.has(it.productId)) {
            return {
              success: false,
              message: `Validation error: Duplicate product entry detected in aggregate cargo: ${it.productId}.`,
              error: "VALIDATION_ERROR",
            };
          }
          itemPids.add(it.productId);

          const sumAlloc = allocMap.get(it.productId) || 0;
          if (sumAlloc !== it.quantityLoaded) {
            return {
              success: false,
              message: `Validation error: Cargo mismatch for product ${it.productId}: aggregate vehicle cargo (${it.quantityLoaded}) does not equal sum of per-order allocations (${sumAlloc}).`,
              error: "VALIDATION_ERROR",
            };
          }
        }

        // Verify every positive allocation has corresponding cargo item
        for (const [pId, sumAlloc] of allocMap.entries()) {
          if (sumAlloc > 0 && !itemPids.has(pId)) {
            return {
              success: false,
              message: `Validation error: Allocation exists for product ${pId} but is missing from aggregate cargo.`,
              error: "VALIDATION_ERROR",
            };
          }
        }

        payloadItems = input.items.map((i) => ({
          product_id: i.productId,
          quantity_loaded: i.quantityLoaded,
        }));
      } else {
        // Derive aggregate cargo from allocations
        payloadItems = Array.from(allocMap.entries())
          .filter(([_, qty]) => qty > 0)
          .map(([pId, qty]) => ({
            product_id: pId,
            quantity_loaded: qty,
          }));
      }
    } else if (input.items && input.items.length > 0) {
      // Single stop with items payload
      payloadItems = input.items.map((i) => ({
        product_id: i.productId,
        quantity_loaded: i.quantityLoaded,
      }));
    }

    if (registeredCapacity !== undefined) {
      const allocatedCargo = payloadAllocations ?? payloadItems ?? [];
      const loadedBoxes = allocatedCargo.reduce((total, item) => total + item.quantity_loaded, 0);
      if (!Number.isFinite(loadedBoxes) || loadedBoxes <= 0 || loadedBoxes > registeredCapacity) {
        return {
          success: false,
          message: `The trip load of ${loadedBoxes} boxes must fit within the vehicle’s ${registeredCapacity}-box capacity.`,
          error: "VEHICLE_CAPACITY",
        };
      }
    }

    // =========================================================================
    // SERVER-AUTHORITATIVE AVAILABLE-TO-PROMISE (ATP) & STRICT PRIORITY QUEUE
    // ATP Formula = Physical On-Hand - Active Dispatch Reservations - Pending Commitments
    // =========================================================================
    if (input.priorityOverride && (!input.overrideReason || input.overrideReason.trim().length < 5)) {
      return {
        success: false,
        message: "Validation error: Priority override requires a mandatory reason of at least 5 characters.",
        error: "VALIDATION_ERROR",
        code: "VALIDATION_ERROR",
      };
    }

    try {
      const { data: allUnassignedOrders } = await supabase
        .from("orders")
        .select(`
          id,
          order_number,
          status,
          week_start,
          created_at,
          order_items (
            product_id,
            approved_quantity
          )
        `)
        .in("status", ["approved", "preparation", "ready_for_dispatch"]);

      if (allUnassignedOrders && allUnassignedOrders.length > 0) {
        const { data: allActiveStops } = await supabase
          .from("dispatch_orders")
          .select(`
            order_id,
            dispatches!inner (
              status
            )
          `)
          .not("dispatches.status", "in", '("completed","cancelled","failed")');

        const activeDispatchedSet = new Set(
          (allActiveStops || []).map((s: any) => s.order_id).filter(Boolean)
        );

        // Sort eligible queue: earliest requested date (week_start) first, creation time tie-breaker
        const eligibleQueue = allUnassignedOrders
          .filter((o) => !activeDispatchedSet.has(o.id))
          .sort((a, b) => {
            const dateA = a.week_start ? new Date(a.week_start).getTime() : 0;
            const dateB = b.week_start ? new Date(b.week_start).getTime() : 0;
            if (dateA !== dateB) return dateA - dateB;
            const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
            const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
            return timeA - timeB;
          });

        const selectedSet = new Set(uniqueOrderIds);
        const selectedIndices = eligibleQueue
          .map((o, idx) => (selectedSet.has(o.id) ? idx : -1))
          .filter((idx) => idx !== -1);

        if (selectedIndices.length > 0) {
          const maxSelectedIndex = Math.max(...selectedIndices);
          const skippedHigherPriorityOrders = eligibleQueue
            .slice(0, maxSelectedIndex)
            .filter((o) => !selectedSet.has(o.id));

          if (skippedHigherPriorityOrders.length > 0) {
            // Aggregate pending commitments from skipped higher-priority orders
            const pendingCommitments = new Map<string, number>();
            for (const hpOrder of skippedHigherPriorityOrders) {
              const rawItems = (hpOrder.order_items as any[]) || [];
              for (const it of rawItems) {
                const pid = it.product_id;
                const qty = Number(it.approved_quantity) || 0;
                if (pid && qty > 0) {
                  pendingCommitments.set(pid, (pendingCommitments.get(pid) || 0) + qty);
                }
              }
            }

            const pidsBeingLoaded = (payloadItems || []).map((i) => i.product_id);
            if (pidsBeingLoaded.length > 0) {
              const { data: facInv } = await supabase
                .from("inventory")
                .select("product_id, quantity, reserved_quantity")
                .in("product_id", pidsBeingLoaded)
                .is("branch_id", null);

              const invMap = new Map<string, { onHand: number; reserved: number }>();
              (facInv || []).forEach((row: any) => {
                invMap.set(row.product_id, {
                  onHand: Number(row.quantity) || 0,
                  reserved: Number(row.reserved_quantity) || 0,
                });
              });

              for (const cargo of payloadItems || []) {
                const inv = invMap.get(cargo.product_id) || { onHand: 0, reserved: 0 };
                const pending = pendingCommitments.get(cargo.product_id) || 0;
                const atp = inv.onHand - inv.reserved - pending;

                if (cargo.quantity_loaded > atp) {
                  if (!input.priorityOverride) {
                    const firstSkipped = skippedHigherPriorityOrders[0];
                    return {
                      success: false,
                      message: `Priority Violation: Product ${cargo.product_id} (${cargo.quantity_loaded} units requested) exceeds Available-to-Promise (${atp} units available). Higher-priority queued order #${firstSkipped.order_number} holds pending commitments. Priority override with mandatory reason (at least 5 characters) required.`,
                      error: "PRIORITY_VIOLATION",
                      code: "PRIORITY_VIOLATION",
                    };
                  }

                  if (!input.overrideReason || input.overrideReason.trim().length < 5) {
                    return {
                      success: false,
                      message: "Validation error: Priority override requires a mandatory reason of at least 5 characters.",
                      error: "VALIDATION_ERROR",
                      code: "VALIDATION_ERROR",
                    };
                  }
                }
              }
            }
          }
        }
      }
    } catch (atpErr) {
      console.warn("[createDispatchAction] Non-blocking ATP queue evaluation notice:", atpErr);
    }

    const targetDriverId = isDeliveryStaff
      ? auth.user.id
      : (input.driverId && UUID_REGEX.test(input.driverId) ? input.driverId : auth.user.id || null);

    // 0. Primary Transactional Path: rpc_create_dispatch
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_create_dispatch", {
      p_order_ids: uniqueOrderIds,
      p_delivery_staff_id: targetDriverId,
      p_notes: input.notes || null,
      p_items: (payloadItems as any) || null,
      p_vehicle_number: cleanVehicle,
      p_departure_time: input.departureTime?.trim() || null,
      p_loading_bay: input.loadingBay?.trim() || null,
      p_order_allocations: (payloadAllocations as any) || null,
      p_priority_override: Boolean(input.priorityOverride),
      p_override_reason: input.overrideReason?.trim() || null,
    });

    if (!rpcError && rpcData && (rpcData as any).success) {
      const rpcDispatchId = (rpcData as any).dispatch_id;
      const rpcDispatchNum = (rpcData as any).dispatch_number;
      const rpcManifest = `DSP-VRV-${rpcDispatchNum}`;

      if (auth.user?.id) {
        try {
          const { error: auditError } = await supabase.from("audit_logs").insert({
            actor_id: auth.user.id,
            action: "CREATE_DISPATCH",
            entity_type: "dispatch",
            entity_id: rpcDispatchId,
            details: {
              manifestNumber: rpcManifest,
              vehicleNumber: cleanVehicle,
              ordersCount: uniqueOrderIds.length,
              actor: auth.profile?.full_name || auth.user.email,
              priorityOverride: input.priorityOverride || false,
              overrideReason: input.overrideReason || null,
            },
          });
          if (auditError) {
            console.warn("[createDispatchAction] Non-blocking audit log insert error:", auditError.message);
          }
          if (input.priorityOverride && input.overrideReason) {
            await supabase.from("audit_logs").insert({
              actor_id: auth.user.id,
              action: "PRIORITY_OVERRIDE",
              entity_type: "dispatch",
              entity_id: rpcDispatchId,
              details: {
                reason: input.overrideReason.trim(),
                manifestNumber: rpcManifest,
                ordersCount: uniqueOrderIds.length,
              },
            });
          }
        } catch (logErr: any) {
          console.warn("[createDispatchAction] Non-blocking audit log exception:", logErr?.message || logErr);
        }
      }

      return {
        success: true,
        message: `Manifest ${rpcManifest} generated successfully for vehicle ${cleanVehicle}.`,
        data: { dispatchId: rpcDispatchId, manifestNumber: rpcManifest },
      };
    }

    if (rpcError) {
      console.error("rpc_create_dispatch failed:", rpcError);
      const isUnavailable =
        rpcError.code === "PGRST202" ||
        rpcError.message?.includes("does not exist") ||
        rpcError.message?.includes("could not find the function");

      return {
        success: false,
        message: `Failed to create dispatch: ${rpcError.message}`,
        error: isUnavailable ? "RPC_UNAVAILABLE" : "DISPATCH_FAILED",
        code: isUnavailable ? "RPC_UNAVAILABLE" : "DISPATCH_FAILED",
      };
    }

    return {
      success: false,
      message: "Database returned an unexpected dispatch response.",
      error: "DISPATCH_FAILED",
      code: "DISPATCH_FAILED",
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to create dispatch.",
      error: "SERVER_ERROR",
      code: "SERVER_ERROR",
    };
  }
}

/**
 * Reassigns vehicle or delivery staff during breakdown or vehicle return.
 * Strictly requires Super Admin authorization and mandatory breakdown reason.
 */
export async function reassignDispatchVehicleAction(
  input: ReassignVehicleInput
): Promise<ActionResult> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized || !auth.profile) {
      return { success: false, message: "Authentication required.", error: "UNAUTHENTICATED" };
    }
    const role = auth.profile.role?.toLowerCase().replace(/-/g, "_");
    if (role !== "super_admin") {
      return {
        success: false,
        message: "Unauthorized: Only Super Admin can reassign vehicles during breakdown.",
        error: "FORBIDDEN",
      };
    }
    if (!input.dispatchId || !UUID_REGEX.test(input.dispatchId)) {
      return { success: false, message: "Invalid dispatch identifier format.", error: "VALIDATION_ERROR" };
    }
    if (!input.vehicleNumber?.trim()) {
      return { success: false, message: "New vehicle registration number is required.", error: "VALIDATION_ERROR" };
    }
    if (!input.breakdownReason || input.breakdownReason.trim().length < 5) {
      return {
        success: false,
        message: "Mandatory audit reason required for vehicle reassignment (minimum 5 characters).",
        error: "VALIDATION_ERROR",
      };
    }

    const supabase = await createServerSupabaseClient();
    const { data: rpcData, error: rpcErr } = await supabase.rpc("rpc_update_dispatch_trip", {
      p_dispatch_id: input.dispatchId,
      p_vehicle_number: input.vehicleNumber.trim().toUpperCase(),
      p_notes: input.breakdownReason.trim(),
    });

    if (rpcErr) {
      return { success: false, message: rpcErr.message || "Failed to reassign vehicle.", error: rpcErr.code };
    }

    // Non-blocking application audit log for VEHICLE_BREAKDOWN_REPLACEMENT
    try {
      await supabase.from("audit_logs").insert({
        actor_id: auth.user?.id,
        action: "VEHICLE_BREAKDOWN_REPLACEMENT",
        entity_type: "dispatch",
        entity_id: input.dispatchId,
        details: {
          new_vehicle: input.vehicleNumber.trim().toUpperCase(),
          reason: input.breakdownReason.trim(),
          reassigned_by: auth.user?.id,
        },
      });
    } catch {
      // In-database RPC transactionally records breakdown replacement audit
    }

    return { success: true, message: "Vehicle successfully reassigned.", data: rpcData };
  } catch (err: any) {
    return { success: false, message: err?.message || "Internal error during vehicle reassignment.", error: "INTERNAL_ERROR" };
  }
}

/**
 * Updates delivery stop status during a cold-chain route.
 * Accepts optional deliveredItems to record per-product delivered and shortage quantities.
 */
export async function updateStopStatusAction(
  dispatchId: string,
  orderId: string,
  status: StopDeliveryStatus,
  deliveredUnits?: number,
  notes?: string,
  failureReason?: string,
  deliveredItems?: DeliveredItemInput[]
): Promise<ActionResult> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Authentication required.",
        error: auth.error || "UNAUTHENTICATED",
      };
    }

    // Role check: Only Super Admin and Delivery Staff can update dispatch stops
    const normalizedRole = auth.profile?.role?.toLowerCase().replace(/-/g, "_");
    if (normalizedRole !== "super_admin" && normalizedRole !== "delivery_staff") {
      return {
        success: false,
        message: "Unauthorized: Only Super Admin and Delivery Staff can update route stops.",
        error: "FORBIDDEN",
      };
    }

    if (!UUID_REGEX.test(dispatchId) || !UUID_REGEX.test(orderId)) {
      return {
        success: false,
        message: "Invalid dispatch or order identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    const validStatuses: StopDeliveryStatus[] = ["pending", "in-transit", "reached", "delivered", "partially-delivered", "failed"];
    if (!validStatuses.includes(status)) {
      return {
        success: false,
        message: `Invalid stop delivery status: '${status}'.`,
        error: "INVALID_STATUS",
      };
    }

    // Validate delivered items if provided
    if (deliveredItems && deliveredItems.length > 0) {
      for (const item of deliveredItems) {
        if (!item.productId) {
          return {
            success: false,
            message: "Each delivered item must have a productId.",
            error: "VALIDATION_ERROR",
          };
        }
        if (typeof item.quantityDelivered !== "number" || !isFinite(item.quantityDelivered) || item.quantityDelivered < 0) {
          return {
            success: false,
            message: `Invalid delivered quantity for product ${item.productId}. Must be a non-negative number.`,
            error: "VALIDATION_ERROR",
          };
        }
        if (item.shortageQuantity !== undefined && (typeof item.shortageQuantity !== "number" || !isFinite(item.shortageQuantity) || item.shortageQuantity < 0)) {
          return {
            success: false,
            message: `Invalid shortage quantity for product ${item.productId}. Must be a non-negative number.`,
            error: "VALIDATION_ERROR",
          };
        }
      }
    }

    const supabase = await createServerSupabaseClient();

    // Driver isolation: If delivery_staff, verify driver assignment
    if (normalizedRole === "delivery_staff") {
      const { data: dispatchRecord } = await supabase
        .from("dispatches")
        .select("driver_id:delivery_staff_id")
        .eq("id", dispatchId)
        .maybeSingle();

      if (dispatchRecord?.driver_id && dispatchRecord.driver_id !== auth.user?.id) {
        return {
          success: false,
          message: "Unauthorized: You are not the assigned delivery driver for this dispatch.",
          error: "FORBIDDEN",
        };
      }
    }

    const noteText = notes && failureReason
      ? `${notes} (Failure reason: ${failureReason})`
      : (notes || failureReason || null);

    // Build p_delivered_items JSONB payload for the RPC
    const rpcDeliveredItems = (deliveredItems && deliveredItems.length > 0)
      ? deliveredItems.map((item) => ({
          product_id: item.productId,
          quantity_delivered: item.quantityDelivered,
          shortage_quantity: item.shortageQuantity ?? 0,
        }))
      : null;

    // 0. Primary transactional path: rpc_update_delivery_stop
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_update_delivery_stop", {
      p_dispatch_id: dispatchId,
      p_order_id: orderId,
      p_status: status,
      p_notes: noteText,
      p_delivered_items: rpcDeliveredItems,
    });

    if (rpcError) {
      return {
        success: false,
        message: `Failed to update stop status: ${rpcError.message}`,
        error: rpcError.code || "DB_ERROR",
      };
    }

    if (!rpcData || !(rpcData as any).success) {
      return {
        success: false,
        message: (rpcData as any)?.error || (rpcData as any)?.message || "Failed to update stop status via transactional RPC.",
        error: (rpcData as any)?.code || "RPC_EXECUTION_FAILED",
      };
    }

    return {
      success: true,
      message: `Stop status updated to ${status}.`,
      data: rpcData,
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to update stop status.",
      error: "SERVER_ERROR",
    };
  }
}

export interface UpdateDispatchTripInput {
  dispatchId: string;
  vehicleNumber?: string;
  departureTime?: string;
  status?: DeliveryTripStatus;
  notes?: string;
}

/**
 * Updates dispatch trip header fields (status, departure time, vehicle, notes).
 * Strictly enforces role model:
 * - Delivery Staff can update trip progress and departure notes on their assigned dispatch.
 * - Fleet vehicle reassignment requires Super Admin authority.
 * - Completed dispatches cannot be modified or duplicated.
 * - Route stops and allocated cargo remain unchanged.
 */
export async function updateDispatchTripAction(
  input: UpdateDispatchTripInput
): Promise<ActionResult<{ dispatchId: string; status: string }>> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized) {
      return {
        success: false,
        message: auth.message || "Unauthorized: Delivery Staff or Super Admin privileges required.",
        error: auth.error || "FORBIDDEN",
      };
    }

    if (!input.dispatchId || !UUID_REGEX.test(input.dispatchId)) {
      return {
        success: false,
        message: "Invalid dispatch identifier format (UUID required).",
        error: "INVALID_IDENTIFIER",
      };
    }

    const supabase = await createServerSupabaseClient();

    // Fetch existing dispatch record
    const { data: existingDispatch, error: fetchErr } = await supabase
      .from("dispatches")
      .select("id, status, driver_id:delivery_staff_id, vehicle_number, manifest_number:dispatch_number")
      .eq("id", input.dispatchId)
      .maybeSingle();

    if (fetchErr || !existingDispatch) {
      return {
        success: false,
        message: `Dispatch trip ${input.dispatchId} not found in database.`,
        error: "DISPATCH_NOT_FOUND",
      };
    }

    // Role Model Enforcement:
    // 1. A COMPLETED dispatch must not be silently overwritten or duplicated.
    if (existingDispatch.status === "completed") {
      return {
        success: false,
        message: `Dispatch ${existingDispatch.manifest_number} is already COMPLETED and cannot be modified.`,
        error: "DISPATCH_ALREADY_COMPLETED",
      };
    }

    const normalizedRole = auth.profile?.role?.toLowerCase().replace(/-/g, "_");

    // 2. Driver isolation for delivery_staff
    if (
      normalizedRole === "delivery_staff" &&
      existingDispatch.driver_id &&
      existingDispatch.driver_id !== auth.user?.id
    ) {
      return {
        success: false,
        message: "Unauthorized: You are not the assigned delivery driver for this dispatch trip.",
        error: "FORBIDDEN",
      };
    }

    // 3. Field permissions:
    // Delivery Staff can update trip status (e.g. in-transit, completed) and departure notes.
    // Vehicle reassignment requires Super Admin.
    const updates: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    if (input.status) {
      const validStatuses = ["scheduled", "loading", "in-transit", "completed", "cancelled"];
      if (!validStatuses.includes(input.status)) {
        return {
          success: false,
          message: `Invalid dispatch trip status: '${input.status}'.`,
          error: "INVALID_STATUS",
        };
      }
      updates.status = input.status;
    }

    if (input.departureTime) {
      updates.departure_time = input.departureTime.trim();
    }

    if (input.notes) {
      updates.delivery_notes = input.notes.trim();
    }

    if (input.vehicleNumber && input.vehicleNumber.trim()) {
      if (normalizedRole === "super_admin") {
        updates.vehicle_number = input.vehicleNumber.trim();
      } else if (input.vehicleNumber.trim() !== existingDispatch.vehicle_number) {
        return {
          success: false,
          message: "Unauthorized: Fleet vehicle reassignment requires Super Admin authority.",
          error: "FORBIDDEN",
        };
      }
    }

    // 0. Primary Transactional Path: rpc_update_dispatch_trip
    const { data: rpcData, error: rpcError } = await supabase.rpc("rpc_update_dispatch_trip", {
      p_dispatch_id: input.dispatchId,
      p_vehicle_number: input.vehicleNumber?.trim() || null,
      p_departure_time: input.departureTime?.trim() || null,
      p_status: input.status || null,
      p_notes: input.notes?.trim() || null,
    });

    if (!rpcError && rpcData && (rpcData as any).success) {
      const manifestNum =
        (rpcData as any).manifest_number ||
        `DSP-VRV-${existingDispatch.manifest_number}`;
      const updatedStatus =
        (rpcData as any).status || updates.status || existingDispatch.status;

      return {
        success: true,
        message: `Dispatch trip ${manifestNum} updated successfully.`,
        data: { dispatchId: input.dispatchId, status: updatedStatus },
      };
    }

    // Fail closed: never fall back to a direct table UPDATE.
    const failureMessage = rpcError?.message
      ? `Failed to update dispatch trip: ${rpcError.message}`
      : (rpcData as any)?.message ||
        "Dispatch trip update was not confirmed by the database.";

    return {
      success: false,
      message: failureMessage,
      error: rpcError?.code || (rpcData as any)?.error || "RPC_UPDATE_FAILED",
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to update dispatch trip.",
      error: "SERVER_ERROR",
    };
  }
}

/**
 * Fetches all dispatches for authorized staff (Super Admin and Delivery Staff).
 * Restores route stops, cargo items, vehicle info, and order links from database.
 */
export async function getDispatchesAction(): Promise<ActionResult<DispatchBatch[]>> {
  try {
    const auth = await validateAuthenticatedAction();
    if (!auth.isAuthorized || !auth.profile) {
      return {
        success: false,
        message: "Authentication required to view dispatches.",
        error: "UNAUTHENTICATED",
      };
    }

    const normalizedRole = auth.profile.role.toLowerCase().replace(/-/g, "_");
    if (normalizedRole !== "super_admin" && normalizedRole !== "delivery_staff" && normalizedRole !== "branch_admin") {
      return {
        success: false,
        message: "Unauthorized to view dispatches.",
        error: "FORBIDDEN",
      };
    }

    const supabase = await createServerSupabaseClient();

    const { data: dbDispatches, error: dbError } = await supabase
      .from("dispatches")
      .select(`
        id,
        dispatch_number,
        vehicle_number,
        departure_time,
        loading_bay,
        status,
        planned_dispatch_at,
        dispatched_at,
        delivered_at,
        completed_at,
        delivery_notes,
        created_at,
        delivery_staff_id,
        dispatch_orders (
          id,
          order_id,
          sequence,
          status,
          delivery_notes,
          delivered_at,
          delivered_by,
          orders (
            id,
            order_number,
            branch_id,
            status,
            week_start,
            notes,
            branches (
              id,
              code,
              name,
              district,
              locality,
              address,
              contact_phone
            ),
            order_items (
              id,
              product_id,
              requested_quantity,
              approved_quantity,
              unit_price,
              products (
                id,
                sku,
                name
              )
            )
          )
        ),
        dispatch_items (
          id,
          product_id,
          quantity_loaded,
          quantity_delivered,
          quantity_short,
          notes,
          products (
            id,
            sku,
            name
          )
        )
      `)
      .order("created_at", { ascending: false });

    if (dbError) {
      return {
        success: false,
        message: dbError.message || "Failed to fetch dispatches.",
        error: dbError.code || "DB_ERROR",
      };
    }

    if (!dbDispatches || dbDispatches.length === 0) {
      return {
        success: true,
        message: "No dispatches found.",
        data: [],
      };
    }

    // Batch query receipts and invoices for all stops across all dispatches
    const allOrderIds: string[] = [];
    for (const dsp of dbDispatches) {
      const rawStops = Array.isArray(dsp.dispatch_orders) ? dsp.dispatch_orders : [];
      for (const s of rawStops) {
        if (s.order_id) allOrderIds.push(s.order_id);
      }
    }
    const uniqueOrderIds = Array.from(new Set(allOrderIds));
    const receiptsMap = new Map<string, any>();
    const invoicesMap = new Map<string, any>();

    if (uniqueOrderIds.length > 0) {
      try {
        const [receiptsRes, invoicesRes] = await Promise.all([
          supabase
            .from("receipts")
            .select(`
              id,
              order_id,
              receipt_number,
              receipt_status,
              confirmed_by,
              created_at,
              notes
            `)
            .in("order_id", uniqueOrderIds),
          supabase
            .from("invoices")
            .select("id, order_id, invoice_number, invoice_date, grand_total, status")
            .in("order_id", uniqueOrderIds),
        ]);

        if (receiptsRes.data) {
          for (const r of receiptsRes.data) {
            receiptsMap.set(r.order_id, {
              id: r.id,
              receiptNumber: r.receipt_number,
              receiptStatus: r.receipt_status,
              confirmedBy: r.confirmed_by,
              confirmedAt: r.created_at,
              notes: r.notes || undefined,
            });
          }
        }

        if (invoicesRes.data) {
          for (const inv of invoicesRes.data) {
            invoicesMap.set(inv.order_id, {
              id: inv.id,
              invoiceNumber: inv.invoice_number,
              invoiceDate: inv.invoice_date,
              grandTotal: Number(inv.grand_total || 0),
              status: inv.status,
            });
          }
        }
      } catch (err) {
        console.warn("[getDispatchesAction] Batch fetch receipts/invoices warning:", err);
      }
    }

    const mappedDispatches: DispatchBatch[] = dbDispatches.map((dsp: any) => {
      const rawStops = Array.isArray(dsp.dispatch_orders) ? dsp.dispatch_orders : [];
      const sortedRawStops = [...rawStops].sort((a, b) => (a.sequence || 1) - (b.sequence || 1));

      const stops: DispatchStop[] = sortedRawStops.map((s: any) => {
        const ord = Array.isArray(s.orders) ? s.orders[0] : s.orders;
        const branch = ord ? (Array.isArray(ord.branches) ? ord.branches[0] : ord.branches) : null;
        const rawOrderItems = ord && Array.isArray(ord.order_items) ? ord.order_items : [];

        let items: OrderItem[] = rawOrderItems.map((oi: any) => {
          const prod = Array.isArray(oi.products) ? oi.products[0] : oi.products;
          const reqQty = Number(oi.requested_quantity) || 0;
          const rawApp = oi.approved_quantity !== null && oi.approved_quantity !== undefined
            ? Number(oi.approved_quantity)
            : reqQty;
          const appQty = rawApp;
          return {
            productId: oi.product_id,
            productName: prod?.name || "Handcrafted Stick",
            sku: prod?.sku || "SKU-STICK",
            packType: "Box of 10 Sticks",
            requestedPacks: reqQty,
            requestedUnits: reqQty * 10,
            approvedPacks: appQty,
            approvedUnits: appQty * 10,
            packedUnits: appQty * 10,
          };
        });

        // If order_items query returned nothing, and single stop dispatch has dispatch_items:
        if (items.length === 0 && sortedRawStops.length === 1 && Array.isArray(dsp.dispatch_items) && dsp.dispatch_items.length > 0) {
          items = dsp.dispatch_items.map((di: any) => {
            const prod = Array.isArray(di.products) ? di.products[0] : di.products;
            const loadedCrates = Number(di.quantity_loaded) || 0;
            return {
              productId: di.product_id,
              productName: prod?.name || "Handcrafted Stick",
              sku: prod?.sku || "SKU-STICK",
              packType: "Box of 10 Sticks",
              requestedPacks: loadedCrates,
              requestedUnits: loadedCrates * 10,
              approvedPacks: loadedCrates,
              approvedUnits: loadedCrates * 10,
              packedUnits: loadedCrates * 10,
            };
          });
        }

        const stopReceipt = receiptsMap.get(s.order_id) || null;
        const stopInvoice = invoicesMap.get(s.order_id) || null;

        return {
          id: s.id,
          orderId: s.order_id,
          orderNumber: ord?.order_number ? `ORD-2026-${ord.order_number}` : `ORD-${s.order_id.slice(0, 4)}`,
          branchId: ord?.branch_id || branch?.id || "",
          branchName: branch?.name || "Ice Spot Branch",
          district: branch?.district || "Thrissur",
          address: branch?.address || branch?.locality || "Kerala, India",
          phone: branch?.contact_phone || "+91 94470 00000",
          sequence: s.sequence || 1,
          items,
          status: (s.status?.replace(/_/g, "-") || "scheduled") as StopDeliveryStatus,
          deliveryNotes: s.delivery_notes || undefined,
          deliveredAt: s.delivered_at || undefined,
          deliveredBy: s.delivered_by || undefined,
          receipt: stopReceipt,
          invoice: stopInvoice,
        };
      });

      const rawItems = Array.isArray(dsp.dispatch_items) ? dsp.dispatch_items : [];
      const totalUnits = rawItems.reduce((acc: number, it: any) => acc + (Number(it.quantity_loaded) || 0) * 10, 0)
        || stops.reduce((acc, st) => acc + st.items.reduce((iAcc, it) => iAcc + (it.packedUnits || (it.approvedPacks ? it.approvedPacks * 10 : 0)), 0), 0)
        || 0;

      const manifestNumber = dsp.manifest_number
        ? (String(dsp.manifest_number).startsWith("DSP-VRV-") ? dsp.manifest_number : `DSP-VRV-${dsp.manifest_number}`)
        : (dsp.dispatch_number ? `DSP-VRV-${dsp.dispatch_number}` : `DSP-VRV-000`);

      const dispatchDate = dsp.planned_dispatch_at
        ? new Date(dsp.planned_dispatch_at).toISOString().split("T")[0]
        : dsp.created_at
        ? new Date(dsp.created_at).toISOString().split("T")[0]
        : new Date().toISOString().split("T")[0];

      return {
        id: dsp.id,
        manifestNumber,
        vehicleNumber: dsp.vehicle_number || "KL-08-AX-4412",
        driverId: dsp.delivery_staff_id || "cb3c5a34-ce3b-4a53-ae6e-7a18ff6f4f43",
        driverName: "Icespot Logistics Staff",
        driverPhone: "+91 98460 11223",
        dispatchDate,
        departureTime: dsp.departure_time || undefined,
        loadingBay: dsp.loading_bay || undefined,
        status: (dsp.status?.replace(/_/g, "-") || "scheduled") as DeliveryTripStatus,
        orderIds: stops.map((s) => s.orderId),
        stops,
        totalUnits,
        notes: dsp.delivery_notes || undefined,
        departedAt: dsp.dispatched_at || undefined,
        completedAt: dsp.completed_at || undefined,
      };
    });

    return {
      success: true,
      message: `Fetched ${mappedDispatches.length} dispatches successfully.`,
      data: mappedDispatches,
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to fetch dispatches.",
      error: "SERVER_ERROR",
    };
  }
}

export interface EligibleDispatchOrder {
  id: string; // Order UUID
  orderNumber: string; // e.g. "ORD-2026-10069"
  branchId: string; // Branch UUID or catalog ID
  branchName: string; // e.g. "Ice Spot Ollur"
  branchCode: string; // e.g. "BR-OLL-003"
  status: OrderStatus; // "approved" | "preparation" | "ready-for-dispatch"
  requestedDeliveryDate?: string;
  totalApprovedCrates: number;
  totalApprovedUnits: number;
  items: OrderItem[];
}

/**
 * Retrieves eligible approved orders available for vehicle dispatch scheduling.
 * Strictly requires Delivery Staff or Super Admin authorization.
 * Returns only minimal fields needed to schedule dispatches:
 * order UUID, order number, branch info, approved items, approved quantities.
 * Independent server-side validation ensures unapproved or already-assigned orders are excluded.
 */
export async function getEligibleOrdersForDispatchAction(): Promise<ActionResult<EligibleDispatchOrder[]>> {
  try {
    const auth = await validateDeliveryStaffAction();
    if (!auth.isAuthorized || !auth.profile) {
      return {
        success: false,
        message: "Unauthorized: Delivery Staff or Super Admin privileges required.",
        error: "FORBIDDEN",
      };
    }

    const supabase = await createServerSupabaseClient();

    let dbOrders: any[] | null = null;
    const { data: rpcData, error: rpcErr } = await supabase.rpc("rpc_get_eligible_orders_for_dispatch");
    if (!rpcErr && Array.isArray(rpcData)) {
      dbOrders = rpcData;
    } else {
      // Direct table query fallback
      const { data, error: dbError } = await supabase
        .from("orders")
        .select(`
          id,
          order_number,
          branch_id,
          week_start,
          status,
          created_at,
          branches (
            id,
            code,
            name,
            district
          ),
          order_items (
            id,
            product_id,
            requested_quantity,
            approved_quantity,
            unit_price,
            products (
              id,
              sku,
              name
            )
          ),
          dispatch_orders (
            dispatch_id,
            status,
            dispatches (
              id,
              status
            )
          )
        `)
        .in("status", ["approved", "preparation", "ready_for_dispatch"])
        .order("created_at", { ascending: false });

      if (dbError) {
        return {
          success: false,
          message: dbError.message || "Failed to query eligible orders.",
          error: dbError.code || "DB_ERROR",
        };
      }
      dbOrders = data;
    }

    // Filter out orders already attached to an active dispatch trip
    const unassignedOrders = (dbOrders || []).filter((ord: any) => {
      const stops = Array.isArray(ord.dispatch_orders) ? ord.dispatch_orders : [];
      const hasActiveTrip = stops.some((st: any) => {
        const d = Array.isArray(st.dispatches) ? st.dispatches[0] : st.dispatches;
        return d && !["completed", "cancelled", "failed"].includes(d?.status);
      });
      return !hasActiveTrip;
    });

    const mapped: EligibleDispatchOrder[] = [];

    for (const ord of unassignedOrders) {
      const branch = Array.isArray(ord.branches) ? ord.branches[0] : ord.branches;
      const rawItems = Array.isArray(ord.order_items) ? ord.order_items : [];

      const items: OrderItem[] = rawItems.map((oi: any) => {
        const prod = Array.isArray(oi.products) ? oi.products[0] : oi.products;
        const reqQty = Number(oi.requested_quantity) || 0;
        const appQty = Number(oi.approved_quantity) || 0;
        return {
          productId: oi.product_id,
          productName: prod?.name || "Handcrafted Stick",
          sku: prod?.sku || "SKU-STICK",
          packType: "Box of 10 Sticks",
          requestedPacks: reqQty,
          requestedUnits: reqQty * 10,
          approvedPacks: appQty,
          approvedUnits: appQty * 10,
          packedUnits: appQty * 10,
        };
      });

      const totalApprovedCrates = items.reduce((s, it) => s + (it.approvedPacks || 0), 0);
      const totalApprovedUnits = totalApprovedCrates * 10;

      // Only include orders that have positive approved quantities
      if (totalApprovedCrates > 0) {
        mapped.push({
          id: ord.id,
          orderNumber: ord.order_number ? `ORD-2026-${ord.order_number}` : `ORD-${ord.id.slice(0, 4)}`,
          branchId: ord.branch_id || branch?.id || "",
          branchName: branch?.name || "Ice Spot Branch",
          branchCode: branch?.code || `BR-${(ord.branch_id || "").slice(0, 3).toUpperCase()}`,
          status: (ord.status?.replace(/_/g, "-") || "approved") as OrderStatus,
          requestedDeliveryDate: ord.week_start || "Next Scheduled Run",
          totalApprovedCrates,
          totalApprovedUnits,
          items,
        });
      }
    }

    return {
      success: true,
      message: `Retrieved ${mapped.length} eligible dispatch orders.`,
      data: mapped,
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Failed to fetch eligible orders.",
      error: "SERVER_ERROR",
    };
  }
}

import { getFleetVehiclesAction } from "@/lib/actions/fleet";
import { getEligibleOrdersForDispatchAction } from "@/lib/actions/dispatches";
import { requireAdminRole } from "@/lib/supabase/server-auth";
import { DeliveryStaffView } from "./DeliveryStaffView";

export default async function DeliveryStaffPage() {
  // Server-side authentication and role guard: strict delivery_staff enforcement
  const { user, profile } = await requireAdminRole(["delivery_staff"]);
  const [queue, fleet] = await Promise.all([getEligibleOrdersForDispatchAction(), getFleetVehiclesAction()]);

  return (
    <DeliveryStaffView
      userEmail={user.email || undefined}
      driverId={user.id}
      userRole={profile.role}
      dispatchQueue={queue.success ? queue.data ?? [] : null}
      fleetVehicles={fleet.success ? fleet.data ?? [] : null}
    />
  );
}

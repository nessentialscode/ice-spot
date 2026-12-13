import type { DispatchBatch, FleetVehicle } from "@/types/admin";

export function vehicleRegistrationKey(vehicleNumber: string): string {
  return vehicleNumber.split("(", 1)[0].toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function getAvailableFleetVehicles(
  vehicles: FleetVehicle[],
  dispatches: DispatchBatch[],
): FleetVehicle[] {
  const deployed = new Set(
    dispatches
      .filter(({ status }) => ["scheduled", "loading", "in-transit", "return-pending"].includes(status))
      .map(({ vehicleNumber }) => vehicleRegistrationKey(vehicleNumber)),
  );

  return vehicles.filter((vehicle) =>
    vehicle.status === "available" && !deployed.has(vehicleRegistrationKey(vehicle.registrationNumber)),
  );
}

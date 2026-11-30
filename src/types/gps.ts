import { DeliveryTripStatus } from "./admin";

export type GpsStatus = "active" | "inactive" | "error" | "permission_denied" | "unavailable";

export type GpsPermissionStatus = "prompt" | "granted" | "denied" | "unsupported";

export interface GpsCoordinates {
  latitude: number;
  longitude: number;
  accuracy?: number | null; // meters
  speed?: number | null; // km/h or m/s
  heading?: number | null; // degrees 0-360
}

export interface GpsTrackingRecord {
  dispatchId: string;
  deliveryStaffId: string;
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
  isActive: boolean;
  recordedAt: string;
  updatedAt: string;
}

export interface ActiveVehicleGps {
  dispatchId: string;
  manifestNumber: string;
  vehicleNumber: string;
  driverId: string;
  driverName: string;
  driverPhone: string;
  status: DeliveryTripStatus;
  stopsCount: number;
  routeSummary?: string;
  currentLocation: GpsCoordinates | null;
  lastUpdatedAt: string | null;
  isGpsActive: boolean;
  isStale: boolean; // true if > 30 seconds since last coordinate ping
  staleSeconds?: number;
}

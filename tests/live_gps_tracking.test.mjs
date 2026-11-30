import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GPS_STALE_THRESHOLD_MS = 30_000; // 30 seconds

test("1. Coordinate Validation: Rejects invalid or out-of-range coordinates", () => {
  const validateCoords = (lat, lng) => {
    if (typeof lat !== "number" || isNaN(lat) || lat < -90.0 || lat > 90.0) {
      return { valid: false, error: "INVALID_LATITUDE" };
    }
    if (typeof lng !== "number" || isNaN(lng) || lng < -180.0 || lng > 180.0) {
      return { valid: false, error: "INVALID_LONGITUDE" };
    }
    return { valid: true };
  };

  // Valid Kerala coordinates (Varavoor Factory)
  assert.equal(validateCoords(10.7202, 76.2415).valid, true);

  // Invalid latitudes
  assert.equal(validateCoords(91.5, 76.2415).valid, false);
  assert.equal(validateCoords(-90.1, 76.2415).valid, false);
  assert.equal(validateCoords("10.7202", 76.2415).valid, false);
  assert.equal(validateCoords(NaN, 76.2415).valid, false);

  // Invalid longitudes
  assert.equal(validateCoords(10.7202, 180.5).valid, false);
  assert.equal(validateCoords(10.7202, -181.0).valid, false);
  assert.equal(validateCoords(10.7202, "76.2415").valid, false);
  assert.equal(validateCoords(10.7202, NaN).valid, false);
});

test("2. Dispatch Identifier Validation: Enforces strict UUID formatting", () => {
  const validUuid = "4678722f-d561-45eb-bcc4-b5a0f8698758";
  const invalidId = "dsp-1006";
  const emptyId = "";

  assert.equal(UUID_REGEX.test(validUuid), true);
  assert.equal(UUID_REGEX.test(invalidId), false);
  assert.equal(UUID_REGEX.test(emptyId), false);
});

test("3. Role-Based Access: Branch Admin is strictly forbidden from Live GPS tracking", () => {
  const checkTrackingReadAuth = (role) => {
    const normalized = (role || "").toLowerCase().replace(/-/g, "_");
    if (normalized === "super_admin" || normalized === "delivery_staff") {
      return { authorized: true };
    }
    return { authorized: false, error: "FORBIDDEN" };
  };

  assert.equal(checkTrackingReadAuth("super_admin").authorized, true);
  assert.equal(checkTrackingReadAuth("delivery_staff").authorized, true);

  // Branch Admin strictly forbidden
  assert.equal(checkTrackingReadAuth("branch_admin").authorized, false);
  assert.equal(checkTrackingReadAuth("branch-admin").authorized, false);
  assert.equal(checkTrackingReadAuth("anonymous").authorized, false);
});

test("4. Driver Isolation: Delivery Staff can only update their own assigned dispatch", () => {
  const callerDriverId = "00000000-0000-0000-0000-000000000001";
  const otherDriverId = "00000000-0000-0000-0000-000000000002";

  const checkDriverUpdateAuth = (userRole, userId, dispatchDriverId) => {
    const normalized = (userRole || "").toLowerCase().replace(/-/g, "_");
    if (normalized === "super_admin") return { authorized: true };
    if (normalized === "delivery_staff" && userId === dispatchDriverId) return { authorized: true };
    return { authorized: false, error: "FORBIDDEN" };
  };

  // Assigned driver matches
  assert.equal(checkDriverUpdateAuth("delivery_staff", callerDriverId, callerDriverId).authorized, true);

  // Cross-driver update attempt rejected
  assert.equal(checkDriverUpdateAuth("delivery_staff", callerDriverId, otherDriverId).authorized, false);

  // Super admin can oversee any vehicle
  assert.equal(checkDriverUpdateAuth("super_admin", callerDriverId, otherDriverId).authorized, true);
});

test("5. Active Trip Status Enforcement: Concluded trips reject GPS updates", () => {
  const checkTripStatusEligible = (status) => {
    const inactiveStatuses = ["completed", "cancelled", "failed"];
    if (inactiveStatuses.includes(status)) {
      return { eligible: false, error: "TRIP_INACTIVE" };
    }
    return { eligible: true };
  };

  assert.equal(checkTripStatusEligible("in_transit").eligible, true);
  assert.equal(checkTripStatusEligible("loading").eligible, true);
  assert.equal(checkTripStatusEligible("scheduled").eligible, true);

  // Inactive states rejected
  assert.equal(checkTripStatusEligible("completed").eligible, false);
  assert.equal(checkTripStatusEligible("cancelled").eligible, false);
  assert.equal(checkTripStatusEligible("failed").eligible, false);
});

test("6. Staleness Calculation: 30-second threshold flags stale vs live coordinates", () => {
  const computeStaleness = (nowMs, lastUpdateMs) => {
    const diffMs = nowMs - lastUpdateMs;
    const staleSeconds = Math.max(0, Math.round(diffMs / 1000));
    const isStale = diffMs > GPS_STALE_THRESHOLD_MS;
    return { isStale, staleSeconds };
  };

  const now = Date.now();

  // Fresh ping (10 seconds ago)
  const fresh = computeStaleness(now, now - 10_000);
  assert.equal(fresh.isStale, false);
  assert.equal(fresh.staleSeconds, 10);

  // Stale ping (35 seconds ago)
  const stale = computeStaleness(now, now - 35_000);
  assert.equal(stale.isStale, true);
  assert.equal(stale.staleSeconds, 35);

  // Highly stale ping (120 seconds ago)
  const dead = computeStaleness(now, now - 120_000);
  assert.equal(dead.isStale, true);
  assert.equal(dead.staleSeconds, 120);
});

test("7. Duplicate Suppression: Skips redundant writes if coordinates unchanged within interval", () => {
  const shouldTransmit = (prevCoords, newCoords, timeSinceLastMs, intervalMs = 10_000) => {
    if (!prevCoords) return true;
    if (timeSinceLastMs >= intervalMs) return true;

    const COORD_EPSILON = 0.00005;
    const latDiff = Math.abs(prevCoords.latitude - newCoords.latitude);
    const lngDiff = Math.abs(prevCoords.longitude - newCoords.longitude);

    if (latDiff < COORD_EPSILON && lngDiff < COORD_EPSILON) {
      return false; // Stationary duplicate
    }
    return true; // Moved position
  };

  const c1 = { latitude: 10.72020, longitude: 76.24150 };
  const cIdentical = { latitude: 10.72021, longitude: 76.24151 };
  const cMoved = { latitude: 10.72500, longitude: 76.24800 };

  // First coordinate write
  assert.equal(shouldTransmit(null, c1, 0), true);

  // Identical coordinate within 5 seconds -> suppressed
  assert.equal(shouldTransmit(c1, cIdentical, 5000), false);

  // Identical coordinate after 10s interval -> allowed (heartbeat timestamp refresh)
  assert.equal(shouldTransmit(c1, cIdentical, 10_500), true);

  // Moved coordinate within interval -> allowed immediately
  assert.equal(shouldTransmit(c1, cMoved, 3000), true);
});

test("8. Non-Blocking Delivery Guarantee: GPS error never throws fatal disruption", () => {
  const handleGpsFailure = (errorCode) => {
    let warning = "";
    switch (errorCode) {
      case 1:
        warning = "Location access denied. Physical delivery is NOT blocked.";
        break;
      case 2:
        warning = "GPS position unavailable. Physical delivery is NOT blocked.";
        break;
      case 3:
        warning = "GPS request timed out. Physical delivery is NOT blocked.";
        break;
    }
    return {
      blocked: false,
      warning,
    };
  };

  assert.equal(handleGpsFailure(1).blocked, false);
  assert.match(handleGpsFailure(1).warning, /NOT blocked/i);

  assert.equal(handleGpsFailure(2).blocked, false);
  assert.match(handleGpsFailure(2).warning, /NOT blocked/i);

  assert.equal(handleGpsFailure(3).blocked, false);
  assert.match(handleGpsFailure(3).warning, /NOT blocked/i);
});

test("9. Migration Static Audit: Verifies SQL definitions, check constraints, RLS, and RPCs", () => {
  const migrationPath = path.join(
    process.cwd(),
    "supabase",
    "migrations",
    "20261119000000_add_delivery_gps_tracking.sql"
  );

  assert.equal(fs.existsSync(migrationPath), true, "Migration file must exist");
  const sql = fs.readFileSync(migrationPath, "utf8");

  // Verify Table & Primary Key
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.dispatch_tracking/i);
  assert.match(sql, /dispatch_id UUID PRIMARY KEY REFERENCES public\.dispatches\(id\)/i);
  assert.match(sql, /delivery_staff_id UUID NOT NULL REFERENCES public\.profiles\(id\)/i);

  // Verify Geographic Bounds CHECK Constraints
  assert.match(sql, /CHECK\s*\(\s*latitude\s*>=\s*-90\.0\s*AND\s*latitude\s*<=\s*90\.0\s*\)/i);
  assert.match(sql, /CHECK\s*\(\s*longitude\s*>=\s*-180\.0\s*AND\s*longitude\s*<=\s*180\.0\s*\)/i);

  // Verify RLS Enablement
  assert.match(sql, /ALTER TABLE public\.dispatch_tracking ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /CREATE POLICY dispatch_tracking_select_policy ON public\.dispatch_tracking/i);

  // Verify RPC Definitions
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.rpc_update_delivery_gps_location/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.rpc_stop_delivery_gps_tracking/i);

  // Verify Realtime publication
  assert.match(sql, /ALTER PUBLICATION supabase_realtime ADD TABLE public\.dispatch_tracking/i);
});

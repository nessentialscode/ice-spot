import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const rootDir = process.cwd();
const fleetMigrationSql = fs.readFileSync(
  path.join(rootDir, "supabase/migrations/20261201000001_add_fleet_vehicles.sql"),
  "utf8"
);

const SUPER_ADMIN_ID = "04d9dfb2-98d3-408e-937c-1ab53629f3c3";
const BRANCH_ADMIN_ID = "4d44e752-35e6-49e6-ac9a-117ded4aa7be";
const DELIVERY_STAFF_ID = "8d0ddf94-9a2b-4ecf-816e-093f250f11c5";

async function setSessionUser(db, userId) {
  await db.exec(`SELECT set_config('request.jwt.claim.sub', '${userId}', false);`);
}

test("Fleet migration & server-authoritative empty state verification", async (suite) => {
  suite.test("20261201000001_add_fleet_vehicles.sql enforces schema, unique registration, and RLS", async () => {
    const db = new PGlite();
    await db.exec(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          CREATE ROLE anon;
        END IF;
      END $$;

      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::UUID;
      $$;

      CREATE TYPE public.app_role AS ENUM ('super_admin', 'branch_admin', 'delivery_staff');

      CREATE TABLE public.profiles (
        id UUID PRIMARY KEY,
        role public.app_role NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT true
      );

      INSERT INTO public.profiles (id, role, is_active) VALUES
        ('${SUPER_ADMIN_ID}', 'super_admin', true),
        ('${BRANCH_ADMIN_ID}', 'branch_admin', true),
        ('${DELIVERY_STAFF_ID}', 'delivery_staff', true);

      CREATE OR REPLACE FUNCTION public.set_updated_at() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        NEW.updated_at := now();
        RETURN NEW;
      END;
      $$;

      CREATE OR REPLACE FUNCTION public.current_app_role() RETURNS public.app_role LANGUAGE sql STABLE SECURITY DEFINER AS $$
        SELECT p.role FROM public.profiles p WHERE p.id = auth.uid() AND p.is_active = true LIMIT 1;
      $$;
    `);

    await db.exec(fleetMigrationSql);

    // Switch to authenticated role for RLS enforcement
    await db.exec("SET ROLE authenticated;");

    // 1. Delivery staff can register a vehicle
    await setSessionUser(db, DELIVERY_STAFF_ID);
    const insRes = await db.query(
      `INSERT INTO public.fleet_vehicles (registration_number, model_or_type, capacity_crates, created_by)
       VALUES ('KL-08-TEST-01', 'Reefer Van', 30, $1)
       RETURNING id, registration_number, capacity_crates, status`,
      [DELIVERY_STAFF_ID]
    );
    assert.equal(insRes.rows.length, 1);
    assert.equal(insRes.rows[0].registration_number, "KL-08-TEST-01");
    assert.equal(insRes.rows[0].capacity_crates, 30);
    assert.equal(insRes.rows[0].status, "available");

    const vehId = insRes.rows[0].id;

    // 2. Duplicate registration number is rejected
    await assert.rejects(
      db.query(
        `INSERT INTO public.fleet_vehicles (registration_number, model_or_type, capacity_crates)
         VALUES ('KL-08-TEST-01', 'Duplicate Van', 24)`
      ),
      /unique|duplicate/i
    );

    // 3. Branch admin can read but cannot insert/update/delete
    await setSessionUser(db, BRANCH_ADMIN_ID);
    const selRes = await db.query("SELECT registration_number FROM public.fleet_vehicles");
    assert.equal(selRes.rows.length, 1);

    await assert.rejects(
      db.query(
        `INSERT INTO public.fleet_vehicles (registration_number, model_or_type, capacity_crates)
         VALUES ('KL-08-TEST-02', 'Blocked Van', 24)`
      ),
      /row-level security/i
    );

    // 4. Super admin can update and delete
    await setSessionUser(db, SUPER_ADMIN_ID);
    const updRes = await db.query(
      `UPDATE public.fleet_vehicles SET capacity_crates = 40 WHERE id = $1 RETURNING capacity_crates`,
      [vehId]
    );
    assert.equal(updRes.rows[0].capacity_crates, 40);

    const delRes = await db.query(
      `DELETE FROM public.fleet_vehicles WHERE id = $1 RETURNING id`,
      [vehId]
    );
    assert.equal(delRes.rows.length, 1);
  });

  suite.test("AdminContext removes demo product and vehicle seeds from empty state", () => {
    const ctxSource = fs.readFileSync(
      path.join(rootDir, "src/context/AdminContext.tsx"),
      "utf8"
    );

    assert.equal(ctxSource.includes("INITIAL_ADMIN_PRODUCTS"), false);
    assert.equal(ctxSource.includes("INITIAL_FLEET_VEHICLES"), false);
    assert.equal(ctxSource.includes("INITIAL_ADMIN_ORDERS"), false);
    assert.equal(ctxSource.includes("INITIAL_DISPATCH_BATCHES"), false);
    assert.match(ctxSource, /useState<AdminProduct\[\]>\(\[\]\)/);
    assert.match(ctxSource, /useState<FleetVehicle\[\]>\(\[\]\)/);
    assert.match(ctxSource, /useState<AdminOrder\[\]>\(\[\]\)/);
    assert.match(ctxSource, /useState<DispatchBatch\[\]>\(\[\]\)/);
    assert.match(ctxSource, /onAuthStateChange/);
    assert.match(ctxSource, /syncFleetVehiclesFromServer/);
    assert.match(ctxSource, /registerFleetVehicleAction/);
    assert.match(ctxSource, /updateFleetVehicleAction/);
    assert.match(ctxSource, /deleteFleetVehicleAction/);
    // Empty server product list must still overwrite client state
    assert.match(ctxSource, /if \(res\.success && res\.data\) \{\s*setProducts\(res\.data\);\s*\}/);
  });

  suite.test("createProductAction persists initial stock to public.inventory via rpc_adjust_inventory", () => {
    const invSource = fs.readFileSync(
      path.join(rootDir, "src/lib/actions/inventory.ts"),
      "utf8"
    );
    assert.match(invSource, /input\.currentStock[\s\S]*rpc\("rpc_adjust_inventory"/);
  });
});

test("Fleet availability excludes maintenance and deployed vehicles across number formats", async () => {
  const { getAvailableFleetVehicles } = await import("../src/lib/fleet.ts");
  const vehicles = [
    { id: "returning", registrationNumber: "KL-08 AX 8080", capacityCrates: 90, status: "available" },
    { id: "maintenance", registrationNumber: "KL-08 AX 8081", capacityCrates: 200, status: "maintenance" },
    { id: "spare", registrationNumber: "KL-08 AX 8082", capacityCrates: 250, status: "available" },
  ];
  const dispatches = [
    { vehicleNumber: "KL08-AX-8080 (Reefer Van)", status: "return-pending" },
    { vehicleNumber: "KL-08-AX-8082 (Reefer Van)", status: "completed" },
  ];

  assert.deepEqual(getAvailableFleetVehicles(vehicles, dispatches), [vehicles[2]]);
});

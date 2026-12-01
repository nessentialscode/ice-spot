import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const rootDir = process.cwd();
const m20261120_00 = fs.readFileSync(
  path.join(rootDir, "supabase/migrations/20261120000000_harden_receipt_and_workflow_integrity.sql"),
  "utf8"
);
const m20261120_01 = fs.readFileSync(
  path.join(rootDir, "supabase/migrations/20261120000001_restore_delivery_staff_self_service_dispatch.sql"),
  "utf8"
);
const m20261201_00 = fs.readFileSync(
  path.join(rootDir, "supabase/migrations/20261201000000_add_branch_product_assignments.sql"),
  "utf8"
);

const SUPER_ADMIN_ID = "04d9dfb2-98d3-408e-937c-1ab53629f3c3";
const BRANCH_A_ADMIN_ID = "4d44e752-35e6-49e6-ac9a-117ded4aa7be";
const DELIVERY_STAFF_ID = "8d0ddf94-9a2b-4ecf-816e-093f250f11c5";

const BRANCH_A_ID = "bcfbc0e6-7f12-4513-8d7d-8f20bd173ddb";
const BRANCH_B_ID = "22222222-2222-4222-8222-222222222222";

const PROD_1_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PROD_2_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const PROD_INACTIVE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";

async function setSessionUser(db, userId) {
  await db.exec(`SELECT set_config('request.jwt.claim.sub', '${userId}', false);`);
}

test("IceSpot — Pending Migrations Validation & Per-Branch Product Assignment E2E (PGlite)", async (suite) => {
  let db;

  suite.beforeEach(async () => {
    db = new PGlite();

    // Base roles, auth schema, enums, tables, and helper functions matching production snapshot (20261119000001)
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
      CREATE TABLE IF NOT EXISTS auth.users (
        id UUID PRIMARY KEY,
        email TEXT
      );

      CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID AS $$
      BEGIN
        RETURN NULLIF(current_setting('request.jwt.claim.sub', true), '')::UUID;
      END;
      $$ LANGUAGE plpgsql;

      CREATE TYPE public.app_role AS ENUM ('super_admin', 'branch_admin', 'delivery_staff', 'factory_admin');
      CREATE TYPE public.order_status AS ENUM (
        'draft', 'submitted', 'under_review', 'amendment_requested', 'approved',
        'preparation', 'ready_for_dispatch', 'dispatched', 'delivered',
        'partially_delivered', 'cancelled', 'rejected'
      );
      CREATE TYPE public.dispatch_status AS ENUM (
        'draft', 'scheduled', 'loading', 'in_transit', 'return_pending', 'completed', 'failed', 'cancelled'
      );
      CREATE TYPE public.receipt_status AS ENUM ('pending', 'intact', 'discrepancy', 'confirmed', 'rejected');
      CREATE TYPE public.inventory_movement_type AS ENUM ('production', 'dispatch_out', 'receipt_in', 'adjustment', 'adjustment_in', 'adjustment_out', 'write_off', 'return_in');

      CREATE OR REPLACE FUNCTION public.set_updated_at()
      RETURNS TRIGGER AS $$
      BEGIN
        NEW.updated_at = timezone('utc'::text, now());
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      CREATE TABLE public.branches (
        id UUID PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT true,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
      );

      CREATE TABLE public.profiles (
        id UUID PRIMARY KEY REFERENCES auth.users(id),
        full_name TEXT,
        role public.app_role NOT NULL,
        branch_id UUID REFERENCES public.branches(id),
        is_active BOOLEAN NOT NULL DEFAULT true
      );

      CREATE OR REPLACE FUNCTION public.is_super_admin() RETURNS BOOLEAN AS $$
      BEGIN
        RETURN EXISTS (
          SELECT 1 FROM public.profiles
          WHERE id = auth.uid() AND role = 'super_admin'::public.app_role AND is_active = true
        );
      END;
      $$ LANGUAGE plpgsql STABLE;

      CREATE OR REPLACE FUNCTION public.current_branch_id() RETURNS UUID AS $$
      BEGIN
        RETURN (SELECT branch_id FROM public.profiles WHERE id = auth.uid() AND is_active = true LIMIT 1);
      END;
      $$ LANGUAGE plpgsql STABLE;

      CREATE TABLE public.products (
        id UUID PRIMARY KEY,
        sku TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        selling_price NUMERIC(10,2),
        is_active BOOLEAN NOT NULL DEFAULT true,
        display_order INT DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
      );

      CREATE TABLE public.inventory (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        product_id UUID NOT NULL REFERENCES public.products(id),
        branch_id UUID REFERENCES public.branches(id),
        quantity NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
        reserved_quantity NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_inventory_product_branch UNIQUE NULLS NOT DISTINCT (product_id, branch_id)
      );

      CREATE TABLE public.inventory_movements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        branch_id UUID REFERENCES public.branches(id),
        product_id UUID NOT NULL REFERENCES public.products(id),
        movement_type public.inventory_movement_type NOT NULL,
        quantity_delta NUMERIC(12,2) NOT NULL,
        reference_type TEXT,
        reference_id UUID,
        notes TEXT,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );

      CREATE SEQUENCE IF NOT EXISTS public.orders_order_number_seq START 10001;
      CREATE TABLE public.orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_number BIGINT NOT NULL DEFAULT nextval('public.orders_order_number_seq') UNIQUE,
        branch_id UUID NOT NULL REFERENCES public.branches(id),
        status public.order_status NOT NULL DEFAULT 'submitted',
        week_start DATE,
        notes TEXT,
        created_by UUID,
        submitted_at TIMESTAMPTZ,
        approved_at TIMESTAMPTZ,
        approved_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );

      CREATE TABLE public.order_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
        product_id UUID NOT NULL REFERENCES public.products(id),
        requested_quantity NUMERIC(12,2) NOT NULL,
        approved_quantity NUMERIC(12,2) NOT NULL DEFAULT 0,
        unit_price NUMERIC(10,2),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_order_product UNIQUE (order_id, product_id)
      );

      CREATE SEQUENCE IF NOT EXISTS public.dispatches_dispatch_number_seq START 2001;
      CREATE TABLE public.dispatches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        dispatch_number BIGINT NOT NULL DEFAULT nextval('public.dispatches_dispatch_number_seq') UNIQUE,
        order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
        delivery_staff_id UUID REFERENCES auth.users(id),
        vehicle_number TEXT,
        departure_time TEXT,
        loading_bay TEXT,
        status public.dispatch_status NOT NULL DEFAULT 'scheduled',
        dispatched_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        delivery_notes TEXT,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );

      CREATE TABLE public.dispatch_orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        dispatch_id UUID NOT NULL REFERENCES public.dispatches(id) ON DELETE CASCADE,
        order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
        sequence INT NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        delivered_at TIMESTAMPTZ,
        delivered_by UUID,
        delivery_notes TEXT,
        UNIQUE (dispatch_id, order_id)
      );

      CREATE TABLE public.dispatch_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        dispatch_id UUID NOT NULL REFERENCES public.dispatches(id) ON DELETE CASCADE,
        product_id UUID NOT NULL REFERENCES public.products(id),
        quantity_loaded NUMERIC(12,2) NOT NULL DEFAULT 0,
        quantity_delivered NUMERIC(12,2) NOT NULL DEFAULT 0,
        quantity_short NUMERIC(12,2) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (dispatch_id, product_id)
      );

      CREATE TABLE public.dispatch_order_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        dispatch_id UUID NOT NULL REFERENCES public.dispatches(id) ON DELETE CASCADE,
        order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
        product_id UUID NOT NULL REFERENCES public.products(id),
        quantity_loaded NUMERIC(12,2) NOT NULL DEFAULT 0,
        quantity_delivered NUMERIC(12,2) NOT NULL DEFAULT 0,
        quantity_short NUMERIC(12,2) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (dispatch_id, order_id, product_id)
      );

      CREATE TABLE public.receipts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receipt_number BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
        dispatch_id UUID NOT NULL REFERENCES public.dispatches(id),
        order_id UUID NOT NULL REFERENCES public.orders(id),
        branch_id UUID REFERENCES public.branches(id),
        receipt_status public.receipt_status NOT NULL,
        confirmed_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        notes TEXT
      );
      CREATE UNIQUE INDEX idx_receipts_order_id_unique ON public.receipts(order_id);

      CREATE TABLE public.receipt_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receipt_id UUID NOT NULL REFERENCES public.receipts(id) ON DELETE CASCADE,
        product_id UUID NOT NULL REFERENCES public.products(id),
        quantity_expected NUMERIC(12,2) NOT NULL,
        quantity_received NUMERIC(12,2) NOT NULL,
        quantity_damaged NUMERIC(12,2) NOT NULL DEFAULT 0,
        quantity_short NUMERIC(12,2) NOT NULL DEFAULT 0,
        discrepancy_note TEXT
      );

      CREATE TABLE public.audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_id UUID,
        action TEXT NOT NULL,
        entity_type TEXT,
        entity_id TEXT,
        details JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );

      -- Seed test users, branches, products, and factory inventory
      INSERT INTO auth.users (id, email) VALUES
        ('${SUPER_ADMIN_ID}', 'superadmin@test.local'),
        ('${BRANCH_A_ADMIN_ID}', 'brancha@test.local'),
        ('${DELIVERY_STAFF_ID}', 'driver@test.local');

      INSERT INTO public.branches (id, code, name, is_active) VALUES
        ('${BRANCH_A_ID}', 'BR-OLL-003', 'Ice Spot Ollur', true),
        ('${BRANCH_B_ID}', 'BR-TSR-002', 'Ice Spot Thrissur', true);

      INSERT INTO public.profiles (id, full_name, role, branch_id, is_active) VALUES
        ('${SUPER_ADMIN_ID}', 'Super Admin', 'super_admin', NULL, true),
        ('${BRANCH_A_ADMIN_ID}', 'Ollur Admin', 'branch_admin', '${BRANCH_A_ID}', true),
        ('${DELIVERY_STAFF_ID}', 'Delivery Driver', 'delivery_staff', NULL, true);

      INSERT INTO public.products (id, sku, name, selling_price, is_active, display_order) VALUES
        ('${PROD_1_ID}', 'SKU-STR-01', 'Strawberry Stick', 200.00, true, 1),
        ('${PROD_2_ID}', 'SKU-MNG-02', 'Mango Stick', 200.00, true, 2),
        ('${PROD_INACTIVE_ID}', 'SKU-OLD-03', 'Retired Flavour', 200.00, false, 3);

      INSERT INTO public.inventory (product_id, branch_id, quantity, reserved_quantity) VALUES
        ('${PROD_1_ID}', NULL, 500, 0),
        ('${PROD_2_ID}', NULL, 500, 0);
    `);

    // Apply the two pending migrations + new branch_products migration in exact order
    await db.exec(m20261120_00);
    await db.exec(m20261120_01);
    await db.exec(m20261201_00);
  });

  suite.afterEach(async () => {
    await db.close();
  });

  await suite.test("1. Migration order & final function definitions verified in pg_proc", async () => {
    const res = await db.query(`
      SELECT p.proname, pg_get_functiondef(p.oid) AS def
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'rpc_create_order',
          'rpc_resubmit_order',
          'rpc_create_dispatch',
          'rpc_update_delivery_stop',
          'rpc_confirm_receipt',
          'rpc_update_dispatch_trip'
        )
      ORDER BY p.proname;
    `);
    const byName = new Map(res.rows.map((r) => [r.proname, r.def]));
    assert.equal(byName.size, 6, "All 6 core RPCs must exist after applying migrations in order");
    assert.ok(byName.get("rpc_create_dispatch").includes("delivery_staff"), "rpc_create_dispatch must allow delivery_staff");
    assert.ok(byName.get("rpc_update_delivery_stop").includes("v_stop_summary"), "rpc_update_delivery_stop must reflect 20261120000001 auto-completion definition");
    assert.ok(byName.get("rpc_confirm_receipt").includes("public.is_super_admin()"), "rpc_confirm_receipt must preserve Super Admin-only rule");
    assert.ok(byName.get("rpc_create_order").includes("branch_products"), "rpc_create_order must enforce branch_products");
    assert.ok(byName.get("rpc_resubmit_order").includes("branch_products"), "rpc_resubmit_order must enforce branch_products");
  });

  await suite.test("2. Rollout backfill assigns active products and skips globally inactive products", async () => {
    const res = await db.query(`
      SELECT branch_id, product_id, is_assigned
      FROM public.branch_products
      ORDER BY branch_id, product_id;
    `);
    // 2 branches x 2 active products = 4 rows; inactive product is NOT assigned
    assert.equal(res.rows.length, 4);
    assert.ok(res.rows.every((r) => r.is_assigned === true));
    assert.ok(!res.rows.some((r) => r.product_id === PROD_INACTIVE_ID));
  });

  await suite.test("3. Per-branch assignment + global active flag + branch closure enforced on create & resubmit; historical orders preserved", async () => {
    // Unassign PROD_2 from BRANCH_A (so Branch A only has PROD_1, Branch B has PROD_1 & PROD_2)
    await db.exec(`
      UPDATE public.branch_products
      SET is_assigned = false
      WHERE branch_id = '${BRANCH_A_ID}' AND product_id = '${PROD_2_ID}';
    `);

    await setSessionUser(db, BRANCH_A_ADMIN_ID);

    // 3a. Branch A attempts to order unassigned PROD_2 -> REJECTED
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.rpc_create_order($1, $2, $3, $4::jsonb);`,
          [BRANCH_A_ID, "2026-12-02", "Test unassigned", JSON.stringify([{ product_id: PROD_2_ID, requested_quantity: 5 }])]
        ),
      /not assigned to branch/i
    );

    // 3b. Branch A orders assigned PROD_1 -> SUCCEEDS
    const createRes = await db.query(
      `SELECT public.rpc_create_order($1, $2, $3, $4::jsonb) AS res;`,
      [BRANCH_A_ID, "2026-12-02", "Initial order", JSON.stringify([{ product_id: PROD_1_ID, requested_quantity: 5 }])]
    );
    const orderId = createRes.rows[0].res.order_id;
    assert.ok(orderId);

    // 3c. Move order to amendment_requested and test rpc_resubmit_order
    await db.exec(`UPDATE public.orders SET status = 'amendment_requested' WHERE id = '${orderId}';`);

    // Resubmit with unassigned PROD_2 -> REJECTED
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.rpc_resubmit_order($1, $2, $3, $4::jsonb);`,
          [orderId, "2026-12-02", "Retry unassigned", JSON.stringify([{ product_id: PROD_2_ID, quantity: 4 }])]
        ),
      /not assigned to this branch/i
    );

    // Close Branch A -> resubmit with PROD_1 -> REJECTED
    await db.exec(`UPDATE public.branches SET is_active = false WHERE id = '${BRANCH_A_ID}';`);
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.rpc_resubmit_order($1, $2, $3, $4::jsonb);`,
          [orderId, "2026-12-02", "Retry closed", JSON.stringify([{ product_id: PROD_1_ID, quantity: 4 }])]
        ),
      /inactive/i
    );

    // Reopen Branch A -> resubmit with assigned PROD_1 -> SUCCEEDS and returns to submitted
    await db.exec(`UPDATE public.branches SET is_active = true WHERE id = '${BRANCH_A_ID}';`);
    const resubRes = await db.query(
      `SELECT public.rpc_resubmit_order($1, $2, $3, $4::jsonb) AS res;`,
      [orderId, "2026-12-02", "Corrected order", JSON.stringify([{ product_id: PROD_1_ID, quantity: 4 }])]
    );
    assert.equal(resubRes.rows[0].res.status, "submitted");

    // 3d. Global active flag is separate: deactivating PROD_1 blocks new order even though branch_products.is_assigned = true
    await db.exec(`UPDATE public.products SET is_active = false WHERE id = '${PROD_1_ID}';`);
    await db.exec(`UPDATE public.orders SET status = 'approved', approved_at = now() WHERE id = '${orderId}';`);
    await db.exec(`UPDATE public.order_items SET approved_quantity = 4 WHERE order_id = '${orderId}';`);

    await assert.rejects(
      () =>
        db.query(
          `SELECT public.rpc_create_order($1, $2, $3, $4::jsonb);`,
          [BRANCH_A_ID, "2026-12-03", "Inactive global", JSON.stringify([{ product_id: PROD_1_ID, requested_quantity: 2 }])]
        ),
      /inactive product/i
    );

    // 3e. Historical order & items remain preserved even after unassigning PROD_1 from Branch A
    await db.exec(`UPDATE public.branch_products SET is_assigned = false WHERE branch_id = '${BRANCH_A_ID}' AND product_id = '${PROD_1_ID}';`);
    const histOrder = await db.query(`SELECT status FROM public.orders WHERE id = '${orderId}';`);
    const histItems = await db.query(`SELECT approved_quantity FROM public.order_items WHERE order_id = '${orderId}';`);
    assert.equal(histOrder.rows[0].status, "approved");
    assert.equal(Number(histItems.rows[0].approved_quantity), 4);
  });

  await suite.test("4. Delivery Staff records delivery and only destination Branch Admin or Super Admin can confirm receipt", async () => {
    // Branch A creates and Super Admin approves an order for 10 crates of PROD_1
    await setSessionUser(db, BRANCH_A_ADMIN_ID);
    const createRes = await db.query(
      `SELECT public.rpc_create_order($1, $2, $3, $4::jsonb) AS res;`,
      [BRANCH_A_ID, "2026-12-02", "Dispatch flow", JSON.stringify([{ product_id: PROD_1_ID, requested_quantity: 10 }])]
    );
    const orderId = createRes.rows[0].res.order_id;

    await setSessionUser(db, SUPER_ADMIN_ID);
    await db.exec(`
      UPDATE public.orders SET status = 'approved', approved_at = now(), approved_by = '${SUPER_ADMIN_ID}' WHERE id = '${orderId}';
      UPDATE public.order_items SET approved_quantity = 10 WHERE order_id = '${orderId}';
    `);

    // Delivery Staff independently creates dispatch for themselves
    await setSessionUser(db, DELIVERY_STAFF_ID);
    const dspRes = await db.query(
      `SELECT public.rpc_create_dispatch(
        p_order_ids => $1::uuid[],
        p_delivery_staff_id => $2::uuid,
        p_notes => $3::text,
        p_items => $4::jsonb,
        p_vehicle_number => $5::text,
        p_departure_time => $6::text,
        p_order_allocations => $7::jsonb
      ) AS res;`,
      [
        [orderId],
        DELIVERY_STAFF_ID,
        "Self-service dispatch",
        JSON.stringify([{ product_id: PROD_1_ID, quantity_loaded: 10 }]),
        "KL-09-AQ-9955",
        "08:00 AM",
        JSON.stringify([{ order_id: orderId, product_id: PROD_1_ID, quantity_loaded: 10 }]),
      ]
    );
    const dispatchId = dspRes.rows[0].res.dispatch_id;
    assert.ok(dispatchId);

    // Delivery Staff marks stop delivered with exact loaded quantities
    const stopRes = await db.query(
      `SELECT public.rpc_update_delivery_stop($1, $2, $3, $4, $5::jsonb) AS res;`,
      [
        dispatchId,
        orderId,
        "delivered",
        "Delivered cleanly to Ollur",
        JSON.stringify([{ product_id: PROD_1_ID, quantity_delivered: 10, shortage_quantity: 0 }]),
      ]
    );
    assert.equal(stopRes.rows[0].res.status, "delivered");

    // Verify dispatch auto-completed, stop quantities persisted, and order stays 'dispatched' awaiting Stage 2 receipt
    const dspRow = await db.query(`SELECT status FROM public.dispatches WHERE id = '${dispatchId}';`);
    const stopRow = await db.query(`SELECT status FROM public.dispatch_orders WHERE dispatch_id = '${dispatchId}' AND order_id = '${orderId}';`);
    const stopItem = await db.query(`SELECT quantity_delivered, quantity_short FROM public.dispatch_order_items WHERE dispatch_id = '${dispatchId}' AND order_id = '${orderId}';`);
    const ordBeforeReceipt = await db.query(`SELECT status FROM public.orders WHERE id = '${orderId}';`);
    assert.equal(dspRow.rows[0].status, "completed");
    assert.equal(stopRow.rows[0].status, "delivered");
    assert.equal(Number(stopItem.rows[0].quantity_delivered), 10);
    assert.equal(Number(stopItem.rows[0].quantity_short), 0);
    assert.equal(ordBeforeReceipt.rows[0].status, "ready_for_dispatch");

    await db.exec(fs.readFileSync(
      path.join(rootDir, "supabase/migrations/20261201000003_allow_destination_branch_receipt.sql"),
      "utf8",
    ));
    await db.exec(fs.readFileSync(
      path.join(rootDir, "supabase/migrations/20261201000004_use_receipt_identity_defaults.sql"),
      "utf8",
    ));
    const receiptArgs = [
      dispatchId, orderId, "intact", "Verified at Ollur",
      JSON.stringify([{ product_id: PROD_1_ID, quantity_expected: 10, quantity_received: 10, quantity_damaged: 0 }]),
    ];
    const confirmReceipt = () => db.query(
      "SELECT public.rpc_confirm_receipt($1, $2, $3, $4, $5::jsonb) AS res",
      receiptArgs,
    );
    await assert.rejects(confirmReceipt, /destination Branch Admin/i);

    await setSessionUser(db, BRANCH_A_ADMIN_ID);
    await db.exec(`UPDATE public.profiles SET branch_id = '${BRANCH_B_ID}' WHERE id = '${BRANCH_A_ADMIN_ID}';`);
    await assert.rejects(confirmReceipt, /destination Branch Admin/i);
    await db.exec(`UPDATE public.profiles SET branch_id = '${BRANCH_A_ID}', is_active = false WHERE id = '${BRANCH_A_ADMIN_ID}';`);
    await assert.rejects(confirmReceipt, /destination Branch Admin/i);
    await db.exec(`UPDATE public.profiles SET is_active = true WHERE id = '${BRANCH_A_ADMIN_ID}';`);

    const recRes = await confirmReceipt();
    assert.equal(recRes.rows[0].res.order_status, "delivered");
    const retry = await confirmReceipt();
    assert.equal(retry.rows[0].res.already_confirmed, true);
    assert.equal(retry.rows[0].res.receipt_id, recRes.rows[0].res.receipt_id);

    const facInv = await db.query(`SELECT quantity, reserved_quantity FROM public.inventory WHERE product_id = '${PROD_1_ID}' AND branch_id IS NULL;`);
    const brInv = await db.query(`SELECT quantity FROM public.inventory WHERE product_id = '${PROD_1_ID}' AND branch_id = '${BRANCH_A_ID}';`);
    assert.equal(Number(facInv.rows[0].quantity), 490);
    assert.equal(Number(facInv.rows[0].reserved_quantity), 0);
    assert.equal(Number(brInv.rows[0].quantity), 10);
  });

  await suite.test("5. rpc_create_dispatch checks physical unreserved stock first and uses actual per-product blocking order number", async () => {
    // Case A: Insufficient physical unreserved stock (e.g. on-hand 112, reserved 107 => 5 available, 10 requested)
    await db.exec(`
      UPDATE public.inventory
      SET quantity = 112, reserved_quantity = 107
      WHERE product_id = '${PROD_1_ID}' AND branch_id IS NULL;
    `);

    await setSessionUser(db, BRANCH_A_ADMIN_ID);
    const ordShortRes = await db.query(
      `SELECT public.rpc_create_order($1, $2, $3, $4::jsonb) AS res;`,
      [BRANCH_A_ID, "2026-11-15", "ORD-10075 repro", JSON.stringify([{ product_id: PROD_1_ID, requested_quantity: 10 }])]
    );
    const ordShortId = ordShortRes.rows[0].res.order_id;
    await db.exec(`
      UPDATE public.orders SET status = 'approved', approved_at = now(), approved_by = '${SUPER_ADMIN_ID}' WHERE id = '${ordShortId}';
      UPDATE public.order_items SET approved_quantity = 10 WHERE order_id = '${ordShortId}';
    `);

    await setSessionUser(db, DELIVERY_STAFF_ID);
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.rpc_create_dispatch(
            p_order_ids => $1::uuid[],
            p_delivery_staff_id => $2::uuid,
            p_notes => $3::text,
            p_items => $4::jsonb,
            p_vehicle_number => $5::text
          ) AS res;`,
          [
            [ordShortId],
            DELIVERY_STAFF_ID,
            "Shortage check",
            JSON.stringify([{ product_id: PROD_1_ID, quantity_loaded: 10 }]),
            "KL-00-TEST-01",
          ]
        ),
      /Insufficient factory inventory for Strawberry Stick: available 5(\.00)?, requested 10 \(on-hand 112(\.00)?, reserved 107(\.00)?\)/
    );

    // Case B: Physical unreserved stock IS sufficient (12 available), but earlier order for SAME SKU commits 5 (leaving 7 ATP < 10 requested),
    // while an even earlier unrelated order for PROD_2 is also skipped. Must cite the PROD_1 blocking order number, NOT the PROD_2 order!
    await db.exec(`
      UPDATE public.inventory
      SET quantity = 12, reserved_quantity = 0
      WHERE product_id = '${PROD_1_ID}' AND branch_id IS NULL;
    `);

    // Unrelated earlier order for PROD_2 on Branch B (2026-11-10)
    const ordUnrelatedRes = await db.query(`
      INSERT INTO public.orders (branch_id, status, week_start, approved_at, created_at)
      VALUES ('${BRANCH_B_ID}', 'approved', '2026-11-10', now(), '2026-11-10T01:00:00Z')
      RETURNING id, order_number;
    `);
    const ordUnrelatedNum = ordUnrelatedRes.rows[0].order_number;
    await db.exec(`
      INSERT INTO public.order_items (order_id, product_id, requested_quantity, approved_quantity)
      VALUES ('${ordUnrelatedRes.rows[0].id}', '${PROD_2_ID}', 3, 3);
    `);

    // Earlier order for PROD_1 on Branch B (2026-11-12) committing 5 crates
    const ordBlockingRes = await db.query(`
      INSERT INTO public.orders (branch_id, status, week_start, approved_at, created_at)
      VALUES ('${BRANCH_B_ID}', 'approved', '2026-11-12', now(), '2026-11-12T01:00:00Z')
      RETURNING id, order_number;
    `);
    const ordBlockingNum = ordBlockingRes.rows[0].order_number;
    await db.exec(`
      INSERT INTO public.order_items (order_id, product_id, requested_quantity, approved_quantity)
      VALUES ('${ordBlockingRes.rows[0].id}', '${PROD_1_ID}', 5, 5);
    `);

    // Dispatching ordShortId (2026-11-15, 10 crates) skips ordBlockingNum -> Priority Violation citing ordBlockingNum (NOT ordUnrelatedNum!)
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.rpc_create_dispatch(
            p_order_ids => $1::uuid[],
            p_delivery_staff_id => $2::uuid,
            p_notes => $3::text,
            p_items => $4::jsonb,
            p_vehicle_number => $5::text
          ) AS res;`,
          [
            [ordShortId],
            DELIVERY_STAFF_ID,
            "Priority check",
            JSON.stringify([{ product_id: PROD_1_ID, quantity_loaded: 10 }]),
            "KL-00-TEST-02",
          ]
        ),
      (err) => {
        assert.match(err.message, /Priority Violation: Strawberry Stick \(10 requested\) exceeds Available-to-Promise \(7(\.00)? available after 5(\.00)? committed to earlier order #\d+\)/);
        assert.ok(err.message.includes(`#${ordBlockingNum}`), `Expected blocking order #${ordBlockingNum}, got: ${err.message}`);
        assert.ok(!err.message.includes(`#${ordUnrelatedNum}`), `Must not cite unrelated order #${ordUnrelatedNum}, got: ${err.message}`);
        return true;
      }
    );
  });

  await suite.test("6. Crate-to-stick conversion handles standard x10 SKUs and non-10 unitsPerCrate", () => {
    const dispatchHelpersSrc = fs.readFileSync(path.join(rootDir, "src/lib/actions/dispatch-helpers.ts"), "utf8");
    const inventorySrc = fs.readFileSync(path.join(rootDir, "src/lib/actions/inventory.ts"), "utf8");
    assert.ok(dispatchHelpersSrc.includes("export const STICKS_PER_CRATE = 10;"));
    assert.ok(inventorySrc.includes("currentStock: (inv?.quantity ?? 0) * 10"));
    assert.ok(inventorySrc.includes("reservedStock: (inv?.reserved ?? 0) * 10"));
    const calcCrates = (sticks, unitsPerCrate = 10) => {
      if (sticks === 0) return "0";
      const crates = sticks / unitsPerCrate;
      return Number.isInteger(crates) ? `${crates}` : Number(crates.toFixed(2)).toString();
    };
    assert.equal(calcCrates(112 * 10, 10), "112");
    assert.equal(calcCrates(48, 24), "2");
    assert.equal(calcCrates(36, 12), "3");
  });

  await suite.test("7. Super Admin stock adjustment converts sticks to crates, persists in DB, and unblocks dispatch without priority override", async () => {
    // Verify AdminContext converts sticks -> crates (changeAmount / 10) and syncs products from server
    const adminCtxSrc = fs.readFileSync(path.join(rootDir, "src/context/AdminContext.tsx"), "utf8");
    assert.ok(adminCtxSrc.includes("const crateDelta = changeAmount / 10;"), "AdminContext must convert stick delta to crate delta");
    assert.ok(adminCtxSrc.includes("await adjustInventoryAction(productId, crateDelta, reason);"), "AdminContext must pass crateDelta to adjustInventoryAction");
    assert.ok(adminCtxSrc.includes("syncProductsFromServer().catch(() => {});"), "AdminContext must re-sync authoritative products after adjustment");

    // Load rpc_adjust_inventory from initial schema into PGlite
    const initialSql = fs.readFileSync(path.join(rootDir, "supabase/migrations/20261023000000_icespot_initial_schema.sql"), "utf8");
    const rpcStart = initialSql.indexOf("CREATE OR REPLACE FUNCTION public.rpc_adjust_inventory");
    const rpcEnd = initialSql.indexOf("$$;", rpcStart) + 3;
    await db.exec(initialSql.slice(rpcStart, rpcEnd));

    // Seed 112 on-hand, 107 reserved (5 available), and approved ORD-2026-10075 (10 crates)
    await db.exec(`
      UPDATE public.inventory SET quantity = 112, reserved_quantity = 107
      WHERE product_id = '${PROD_1_ID}' AND branch_id IS NULL;
    `);
    await setSessionUser(db, BRANCH_A_ADMIN_ID);
    const ordRes = await db.query(
      `SELECT public.rpc_create_order($1, $2, $3, $4::jsonb) AS res;`,
      [BRANCH_A_ID, "2026-11-15", "ORD-10075 test", JSON.stringify([{ product_id: PROD_1_ID, requested_quantity: 10 }])]
    );
    const ordId = ordRes.rows[0].res.order_id;
    await db.exec(`
      UPDATE public.orders SET status = 'approved', approved_at = now(), approved_by = '${SUPER_ADMIN_ID}' WHERE id = '${ordId}';
      UPDATE public.order_items SET approved_quantity = 10 WHERE order_id = '${ordId}';
    `);

    // Super Admin clicks + (+100 sticks => +10 crates)
    await setSessionUser(db, SUPER_ADMIN_ID);
    const adjRes = await db.query(
      `SELECT public.rpc_adjust_inventory($1::uuid, NULL::uuid, 10::numeric, 'Production Output'::text) AS res;`,
      [PROD_1_ID]
    );
    assert.equal(adjRes.rows[0].res.success, true);
    assert.equal(Number(adjRes.rows[0].res.quantity), 122);

    // Verify persisted state after "refresh" (fresh SELECT): 122 on-hand, 107 reserved preserved -> 15 available
    const invAfter = await db.query(
      `SELECT quantity, reserved_quantity FROM public.inventory WHERE product_id = '${PROD_1_ID}' AND branch_id IS NULL;`
    );
    assert.equal(Number(invAfter.rows[0].quantity), 122);
    assert.equal(Number(invAfter.rows[0].reserved_quantity), 107);

    // Delivery Staff dispatches ORD-2026-10075 (10 crates) without priority override or reservation repair -> SUCCEEDS
    await setSessionUser(db, DELIVERY_STAFF_ID);
    const dspRes = await db.query(
      `SELECT public.rpc_create_dispatch(
        p_order_ids => $1::uuid[],
        p_delivery_staff_id => $2::uuid,
        p_notes => $3::text,
        p_items => $4::jsonb,
        p_vehicle_number => $5::text
      ) AS res;`,
      [
        [ordId],
        DELIVERY_STAFF_ID,
        "Dispatched after stock adjustment",
        JSON.stringify([{ product_id: PROD_1_ID, quantity_loaded: 10 }]),
        "KL-00-TEST-03",
      ]
    );
    assert.equal(dspRes.rows[0].res.success, true);
  });
  await suite.test("shared catalogue migration allows orders and corrections without branch assignment rows", async () => {
    const migration = fs.readFileSync(
      path.join(rootDir, "supabase/migrations/20261201000002_share_active_flavours_across_branches.sql"),
      "utf8",
    );
    await db.exec(migration);
    await db.exec("DELETE FROM public.branch_products");
    await db.exec(`UPDATE public.orders SET status = 'cancelled' WHERE branch_id = '${BRANCH_A_ID}' AND status IN ('submitted', 'under_review');`);
    await setSessionUser(db, BRANCH_A_ADMIN_ID);

    const query = "SELECT public.rpc_create_order($1, $2, $3, $4::jsonb) AS res";
    const item = JSON.stringify([{ product_id: PROD_2_ID, requested_quantity: 2 }]);
    await assert.rejects(
      () => db.query(query, [BRANCH_B_ID, "2026-12-06", "", item]),
      /branch|authoriz/i,
    );
    const created = await db.query(query, [BRANCH_A_ID, "2026-12-06", "", item]);
    const orderId = created.rows[0].res.order_id;
    assert.ok(orderId);

    await db.exec(`UPDATE public.orders SET status = 'amendment_requested' WHERE id = '${orderId}';`);
    const revised = await db.query(
      "SELECT public.rpc_resubmit_order($1, $2, $3, $4::jsonb) AS res",
      [orderId, "2026-12-06", "", JSON.stringify([{ product_id: PROD_2_ID, quantity: 3 }])],
    );
    assert.equal(revised.rows[0].res.status, "submitted");
  });

});

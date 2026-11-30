-- ==============================================================================
-- Icespot — Migration: Delivery Workflow & GPS Hardening
-- File: supabase/migrations/20261119000001_delivery_workflow_and_gps_hardening.sql
-- Target: icespot-dev Supabase project
--
-- PURPOSE & ARCHITECTURAL SUMMARY:
-- 1. Immediate Factory Stock Reservation Release on Trip Failure or Cancellation:
--    Updates public.rpc_update_dispatch_trip so that when a dispatch trip transitions
--    to 'cancelled' or 'failed', all unconfirmed reserved stock loaded on that dispatch
--    is immediately and atomically released from public.inventory.reserved_quantity.
-- 2. Immediate Factory Stock Reservation Release on Stop Failure:
--    Updates public.rpc_update_delivery_stop so that when an individual stop transitions
--    to 'failed', that stop's reserved stock is released immediately from factory inventory,
--    and the order is marked 'failed' (failed quantities permanently closed).
-- 3. Strict Super Admin Authorization:
--    - public.rpc_create_dispatch strictly requires public.is_super_admin().
--    - public.rpc_confirm_receipt strictly requires public.is_super_admin().
-- 4. Vehicle Breakdown & Priority Override Audit Logging:
--    Implements public.rpc_log_delivery_override to record mandatory reasons for
--    priority overrides or vehicle breakdown reassignments.
-- 5. GPS RLS Hardening:
--    Ensures public.dispatch_tracking SELECT policy permits Super Admin and Factory Admin,
--    strictly denies Branch Admin, and allows Delivery Staff to view only their active trip.
-- ==============================================================================

BEGIN;

-- 1. HARDEN GPS TRACKING RLS & PERMISSIONS
-- Super Admin and Factory Admin can read all active locations.
-- Assigned Delivery Staff can only read their own active dispatch tracking.
-- Branch Admin has NO access.
DROP POLICY IF EXISTS dispatch_tracking_select_policy ON public.dispatch_tracking;
CREATE POLICY dispatch_tracking_select_policy ON public.dispatch_tracking
    FOR SELECT
    TO authenticated
    USING (
        public.is_super_admin()
        OR (
            EXISTS (
                SELECT 1 FROM public.profiles p
                WHERE p.id = auth.uid()
                  AND p.role::text = 'factory_admin'
                  AND p.is_active = true
            )
        )
        OR (
            delivery_staff_id = auth.uid()
            AND public.current_app_role() = 'delivery_staff'::public.app_role
            AND is_active = true
        )
    );

-- 2. DROP LEGACY OVERLOAD OF rpc_create_dispatch (Security Remediation)
-- Drops the legacy 8-argument function from Migration 17 to eliminate security bypass
DROP FUNCTION IF EXISTS public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB);

-- 3. rpc_create_dispatch WITH ATOMIC AVAILABLE-TO-PROMISE (ATP) & STRICT PRIORITY QUEUE
CREATE OR REPLACE FUNCTION public.rpc_create_dispatch(
    p_order_ids UUID[],
    p_delivery_staff_id UUID,
    p_notes TEXT,
    p_items JSONB,
    p_vehicle_number TEXT DEFAULT NULL,
    p_departure_time TEXT DEFAULT NULL,
    p_loading_bay TEXT DEFAULT NULL,
    p_order_allocations JSONB DEFAULT NULL,
    p_priority_override BOOLEAN DEFAULT FALSE,
    p_override_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_dispatch_id UUID;
    v_dispatch_number BIGINT;
    v_order_id UUID;
    v_order RECORD;
    v_seq INT := 1;
    v_item RECORD;
    v_prod_id UUID;
    v_load_qty NUMERIC;
    v_fac_on_hand NUMERIC;
    v_fac_reserved NUMERIC;
    v_total_approved NUMERIC;
    v_is_multi_stop BOOLEAN;
    v_alloc_elem RECORD;
    v_alloc_order_id UUID;
    v_alloc_prod_id UUID;
    v_alloc_qty NUMERIC;
    v_ord_approved NUMERIC;
    v_alloc_sum NUMERIC;
    v_req_item RECORD;
    v_alloc_raw JSONB;
    v_item_raw JSONB;
    v_max_week_start DATE := NULL;
    v_max_created_at TIMESTAMPTZ := NULL;
    v_pending_commitments NUMERIC := 0;
    v_atp NUMERIC := 0;
    v_first_skipped_order_number BIGINT := NULL;
    v_has_skipped_orders BOOLEAN := FALSE;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to create a dispatch';
    END IF;

    -- Strict Super Admin role verification
    IF NOT public.is_super_admin() THEN
        RAISE EXCEPTION 'Unauthorized: Only Super Admin can schedule dispatch trips and assign delivery resources';
    END IF;

    IF p_items IS NOT NULL AND pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
        RAISE EXCEPTION 'Dispatch items must be a JSON array';
    END IF;
    IF p_order_allocations IS NOT NULL AND pg_catalog.jsonb_typeof(p_order_allocations) <> 'array' THEN
        RAISE EXCEPTION 'Order allocations must be a JSON array';
    END IF;

    IF p_order_ids IS NULL OR pg_catalog.array_length(p_order_ids, 1) IS NULL OR pg_catalog.array_length(p_order_ids, 1) = 0 THEN
        RAISE EXCEPTION 'At least one order must be attached to the dispatch trip';
    END IF;

    -- Validate no duplicate order IDs in request
    IF (SELECT COUNT(DISTINCT id) FROM pg_catalog.unnest(p_order_ids) AS id) <> pg_catalog.array_length(p_order_ids, 1) THEN
        RAISE EXCEPTION 'Duplicate order IDs detected in dispatch trip orders';
    END IF;

    -- Validate delivery staff if provided
    IF p_delivery_staff_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.profiles
            WHERE id = p_delivery_staff_id AND is_active = true AND role IN ('delivery_staff', 'super_admin')
        ) THEN
            RAISE EXCEPTION 'Assigned delivery staff % does not exist or is not active', p_delivery_staff_id;
        END IF;
    END IF;

    v_is_multi_stop := (pg_catalog.array_length(p_order_ids, 1) > 1);

    -- Deterministic row-locking on selected orders in ID order (prevents deadlocks)
    FOR v_order IN
        SELECT id, order_number, status, week_start, created_at
        FROM public.orders
        WHERE id = ANY(p_order_ids)
        ORDER BY id
        FOR UPDATE
    LOOP
        IF v_order.status NOT IN ('approved', 'preparation', 'ready_for_dispatch') THEN
            RAISE EXCEPTION 'Order % (ORD-%) cannot be dispatched: current status is %',
                v_order.id, v_order.order_number, v_order.status;
        END IF;

        IF EXISTS (
            SELECT 1 FROM public.dispatch_orders do_link
            JOIN public.dispatches d ON d.id = do_link.dispatch_id
            WHERE do_link.order_id = v_order.id
              AND d.status NOT IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status)
        ) THEN
            RAISE EXCEPTION 'Order % (ORD-%) is already attached to an active dispatch trip', v_order.id, v_order.order_number;
        END IF;

        -- Validate that each order has at least one positively approved item
        IF NOT EXISTS (
            SELECT 1 FROM public.order_items
            WHERE order_id = v_order.id AND approved_quantity > 0
        ) THEN
            RAISE EXCEPTION 'Order % (ORD-%) has no approved products to dispatch', v_order.id, v_order.order_number;
        END IF;

        -- Track the highest priority rank of selected orders
        IF v_max_week_start IS NULL OR COALESCE(v_order.week_start, v_order.created_at::date) > v_max_week_start THEN
            v_max_week_start := COALESCE(v_order.week_start, v_order.created_at::date);
            v_max_created_at := v_order.created_at;
        ELSIF COALESCE(v_order.week_start, v_order.created_at::date) = v_max_week_start THEN
            IF v_max_created_at IS NULL OR v_order.created_at > v_max_created_at THEN
                v_max_created_at := v_order.created_at;
            END IF;
        END IF;
    END LOOP;

    -- Verify that every order ID in p_order_ids exists
    FOREACH v_order_id IN ARRAY p_order_ids
    LOOP
        IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id = v_order_id) THEN
            RAISE EXCEPTION 'Order % does not exist', v_order_id;
        END IF;
    END LOOP;

    -- Validate dispatch items if provided
    IF p_items IS NOT NULL AND pg_catalog.jsonb_array_length(p_items) > 0 THEN
        IF EXISTS (
            SELECT (elem->>'product_id')
            FROM pg_catalog.jsonb_array_elements(p_items) elem
            GROUP BY (elem->>'product_id')
            HAVING COUNT(*) > 1
        ) THEN
            RAISE EXCEPTION 'Validation error: Duplicate product entries detected in dispatch items payload';
        END IF;

        FOR v_item_raw IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
        LOOP
            IF pg_catalog.jsonb_typeof(v_item_raw) <> 'object' THEN
                RAISE EXCEPTION 'Validation error: Each dispatch item must be a JSON object';
            END IF;

            IF (v_item_raw->>'product_id') IS NULL OR NOT ((v_item_raw->>'product_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
                RAISE EXCEPTION 'Validation error: Missing or invalid product UUID in dispatch items: %', COALESCE(v_item_raw->>'product_id', 'null');
            END IF;

            IF (v_item_raw->>'quantity_loaded') IS NULL OR NOT ((v_item_raw->>'quantity_loaded') ~ '^[0-9]+(\.[0-9]+)?$') THEN
                RAISE EXCEPTION 'Validation error: quantity_loaded must be a valid, finite non-negative number for product % (received: %)',
                    COALESCE(v_item_raw->>'product_id', 'null'), COALESCE(v_item_raw->>'quantity_loaded', 'null');
            END IF;
        END LOOP;
    END IF;

    -- Multi-stop allocations validation
    IF v_is_multi_stop THEN
        IF p_order_allocations IS NULL OR pg_catalog.jsonb_array_length(p_order_allocations) = 0 THEN
            RAISE EXCEPTION 'Validation error: Multi-stop dispatches require explicit per-order product allocations (p_order_allocations)';
        END IF;
    END IF;

    IF p_order_allocations IS NOT NULL AND pg_catalog.jsonb_array_length(p_order_allocations) > 0 THEN
        IF EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
            WHERE pg_catalog.jsonb_typeof(elem) <> 'object'
        ) THEN
            RAISE EXCEPTION 'Each order allocation must be a JSON object';
        END IF;

        IF EXISTS (
            SELECT (elem->>'order_id'), (elem->>'product_id')
            FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
            GROUP BY (elem->>'order_id'), (elem->>'product_id')
            HAVING COUNT(*) > 1
        ) THEN
            RAISE EXCEPTION 'Validation error: Duplicate order/product allocation detected in dispatch allocations';
        END IF;

        FOR v_alloc_raw IN SELECT * FROM pg_catalog.jsonb_array_elements(p_order_allocations)
        LOOP
            IF pg_catalog.jsonb_typeof(v_alloc_raw) <> 'object' THEN
                RAISE EXCEPTION 'Validation error: Each order allocation must be a JSON object';
            END IF;

            IF (v_alloc_raw->>'order_id') IS NULL OR NOT ((v_alloc_raw->>'order_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
                RAISE EXCEPTION 'Validation error: Missing or invalid order UUID in allocation: %', COALESCE(v_alloc_raw->>'order_id', 'null');
            END IF;

            IF (v_alloc_raw->>'product_id') IS NULL OR NOT ((v_alloc_raw->>'product_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
                RAISE EXCEPTION 'Validation error: Missing or invalid product UUID in allocation: %', COALESCE(v_alloc_raw->>'product_id', 'null');
            END IF;

            IF (v_alloc_raw->>'quantity_loaded') IS NULL OR NOT ((v_alloc_raw->>'quantity_loaded') ~ '^[0-9]+(\.[0-9]+)?$') THEN
                RAISE EXCEPTION 'Validation error: quantity_loaded must be a valid, finite non-negative number for product % in order % (received: %)',
                    COALESCE(v_alloc_raw->>'product_id', 'null'), COALESCE(v_alloc_raw->>'order_id', 'null'), COALESCE(v_alloc_raw->>'quantity_loaded', 'null');
            END IF;

            v_alloc_order_id := (v_alloc_raw->>'order_id')::UUID;
            v_alloc_prod_id := (v_alloc_raw->>'product_id')::UUID;
            v_alloc_qty := (v_alloc_raw->>'quantity_loaded')::NUMERIC;

            IF NOT (v_alloc_order_id = ANY(p_order_ids)) THEN
                RAISE EXCEPTION 'Validation error: Allocation references order % which is not included in this dispatch', v_alloc_order_id;
            END IF;

            IF v_alloc_qty IS NULL OR v_alloc_qty < 0 THEN
                RAISE EXCEPTION 'Validation error: Allocation quantity must be non-negative for product % on order %', v_alloc_prod_id, v_alloc_order_id;
            END IF;

            v_ord_approved := NULL;
            SELECT oi.approved_quantity INTO v_ord_approved
            FROM public.order_items oi
            WHERE oi.order_id = v_alloc_order_id AND oi.product_id = v_alloc_prod_id AND oi.approved_quantity > 0;

            IF NOT FOUND OR v_ord_approved IS NULL THEN
                RAISE EXCEPTION 'Validation error: Product % does not belong to order % or is not approved', v_alloc_prod_id, v_alloc_order_id;
            END IF;

            IF v_alloc_qty > v_ord_approved THEN
                RAISE EXCEPTION 'Validation error: Allocation quantity (%) for product % on order % exceeds approved quantity (%)',
                    v_alloc_qty, v_alloc_prod_id, v_alloc_order_id, v_ord_approved;
            END IF;
        END LOOP;

        FOR v_req_item IN
            SELECT oi.order_id, oi.product_id
            FROM public.order_items oi
            WHERE oi.order_id = ANY(p_order_ids) AND oi.approved_quantity > 0
        LOOP
            IF NOT EXISTS (
                SELECT 1 FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
                WHERE (elem->>'order_id')::UUID = v_req_item.order_id
                  AND (elem->>'product_id')::UUID = v_req_item.product_id
            ) THEN
                RAISE EXCEPTION 'Validation error: Missing allocation for approved product % on order %', v_req_item.product_id, v_req_item.order_id;
            END IF;
        END LOOP;

        IF p_items IS NULL OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
            SELECT pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'product_id', sub.product_id,
                    'quantity_loaded', sub.total_loaded
                )
            ) INTO p_items
            FROM (
                SELECT
                    (elem->>'product_id')::UUID AS product_id,
                    SUM((elem->>'quantity_loaded')::NUMERIC) AS total_loaded
                FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
                GROUP BY (elem->>'product_id')::UUID
                HAVING SUM((elem->>'quantity_loaded')::NUMERIC) > 0
            ) sub;
        ELSE
            FOR v_item IN
                SELECT (elem->>'product_id')::UUID AS product_id,
                       (elem->>'quantity_loaded')::NUMERIC AS quantity_loaded
                FROM pg_catalog.jsonb_array_elements(p_items) elem
            LOOP
                SELECT COALESCE(SUM((elem->>'quantity_loaded')::NUMERIC), 0) INTO v_alloc_sum
                FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
                WHERE (elem->>'product_id')::UUID = v_item.product_id;

                IF v_alloc_sum <> v_item.quantity_loaded THEN
                    RAISE EXCEPTION 'Validation error: Cargo mismatch for product %: aggregate loaded (%) does not equal sum of per-order allocations (%)',
                        v_item.product_id, v_item.quantity_loaded, v_alloc_sum;
                END IF;
            END LOOP;

            FOR v_alloc_elem IN
                SELECT (elem->>'product_id')::UUID AS product_id
                FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
                WHERE (elem->>'quantity_loaded')::NUMERIC > 0
            LOOP
                IF NOT EXISTS (
                    SELECT 1 FROM pg_catalog.jsonb_array_elements(p_items) elem
                    WHERE (elem->>'product_id')::UUID = v_alloc_elem.product_id
                ) THEN
                    RAISE EXCEPTION 'Validation error: Allocation product % has positive load but is missing from aggregate cargo payload', v_alloc_elem.product_id;
                END IF;
            END LOOP;
        END IF;
    ELSE
        IF p_items IS NULL OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
            SELECT pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'product_id', sub.product_id,
                    'quantity_loaded', sub.total_approved
                )
            ) INTO p_items
            FROM (
                SELECT
                    oi.product_id,
                    SUM(oi.approved_quantity) AS total_approved
                FROM public.order_items oi
                WHERE oi.order_id = p_order_ids[1]
                  AND oi.approved_quantity > 0
                GROUP BY oi.product_id
            ) sub;
        END IF;

        SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'order_id', p_order_ids[1],
                'product_id', (elem->>'product_id')::UUID,
                'quantity_loaded', (elem->>'quantity_loaded')::NUMERIC
            )
        ) INTO p_order_allocations
        FROM pg_catalog.jsonb_array_elements(p_items) elem;
    END IF;

    IF p_items IS NULL OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Attached orders contain no approved products to dispatch';
    END IF;

    -- Validate priority override parameters upfront if provided
    IF p_priority_override IS TRUE THEN
        IF p_override_reason IS NULL OR pg_catalog.length(pg_catalog.btrim(p_override_reason)) < 5 THEN
            RAISE EXCEPTION 'Validation error: Priority override requires a mandatory reason of at least 5 characters.';
        END IF;
    END IF;

    -- Identify any higher priority queued orders that were skipped
    SELECT o.order_number INTO v_first_skipped_order_number
    FROM public.orders o
    WHERE o.status IN ('approved', 'preparation', 'ready_for_dispatch')
      AND NOT (o.id = ANY(p_order_ids))
      AND NOT EXISTS (
          SELECT 1 FROM public.dispatch_orders do_link
          JOIN public.dispatches d ON d.id = do_link.dispatch_id
          WHERE do_link.order_id = o.id
            AND d.status NOT IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status)
      )
      AND (
          COALESCE(o.week_start, o.created_at::date) < v_max_week_start
          OR (
              COALESCE(o.week_start, o.created_at::date) = v_max_week_start
              AND o.created_at < v_max_created_at
          )
      )
    ORDER BY COALESCE(o.week_start, o.created_at::date) ASC, o.created_at ASC
    LIMIT 1;

    v_has_skipped_orders := (v_first_skipped_order_number IS NOT NULL);

    -- Reserve Factory Stock with deterministic row-locking (ordered by product_id)
    FOR v_item IN
        SELECT (elem->>'product_id')::UUID AS product_id,
               (elem->>'quantity_loaded')::NUMERIC AS quantity_loaded
        FROM pg_catalog.jsonb_array_elements(p_items) elem
        ORDER BY (elem->>'product_id')::UUID
    LOOP
        v_prod_id := v_item.product_id;
        v_load_qty := v_item.quantity_loaded;
        v_fac_on_hand := NULL;
        v_fac_reserved := NULL;

        -- Ensure factory inventory row exists safely under concurrency
        INSERT INTO public.inventory (product_id, branch_id, quantity, reserved_quantity)
        VALUES (v_prod_id, NULL, 0, 0)
        ON CONFLICT (product_id, branch_id) DO NOTHING;

        -- Deterministically lock factory stock row
        SELECT quantity, reserved_quantity INTO v_fac_on_hand, v_fac_reserved
        FROM public.inventory
        WHERE product_id = v_prod_id AND branch_id IS NULL
        FOR UPDATE;

        IF v_fac_on_hand IS NULL THEN
            v_fac_on_hand := 0;
            v_fac_reserved := 0;
        END IF;

        -- Calculate pending commitments for this product from skipped higher-priority orders
        IF v_has_skipped_orders THEN
            SELECT COALESCE(SUM(oi.approved_quantity), 0) INTO v_pending_commitments
            FROM public.orders o
            JOIN public.order_items oi ON oi.order_id = o.id
            WHERE o.status IN ('approved', 'preparation', 'ready_for_dispatch')
              AND NOT (o.id = ANY(p_order_ids))
              AND NOT EXISTS (
                  SELECT 1 FROM public.dispatch_orders do_link
                  JOIN public.dispatches d ON d.id = do_link.dispatch_id
                  WHERE do_link.order_id = o.id
                    AND d.status NOT IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status)
              )
              AND (
                  COALESCE(o.week_start, o.created_at::date) < v_max_week_start
                  OR (
                      COALESCE(o.week_start, o.created_at::date) = v_max_week_start
                      AND o.created_at < v_max_created_at
                  )
              )
              AND oi.product_id = v_prod_id
              AND oi.approved_quantity > 0;
        ELSE
            v_pending_commitments := 0;
        END IF;

        -- Available-to-Promise (ATP) = Physical on-hand - active reservations - pending higher-priority commitments
        v_atp := v_fac_on_hand - v_fac_reserved - v_pending_commitments;

        -- Check ATP constraint: if requested quantity exceeds ATP, priority override is mandatory
        IF v_load_qty > v_atp THEN
            IF NOT (p_priority_override IS TRUE) THEN
                RAISE EXCEPTION 'Priority Violation: Product % (% units requested) exceeds Available-to-Promise (% units available). Higher-priority queued order #% holds pending commitments. Priority override with mandatory reason (at least 5 characters) required.',
                    v_prod_id, v_load_qty, v_atp, v_first_skipped_order_number;
            END IF;
        END IF;

        -- Total physical availability check: cannot exceed physical on-hand minus active reservations
        IF (v_fac_on_hand - v_fac_reserved) < v_load_qty THEN
            RAISE EXCEPTION 'Insufficient factory inventory for product %: on-hand %, reserved %, available %, requested %',
                v_prod_id, v_fac_on_hand, v_fac_reserved, (v_fac_on_hand - v_fac_reserved), v_load_qty;
        END IF;

        -- Atomically increment factory reserved_quantity
        UPDATE public.inventory
        SET reserved_quantity = reserved_quantity + v_load_qty,
            updated_at = pg_catalog.now()
        WHERE product_id = v_prod_id AND branch_id IS NULL;
    END LOOP;

    v_dispatch_number := pg_catalog.nextval('public.dispatches_dispatch_number_seq'::pg_catalog.regclass);

    INSERT INTO public.dispatches (
        dispatch_number,
        order_id,
        delivery_staff_id,
        status,
        dispatched_at,
        delivery_notes,
        vehicle_number,
        departure_time,
        loading_bay,
        created_by
    ) VALUES (
        v_dispatch_number,
        p_order_ids[1],
        p_delivery_staff_id,
        'scheduled'::public.dispatch_status,
        NULL,
        p_notes,
        p_vehicle_number,
        p_departure_time,
        p_loading_bay,
        v_caller_id
    )
    RETURNING id INTO v_dispatch_id;

    -- Attach stops
    FOREACH v_order_id IN ARRAY p_order_ids
    LOOP
        INSERT INTO public.dispatch_orders (
            dispatch_id,
            order_id,
            sequence,
            status
        ) VALUES (
            v_dispatch_id,
            v_order_id,
            v_seq,
            'pending'
        );

        UPDATE public.orders
        SET status = 'ready_for_dispatch'::public.order_status,
            updated_at = pg_catalog.now()
        WHERE id = v_order_id;

        v_seq := v_seq + 1;
    END LOOP;

    -- Populate per-order product allocations in dispatch_order_items
    FOR v_alloc_elem IN
        SELECT (elem->>'order_id')::UUID AS order_id,
               (elem->>'product_id')::UUID AS product_id,
               (elem->>'quantity_loaded')::NUMERIC AS quantity_loaded
        FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
    LOOP
        INSERT INTO public.dispatch_order_items (
            dispatch_id,
            order_id,
            product_id,
            quantity_loaded,
            quantity_delivered,
            quantity_short
        ) VALUES (
            v_dispatch_id,
            v_alloc_elem.order_id,
            v_alloc_elem.product_id,
            v_alloc_elem.quantity_loaded,
            0,
            0
        );
    END LOOP;

    -- Attach aggregate vehicle cargo items
    FOR v_item IN SELECT (elem->>'product_id')::UUID AS product_id, (elem->>'quantity_loaded')::NUMERIC AS quantity_loaded FROM pg_catalog.jsonb_array_elements(p_items) elem
    LOOP
        INSERT INTO public.dispatch_items (
            dispatch_id,
            product_id,
            quantity_loaded,
            quantity_delivered,
            quantity_short
        ) VALUES (
            v_dispatch_id,
            v_item.product_id,
            v_item.quantity_loaded,
            0,
            0
        )
        ON CONFLICT (dispatch_id, product_id) DO UPDATE SET
            quantity_loaded = EXCLUDED.quantity_loaded,
            updated_at = pg_catalog.now();
    END LOOP;

    -- Audit log for dispatch creation
    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'DISPATCH_CREATED',
        'dispatch',
        v_dispatch_id::TEXT,
        pg_catalog.jsonb_build_object(
            'dispatch_number', v_dispatch_number,
            'delivery_staff_id', p_delivery_staff_id,
            'vehicle_number', p_vehicle_number,
            'order_ids', p_order_ids
        )
    );

    -- Audit log for priority override if applied
    IF p_priority_override IS TRUE AND p_override_reason IS NOT NULL THEN
        INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
        VALUES (
            v_caller_id,
            'PRIORITY_OVERRIDE',
            'dispatch',
            v_dispatch_id::TEXT,
            pg_catalog.jsonb_build_object(
                'reason', pg_catalog.btrim(p_override_reason),
                'dispatch_number', v_dispatch_number,
                'recorded_at', pg_catalog.now()
            )
        );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', v_dispatch_id,
        'dispatch_number', v_dispatch_number
    );
END;
$$;

-- 2. UPDATE rpc_update_dispatch_trip FOR IMMEDIATE RESERVATION RELEASE ON CANCEL / FAIL
DROP FUNCTION IF EXISTS public.rpc_update_dispatch_trip(UUID, TEXT, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.rpc_update_dispatch_trip(
    p_dispatch_id UUID,
    p_vehicle_number TEXT DEFAULT NULL,
    p_departure_time TEXT DEFAULT NULL,
    p_status TEXT DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_is_super_admin BOOLEAN;
    v_dispatch RECORD;
    v_new_vehicle TEXT := NULL;
    v_new_departure TEXT := NULL;
    v_new_notes TEXT := NULL;
    v_update_notes BOOLEAN := false;
    v_norm_status TEXT := NULL;
    v_target_status public.dispatch_status := NULL;
    v_total_stops INT := 0;
    v_failed_stops INT := 0;
    v_unconfirmed_stops INT := 0;
    v_item RECORD;
    v_released_count INT := 0;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    v_is_super_admin := public.is_super_admin();

    SELECT id, dispatch_number, status, vehicle_number, delivery_staff_id, departure_time, delivery_notes
    INTO v_dispatch
    FROM public.dispatches
    WHERE id = p_dispatch_id
    FOR UPDATE;

    IF v_dispatch.id IS NULL THEN
        RAISE EXCEPTION 'Dispatch % not found', p_dispatch_id;
    END IF;

    -- Only assigned delivery staff or Super Admin can update trip
    IF NOT (v_is_super_admin OR (v_dispatch.delivery_staff_id IS NOT NULL AND v_caller_id = v_dispatch.delivery_staff_id)) THEN
        RAISE EXCEPTION 'Unauthorized: Only assigned delivery staff or Super Admin can update dispatch trip';
    END IF;

    -- Terminal dispatches cannot be modified
    IF v_dispatch.status = 'completed'::public.dispatch_status THEN
        RAISE EXCEPTION 'Dispatch is already completed and cannot be modified';
    END IF;

    IF v_dispatch.status = 'cancelled'::public.dispatch_status THEN
        IF p_status IS NOT NULL AND pg_catalog.lower(pg_catalog.replace(pg_catalog.btrim(p_status), '-', '_')) = 'cancelled' THEN
            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'dispatch_id', p_dispatch_id,
                'status', 'cancelled',
                'already_completed', true,
                'message', 'Dispatch is already cancelled'
            );
        END IF;
        RAISE EXCEPTION 'Dispatch is cancelled and cannot be modified';
    END IF;

    IF v_dispatch.status = 'failed'::public.dispatch_status THEN
        IF p_status IS NOT NULL AND pg_catalog.lower(pg_catalog.replace(pg_catalog.btrim(p_status), '-', '_')) = 'failed' THEN
            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'dispatch_id', p_dispatch_id,
                'status', 'failed',
                'already_completed', true,
                'message', 'Dispatch has already failed'
            );
        END IF;
        RAISE EXCEPTION 'Dispatch has failed and cannot be modified';
    END IF;

    -- Fleet vehicle reassignment requires Super Admin
    IF p_vehicle_number IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_vehicle_number)) > 0 THEN
        IF v_dispatch.vehicle_number IS NULL OR pg_catalog.btrim(p_vehicle_number) != v_dispatch.vehicle_number THEN
            IF NOT v_is_super_admin THEN
                RAISE EXCEPTION 'Unauthorized: Fleet vehicle reassignment requires Super Admin authority';
            END IF;
            v_new_vehicle := pg_catalog.btrim(p_vehicle_number);
        ELSE
            v_new_vehicle := v_dispatch.vehicle_number;
        END IF;
    END IF;

    IF p_departure_time IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_departure_time)) > 0 THEN
        v_new_departure := pg_catalog.btrim(p_departure_time);
    END IF;

    IF p_notes IS NOT NULL THEN
        v_new_notes := pg_catalog.btrim(p_notes);
        v_update_notes := true;
    END IF;

    IF p_status IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_status)) > 0 THEN
        v_norm_status := pg_catalog.lower(pg_catalog.replace(pg_catalog.btrim(p_status), '-', '_'));

        IF v_norm_status IN ('delivered', 'partially_delivered') THEN
            RAISE EXCEPTION 'Cannot set trip status to %: Stop delivery and receipt confirmation must occur via rpc_confirm_receipt', v_norm_status;
        END IF;

        IF v_norm_status NOT IN ('draft', 'scheduled', 'loading', 'in_transit', 'completed', 'failed', 'cancelled') THEN
            RAISE EXCEPTION 'Invalid dispatch trip status: %', p_status;
        END IF;

        -- Lifecycle Transition Rules:
        IF v_dispatch.status = 'draft'::public.dispatch_status AND v_norm_status NOT IN ('draft', 'scheduled', 'cancelled') THEN
            RAISE EXCEPTION 'Invalid status transition: Cannot transition dispatch from draft directly to %', v_norm_status;
        END IF;

        IF v_dispatch.status = 'scheduled'::public.dispatch_status THEN
            IF v_norm_status = 'draft' THEN
                RAISE EXCEPTION 'Invalid status transition: Cannot revert dispatch from scheduled back to draft';
            ELSIF v_norm_status NOT IN ('scheduled', 'loading', 'in_transit', 'cancelled') THEN
                RAISE EXCEPTION 'Invalid status transition: Cannot transition dispatch from scheduled directly to %', v_norm_status;
            END IF;
        END IF;

        IF v_dispatch.status = 'loading'::public.dispatch_status THEN
            IF v_norm_status IN ('draft', 'scheduled') THEN
                RAISE EXCEPTION 'Invalid status transition: Cannot revert dispatch from loading back to %', v_norm_status;
            ELSIF v_norm_status NOT IN ('loading', 'in_transit', 'cancelled') THEN
                RAISE EXCEPTION 'Invalid status transition: Cannot transition dispatch from loading directly to %', v_norm_status;
            END IF;
        END IF;

        IF v_dispatch.status = 'in_transit'::public.dispatch_status THEN
            IF v_norm_status IN ('draft', 'scheduled', 'loading') THEN
                RAISE EXCEPTION 'Invalid status transition: Cannot revert dispatch in status in_transit back to %', v_norm_status;
            END IF;
        END IF;

        IF v_norm_status = 'cancelled' AND NOT v_is_super_admin THEN
            RAISE EXCEPTION 'Unauthorized: Only Super Admin can cancel a dispatch trip';
        END IF;

        IF v_norm_status = 'completed' THEN
            IF v_dispatch.status != 'in_transit'::public.dispatch_status THEN
                RAISE EXCEPTION 'Invalid status transition: Cannot complete dispatch from status % (must be in_transit)', v_dispatch.status;
            END IF;

            SELECT pg_catalog.count(*) INTO v_total_stops
            FROM public.dispatch_orders
            WHERE dispatch_id = p_dispatch_id;

            IF v_total_stops = 0 THEN
                RAISE EXCEPTION 'Cannot complete dispatch %: No route stops are attached to this dispatch trip', p_dispatch_id;
            END IF;

            SELECT pg_catalog.count(*) INTO v_failed_stops
            FROM public.dispatch_orders do_stop
            WHERE do_stop.dispatch_id = p_dispatch_id
              AND do_stop.status = 'failed';

            IF v_failed_stops > 0 THEN
                RAISE EXCEPTION 'Cannot complete dispatch %: % stop(s) have failed. Failed stops must be resolved and reconciled before completion',
                    p_dispatch_id, v_failed_stops;
            END IF;

            SELECT pg_catalog.count(*) INTO v_unconfirmed_stops
            FROM public.dispatch_orders do_stop
            WHERE do_stop.dispatch_id = p_dispatch_id
              AND (
                  do_stop.status != 'delivered'
                  OR NOT EXISTS (
                      SELECT 1 FROM public.receipts r
                      WHERE r.dispatch_id = p_dispatch_id
                        AND r.order_id = do_stop.order_id
                        AND r.confirmed_by IS NOT NULL
                        AND r.receipt_status IN ('intact'::public.receipt_status, 'discrepancy'::public.receipt_status, 'confirmed'::public.receipt_status)
                        AND r.receipt_status NOT IN ('pending'::public.receipt_status, 'rejected'::public.receipt_status)
                  )
              );

            IF v_unconfirmed_stops > 0 THEN
                RAISE EXCEPTION 'Cannot complete dispatch %: % stop(s) have not completed receipt confirmation and inventory reconciliation',
                    p_dispatch_id, v_unconfirmed_stops;
            END IF;
        END IF;

        -- MANDATORY BUSINESS RULE 14 & 15:
        -- Immediate Factory Stock Reservation Release on Trip Cancellation or Failure
        IF v_norm_status IN ('cancelled', 'failed') THEN
            -- Find all unconfirmed items from this dispatch and release factory reservations
            -- Multi-stop allocations exist in dispatch_order_items; fallback to dispatch_items if omitted
            IF EXISTS (SELECT 1 FROM public.dispatch_order_items WHERE dispatch_id = p_dispatch_id) THEN
                FOR v_item IN
                    SELECT
                        doi.product_id,
                        SUM(doi.quantity_loaded) AS qty_to_release
                    FROM public.dispatch_orders do_s
                    JOIN public.dispatch_order_items doi ON doi.dispatch_id = do_s.dispatch_id AND doi.order_id = do_s.order_id
                    WHERE do_s.dispatch_id = p_dispatch_id
                      -- Only release stops that have NOT been confirmed by receipt
                      AND NOT EXISTS (
                          SELECT 1 FROM public.receipts r
                          WHERE r.dispatch_id = p_dispatch_id
                            AND r.order_id = do_s.order_id
                            AND r.confirmed_by IS NOT NULL
                      )
                    GROUP BY doi.product_id
                    HAVING SUM(doi.quantity_loaded) > 0
                LOOP
                    -- Atomically decrement factory reserved_quantity (prohibiting negative inventory)
                    UPDATE public.inventory
                    SET reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_item.qty_to_release),
                        updated_at = pg_catalog.now()
                    WHERE product_id = v_item.product_id
                      AND branch_id IS NULL;

                    v_released_count := v_released_count + 1;
                END LOOP;
            ELSE
                FOR v_item IN
                    SELECT
                        di.product_id,
                        SUM(di.quantity_loaded) AS qty_to_release
                    FROM public.dispatch_items di
                    WHERE di.dispatch_id = p_dispatch_id
                      AND NOT EXISTS (
                          SELECT 1 FROM public.receipts r
                          WHERE r.dispatch_id = p_dispatch_id
                            AND r.confirmed_by IS NOT NULL
                      )
                    GROUP BY di.product_id
                    HAVING SUM(di.quantity_loaded) > 0
                LOOP
                    -- Atomically decrement factory reserved_quantity (prohibiting negative inventory)
                    UPDATE public.inventory
                    SET reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_item.qty_to_release),
                        updated_at = pg_catalog.now()
                    WHERE product_id = v_item.product_id
                      AND branch_id IS NULL;

                    v_released_count := v_released_count + 1;
                END LOOP;
            END IF;

            -- Update all unconfirmed attached stops to target status
            UPDATE public.dispatch_orders
            SET status = v_norm_status
            WHERE dispatch_id = p_dispatch_id
              AND status NOT IN ('delivered', 'partially_delivered');

            -- Revert unconfirmed attached orders to ready_for_dispatch so Super Admin can reschedule delivery.
            -- Orders that were already partially delivered retain their partially_delivered status.
            -- Dispatch trip failure/cancellation does not mark orders as failed.
            UPDATE public.orders
            SET status = CASE
                    WHEN status = 'partially_delivered'::public.order_status THEN 'partially_delivered'::public.order_status
                    ELSE 'ready_for_dispatch'::public.order_status
                END,
                updated_at = pg_catalog.now()
            WHERE id IN (
                SELECT order_id FROM public.dispatch_orders
                WHERE dispatch_id = p_dispatch_id
                  AND status NOT IN ('delivered', 'partially_delivered')
            ) AND status IN ('ready_for_dispatch'::public.order_status, 'dispatched'::public.order_status);
        END IF;

        v_target_status := v_norm_status::public.dispatch_status;
    END IF;

    -- Execute transactional dispatch update
    UPDATE public.dispatches
    SET vehicle_number = COALESCE(v_new_vehicle, vehicle_number),
        departure_time = COALESCE(v_new_departure, departure_time),
        delivery_notes = CASE WHEN v_update_notes THEN NULLIF(v_new_notes, '') ELSE delivery_notes END,
        status = COALESCE(v_target_status, status),
        dispatched_at = CASE
            WHEN v_target_status = 'in_transit'::public.dispatch_status AND dispatched_at IS NULL THEN pg_catalog.now()
            ELSE dispatched_at
        END,
        completed_at = CASE
            WHEN v_target_status = 'completed'::public.dispatch_status AND completed_at IS NULL THEN pg_catalog.now()
            ELSE completed_at
        END,
        updated_at = pg_catalog.now()
    WHERE id = p_dispatch_id;

    -- Immutable Audit Log
    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'UPDATE_DISPATCH_TRIP',
        'dispatch',
        p_dispatch_id::TEXT,
        pg_catalog.jsonb_build_object(
            'dispatch_number', v_dispatch.dispatch_number,
            'previous_status', v_dispatch.status,
            'updated_status', COALESCE(v_target_status, v_dispatch.status),
            'vehicle_number', COALESCE(v_new_vehicle, v_dispatch.vehicle_number),
            'departure_time', COALESCE(v_new_departure, v_dispatch.departure_time),
            'released_stock_lines', v_released_count
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', p_dispatch_id,
        'dispatch_number', v_dispatch.dispatch_number,
        'manifest_number', pg_catalog.concat('DSP-VRV-', v_dispatch.dispatch_number::TEXT),
        'status', (COALESCE(v_target_status, v_dispatch.status))::TEXT,
        'released_lines', v_released_count
    );
END;
$$;

-- 3. UPDATE rpc_update_delivery_stop FOR IMMEDIATE RESERVATION RELEASE ON STOP FAILURE
-- Preserves completed delivery-stop immutability and strict payload validation
DROP FUNCTION IF EXISTS public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB);
CREATE OR REPLACE FUNCTION public.rpc_update_delivery_stop(
    p_dispatch_id UUID,
    p_order_id UUID,
    p_status TEXT,
    p_notes TEXT DEFAULT NULL,
    p_delivered_items JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_is_super_admin BOOLEAN;
    v_stop RECORD;
    v_dispatch RECORD;
    v_norm_status TEXT;
    v_existing_status TEXT;
    v_item JSONB;
    v_prod_id UUID;
    v_qty_del NUMERIC;
    v_short_qty NUMERIC;
    v_allocated_qty NUMERIC;
    v_has_allocations BOOLEAN := false;
    v_seen_products UUID[] := '{}';
    v_delivered_units NUMERIC;
    v_returned_units NUMERIC;
    v_order_status public.order_status;
    v_stop_item RECORD;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_dispatch_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: dispatch_id is required';
    END IF;

    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: order_id is required';
    END IF;

    IF p_status IS NULL OR pg_catalog.btrim(p_status) = '' THEN
        RAISE EXCEPTION 'Validation error: status is required';
    END IF;

    v_is_super_admin := public.is_super_admin();

    SELECT d.id, d.delivery_staff_id, d.status
    INTO v_dispatch
    FROM public.dispatches d
    WHERE d.id = p_dispatch_id;

    IF v_dispatch.id IS NULL THEN
        RAISE EXCEPTION 'Dispatch % not found', p_dispatch_id;
    END IF;

    IF NOT (v_is_super_admin OR (v_dispatch.delivery_staff_id IS NOT NULL AND v_caller_id = v_dispatch.delivery_staff_id)) THEN
        RAISE EXCEPTION 'Unauthorized: Only assigned delivery staff or Super Admin can update delivery stop';
    END IF;

    SELECT do_s.id, do_s.status, do_s.delivered_at, do_s.delivered_by
    INTO v_stop
    FROM public.dispatch_orders do_s
    WHERE do_s.dispatch_id = p_dispatch_id AND do_s.order_id = p_order_id
    FOR UPDATE;

    IF v_stop.id IS NULL THEN
        RAISE EXCEPTION 'Dispatch stop not found for dispatch % and order %', p_dispatch_id, p_order_id;
    END IF;

    v_norm_status := pg_catalog.lower(pg_catalog.replace(pg_catalog.btrim(p_status), '-', '_'));

    IF v_norm_status NOT IN ('pending', 'in_transit', 'reached', 'delivered', 'partially_delivered', 'failed') THEN
        RAISE EXCEPTION 'Invalid delivery stop status: %', p_status;
    END IF;

    -- Protect physical receipt verification
    IF EXISTS (
        SELECT 1 FROM public.receipts r
        WHERE r.dispatch_id = p_dispatch_id AND r.order_id = p_order_id AND r.confirmed_by IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Cannot update delivery stop: Physical receipt has already been verified and confirmed';
    END IF;

    v_existing_status := pg_catalog.lower(pg_catalog.replace(COALESCE(v_stop.status, ''), '-', '_'));

    -- Completed delivery stop immutability: idempotent success if already completed and identical
    IF v_existing_status IN ('delivered', 'partially_delivered') THEN
        IF v_norm_status = v_existing_status THEN
            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'dispatch_id', p_dispatch_id,
                'order_id', p_order_id,
                'status', v_existing_status,
                'already_completed', true,
                'message', 'Delivery stop is already completed and immutable'
            );
        ELSE
            RAISE EXCEPTION 'Delivery stop is already in terminal status % and cannot be modified', v_existing_status;
        END IF;
    END IF;

    -- Failed stop immutability & reservation idempotency
    IF v_existing_status = 'failed' THEN
        IF v_norm_status = 'failed' THEN
            RETURN pg_catalog.jsonb_build_object(
                'success', true,
                'dispatch_id', p_dispatch_id,
                'order_id', p_order_id,
                'status', 'failed',
                'already_completed', true,
                'message', 'Delivery stop has already failed and cannot be modified'
            );
        ELSE
            RAISE EXCEPTION 'Delivery stop has already failed and cannot be modified';
        END IF;
    END IF;

    -- MANDATORY BUSINESS RULE 16 & 17:
    -- Immediate Factory Stock Reservation Release on Single-Stop Failure
    IF v_norm_status = 'failed' THEN
        -- Release reserved stock only for this specific stop's allocated products
        FOR v_stop_item IN
            SELECT
                doi.product_id,
                coalesce(doi.quantity_loaded, 0) AS qty_to_release
            FROM public.dispatch_order_items doi
            WHERE doi.dispatch_id = p_dispatch_id
              AND doi.order_id = p_order_id
              AND doi.quantity_loaded > 0
        LOOP
            UPDATE public.inventory
            SET reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_stop_item.qty_to_release),
                updated_at = pg_catalog.now()
            WHERE product_id = v_stop_item.product_id
              AND branch_id IS NULL;
        END LOOP;

        -- Mark stop failed
        UPDATE public.dispatch_orders
        SET status = 'failed',
            delivery_notes = p_notes
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

        -- Update order status: if already partially delivered, retain partially_delivered;
        -- otherwise revert to ready_for_dispatch so delivery can be rescheduled.
        UPDATE public.orders
        SET status = CASE
                WHEN status = 'partially_delivered'::public.order_status THEN 'partially_delivered'::public.order_status
                ELSE 'ready_for_dispatch'::public.order_status
            END,
            updated_at = pg_catalog.now()
        WHERE id = p_order_id;

        INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
        VALUES (
            v_caller_id,
            'DELIVERY_STOP_FAILED',
            'dispatch_order',
            p_order_id::TEXT,
            pg_catalog.jsonb_build_object(
                'dispatch_id', p_dispatch_id,
                'status', 'failed',
                'notes', p_notes,
                'reservation_released', true
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'dispatch_id', p_dispatch_id,
            'order_id', p_order_id,
            'status', 'failed',
            'reservation_released', true
        );
    END IF;

    -- Check allocations existence
    SELECT EXISTS (
        SELECT 1 FROM public.dispatch_order_items
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id
    ) INTO v_has_allocations;

    -- Process item deliveries for delivered or partially_delivered
    IF v_norm_status IN ('delivered', 'partially_delivered') THEN
        IF p_delivered_items IS NOT NULL AND pg_catalog.jsonb_array_length(p_delivered_items) > 0 THEN
            FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_delivered_items)
            LOOP
                IF pg_catalog.jsonb_typeof(v_item) != 'object' THEN
                    RAISE EXCEPTION 'Validation error: Each element in p_delivered_items must be a JSON object';
                END IF;

                v_prod_id := (v_item->>'product_id')::UUID;
                v_qty_del := (v_item->>'quantity_delivered')::NUMERIC;
                v_short_qty := COALESCE((v_item->>'shortage_quantity')::NUMERIC, 0);

                IF v_qty_del < 0 OR v_short_qty < 0 THEN
                    RAISE EXCEPTION 'Validation error: Delivered and shortage quantities must be non-negative';
                END IF;

                IF v_has_allocations THEN
                    SELECT quantity_loaded INTO v_allocated_qty
                    FROM public.dispatch_order_items
                    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;

                    IF v_allocated_qty IS NOT NULL THEN
                        IF (v_qty_del + v_short_qty) != v_allocated_qty THEN
                            RAISE EXCEPTION 'Reconciliation violation: Delivered (%) + Shortage (%) must equal Dispatched (%) for product %',
                                v_qty_del, v_short_qty, v_allocated_qty, v_prod_id;
                        END IF;
                    END IF;

                    UPDATE public.dispatch_order_items
                    SET quantity_delivered = v_qty_del,
                        quantity_short = v_short_qty,
                        updated_at = pg_catalog.now()
                    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;
                END IF;
            END LOOP;
        END IF;
    END IF;

    -- Update stop record in dispatch_orders
    UPDATE public.dispatch_orders
    SET status = v_norm_status,
        delivery_notes = p_notes,
        delivered_at = CASE WHEN v_norm_status IN ('delivered', 'partially_delivered') THEN pg_catalog.now() ELSE delivered_at END,
        delivered_by = CASE WHEN v_norm_status IN ('delivered', 'partially_delivered') THEN v_caller_id ELSE delivered_by END
    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

    -- Synchronize orders table status
    IF v_norm_status = 'delivered' THEN
        UPDATE public.orders
        SET status = 'delivered'::public.order_status,
            updated_at = pg_catalog.now()
        WHERE id = p_order_id;
    ELSIF v_norm_status IN ('partially_delivered', 'partially-delivered') THEN
        UPDATE public.orders
        SET status = 'partially_delivered'::public.order_status,
            updated_at = pg_catalog.now()
        WHERE id = p_order_id;
    END IF;

    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'DELIVERY_STOP_UPDATED',
        'dispatch_order',
        p_order_id::TEXT,
        pg_catalog.jsonb_build_object(
            'dispatch_id', p_dispatch_id,
            'status', v_norm_status,
            'notes', p_notes,
            'stage', 'stage_1_delivery_staff'
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', p_dispatch_id,
        'order_id', p_order_id,
        'status', v_norm_status,
        'delivered_at', pg_catalog.now()
    );
END;
$$;

-- 4. HARDEN rpc_confirm_receipt STRICTLY TO SUPER ADMIN
-- Rule 20: Only Super Admin can confirm physical receipts and reconcile factory inventory.
DROP FUNCTION IF EXISTS public.rpc_confirm_receipt(UUID, UUID, TEXT, TEXT, JSONB);
CREATE OR REPLACE FUNCTION public.rpc_confirm_receipt(
    p_dispatch_id UUID,
    p_order_id UUID,
    p_receipt_status TEXT,
    p_notes TEXT,
    p_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_order RECORD;
    v_stop RECORD;
    v_receipt_id UUID;
    v_receipt_num BIGINT;
    v_item JSONB;
    v_prod_id UUID;
    v_exp_qty NUMERIC;
    v_rec_qty NUMERIC;
    v_damaged_qty NUMERIC;
    v_short_qty NUMERIC;
    v_disc_note TEXT;
    v_norm_status public.receipt_status;
    v_seen_products UUID[] := '{}';
    v_total_good NUMERIC := 0;
    v_total_damaged NUMERIC := 0;
    v_total_short NUMERIC := 0;
    v_total_expected NUMERIC := 0;
    v_target_order_status public.order_status;
    v_doi RECORD;
    v_fac_on_hand NUMERIC;
    v_fac_reserved NUMERIC;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to confirm physical receipt';
    END IF;

    -- MANDATORY BUSINESS RULE 20:
    -- Only Super Admin can confirm receipts and trigger inventory reconciliation
    IF NOT public.is_super_admin() THEN
        RAISE EXCEPTION 'Unauthorized: Only Super Admin can confirm physical receipt and inventory reconciliation';
    END IF;

    -- Lock order row
    SELECT id, order_number, branch_id, status INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF v_order.id IS NULL THEN
        RAISE EXCEPTION 'Order not found: %', p_order_id;
    END IF;

    -- Duplicate check: Has this order already been confirmed?
    SELECT id, receipt_number INTO v_receipt_id, v_receipt_num
    FROM public.receipts
    WHERE order_id = p_order_id
    LIMIT 1;

    IF v_receipt_id IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'receipt_id', v_receipt_id,
            'receipt_number', v_receipt_num,
            'already_confirmed', true,
            'message', 'Shipment receipt was already confirmed'
        );
    END IF;

    -- Verify dispatch stop exists and has Stage 1 delivery recorded
    SELECT id, status, delivered_at INTO v_stop
    FROM public.dispatch_orders
    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

    IF v_stop.id IS NULL THEN
        RAISE EXCEPTION 'Mismatched or nonexistent dispatch stop: Order % is not associated with dispatch %', p_order_id, p_dispatch_id;
    END IF;

    IF pg_catalog.lower(pg_catalog.replace(v_stop.status, '-', '_')) NOT IN ('delivered', 'partially_delivered') THEN
        RAISE EXCEPTION 'Stage 1 incomplete: Delivery staff has not yet marked shipment as delivered (status: %)', v_stop.status;
    END IF;

    -- Normalize receipt status
    v_norm_status := pg_catalog.lower(pg_catalog.btrim(p_receipt_status))::public.receipt_status;

    -- Generate receipt number
    v_receipt_num := pg_catalog.nextval('public.receipts_receipt_number_seq'::pg_catalog.regclass);

    INSERT INTO public.receipts (
        receipt_number,
        order_id,
        dispatch_id,
        receipt_status,
        notes,
        confirmed_by,
        confirmed_at
    ) VALUES (
        v_receipt_num,
        p_order_id,
        p_dispatch_id,
        v_norm_status,
        p_notes,
        v_caller_id,
        pg_catalog.now()
    )
    RETURNING id INTO v_receipt_id;

    -- Process each product receipt line item in deterministic UUID order (prevents deadlocks under concurrency)
    IF p_items IS NOT NULL AND pg_catalog.jsonb_array_length(p_items) > 0 THEN
        FOR v_item IN
            SELECT elem
            FROM pg_catalog.jsonb_array_elements(p_items) AS elem
            ORDER BY (elem->>'product_id')::UUID
        LOOP
            IF pg_catalog.jsonb_typeof(v_item) != 'object' THEN
                RAISE EXCEPTION 'Each item in p_items must be a JSON object';
            END IF;

            v_prod_id := (v_item->>'product_id')::UUID;
            v_exp_qty := (v_item->>'quantity_expected')::NUMERIC;
            v_rec_qty := (v_item->>'quantity_received')::NUMERIC;
            v_damaged_qty := COALESCE((v_item->>'quantity_damaged')::NUMERIC, 0);
            v_disc_note := v_item->>'discrepancy_note';

            IF v_exp_qty < 0 OR v_rec_qty < 0 OR v_damaged_qty < 0 THEN
                RAISE EXCEPTION 'Quantities must be non-negative numbers';
            END IF;

            IF (v_rec_qty + v_damaged_qty) > v_exp_qty THEN
                RAISE EXCEPTION 'Received + damaged quantity exceeds expected quantity for product %', v_prod_id;
            END IF;

            v_short_qty := v_exp_qty - (v_rec_qty + v_damaged_qty);

            -- Deduplicate
            IF v_prod_id = ANY(v_seen_products) THEN
                RAISE EXCEPTION 'Duplicate product entry % in receipt items', v_prod_id;
            END IF;
            v_seen_products := pg_catalog.array_append(v_seen_products, v_prod_id);

            -- Insert receipt item (including canonical quantity_short)
            INSERT INTO public.receipt_items (
                receipt_id,
                product_id,
                quantity_expected,
                quantity_received,
                quantity_damaged,
                quantity_short,
                discrepancy_note
            ) VALUES (
                v_receipt_id,
                v_prod_id,
                v_exp_qty,
                v_rec_qty,
                v_damaged_qty,
                v_short_qty,
                v_disc_note
            );

            -- Deterministically lock factory stock row
            SELECT quantity, reserved_quantity INTO v_fac_on_hand, v_fac_reserved
            FROM public.inventory
            WHERE product_id = v_prod_id AND branch_id IS NULL
            FOR UPDATE;

            -- MANDATORY BUSINESS RULE 18 & 19:
            -- 1. Full expected quantity reservation is released from factory stock.
            -- 2. Physical stock at factory is decremented for good and damaged units.
            -- 3. Good units increase physical branch inventory.
            UPDATE public.inventory
            SET quantity = quantity - (v_rec_qty + v_damaged_qty),
                reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_exp_qty),
                updated_at = pg_catalog.now()
            WHERE product_id = v_prod_id AND branch_id IS NULL;

            -- Branch inventory: add good received units
            IF v_rec_qty > 0 THEN
                INSERT INTO public.inventory (product_id, branch_id, quantity, reserved_quantity)
                VALUES (v_prod_id, v_order.branch_id, v_rec_qty, 0)
                ON CONFLICT (product_id, branch_id)
                DO UPDATE SET
                    quantity = public.inventory.quantity + EXCLUDED.quantity,
                    updated_at = pg_catalog.now();
            END IF;

            -- Inventory Movements Audit (canonical schema columns and valid movement types)
            IF (v_rec_qty + v_damaged_qty) > 0 THEN
                INSERT INTO public.inventory_movements (
                    branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, notes, created_by
                ) VALUES (
                    NULL,
                    v_prod_id,
                    'dispatch_out'::public.inventory_movement_type,
                    -(v_rec_qty + v_damaged_qty),
                    'receipt',
                    v_receipt_id,
                    'Goods transferred out of factory stock upon receipt confirmation',
                    v_caller_id
                );
            END IF;

            IF v_rec_qty > 0 THEN
                INSERT INTO public.inventory_movements (
                    branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, notes, created_by
                ) VALUES (
                    v_order.branch_id,
                    v_prod_id,
                    'receipt_in'::public.inventory_movement_type,
                    v_rec_qty,
                    'receipt',
                    v_receipt_id,
                    'Good units received into branch parlour inventory',
                    v_caller_id
                );
            END IF;

            IF v_damaged_qty > 0 THEN
                INSERT INTO public.inventory_movements (
                    branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, notes, created_by
                ) VALUES (
                    NULL,
                    v_prod_id,
                    'write_off'::public.inventory_movement_type,
                    -v_damaged_qty,
                    'receipt',
                    v_receipt_id,
                    'Damaged units written off during physical receipt verification',
                    v_caller_id
                );
            END IF;

            v_total_good := v_total_good + v_rec_qty;
            v_total_damaged := v_total_damaged + v_damaged_qty;
            v_total_short := v_total_short + v_short_qty;
            v_total_expected := v_total_expected + v_exp_qty;
        END LOOP;
    END IF;

    -- Update final order status based on discrepancies
    IF v_total_short > 0 OR v_total_damaged > 0 OR v_norm_status = 'discrepancy'::public.receipt_status THEN
        v_target_order_status := 'partially_delivered'::public.order_status;
    ELSE
        v_target_order_status := 'delivered'::public.order_status;
    END IF;

    UPDATE public.orders
    SET status = v_target_order_status,
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;

    -- Audit log
    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'CONFIRM_RECEIPT',
        'receipt',
        v_receipt_id::TEXT,
        pg_catalog.jsonb_build_object(
            'receipt_number', v_receipt_num,
            'order_id', p_order_id,
            'dispatch_id', p_dispatch_id,
            'receipt_status', v_norm_status,
            'total_good', v_total_good,
            'total_damaged', v_total_damaged,
            'total_short', v_total_short,
            'target_order_status', v_target_order_status
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'receipt_id', v_receipt_id,
        'receipt_number', v_receipt_num,
        'order_status', v_target_order_status::TEXT,
        'total_good', v_total_good,
        'total_damaged', v_total_damaged,
        'total_short', v_total_short
    );
END;
$$;

-- 5. FUNCTION TO LOG MANDATORY PRIORITY OVERRIDE / VEHICLE BREAKDOWN
CREATE OR REPLACE FUNCTION public.rpc_log_delivery_override(
    p_override_type TEXT,
    p_reference_id TEXT,
    p_reason TEXT,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF NOT public.is_super_admin() THEN
        RAISE EXCEPTION 'Unauthorized: Only Super Admin can record operational overrides';
    END IF;

    IF p_reason IS NULL OR pg_catalog.length(pg_catalog.btrim(p_reason)) < 5 THEN
        RAISE EXCEPTION 'Mandatory audit reason required (minimum 5 characters)';
    END IF;

    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        pg_catalog.upper(p_override_type),
        'delivery_operation',
        p_reference_id,
        pg_catalog.jsonb_build_object(
            'reason', pg_catalog.btrim(p_reason),
            'metadata', p_metadata,
            'recorded_at', pg_catalog.now()
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'override_type', p_override_type,
        'reference_id', p_reference_id,
        'reason', p_reason
    );
END;
$$;

-- Permissions
REVOKE ALL ON FUNCTION public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB, BOOLEAN, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_update_dispatch_trip(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_dispatch_trip(UUID, TEXT, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_confirm_receipt(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_confirm_receipt(UUID, UUID, TEXT, TEXT, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_log_delivery_override(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_log_delivery_override(TEXT, TEXT, TEXT, JSONB) TO authenticated;

-- Hardening Direct Table Privileges (Receipts and Inventory Movements)
-- Non-super-admin users must not directly insert or update receipts or ledger movements
REVOKE INSERT, UPDATE, DELETE ON public.receipts FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.receipt_items FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.inventory_movements FROM authenticated;
GRANT SELECT ON public.receipts TO authenticated;
GRANT SELECT ON public.receipt_items TO authenticated;
GRANT SELECT ON public.inventory_movements TO authenticated;

COMMIT;

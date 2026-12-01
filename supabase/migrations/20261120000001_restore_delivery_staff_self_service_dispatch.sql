-- ==============================================================================
-- IceSpot Parlour Management System - Migration 20
-- Migration: 20261120000001_restore_delivery_staff_self_service_dispatch.sql
-- Description: Restores Delivery Staff self-service dispatch creation, execution,
--              and completion workflows. Ensures parent dispatch transitions to
--              terminal status when all stops finish, prevents duplicate vehicle
--              deployments across active trips, and preserves Super Admin oversight.
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- 1. HARDENED rpc_create_dispatch (Delivery Staff Self-Service & Super Admin Oversight)
-- ==============================================================================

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
    v_caller_role public.app_role;
    v_is_super_admin BOOLEAN := false;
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
    v_physical_available NUMERIC := 0;
    v_prod_name TEXT := NULL;
    v_blocking_order_number BIGINT := NULL;
    v_first_skipped_order_number BIGINT := NULL;
    v_has_skipped_orders BOOLEAN := FALSE;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to create a dispatch';
    END IF;

    -- Retrieve caller profile and role
    SELECT role INTO v_caller_role
    FROM public.profiles
    WHERE id = v_caller_id AND is_active = true;

    IF v_caller_role IS NULL THEN
        RAISE EXCEPTION 'Active user profile required to create a dispatch';
    END IF;

    v_is_super_admin := (v_caller_role = 'super_admin'::public.app_role);

    -- Role verification: Delivery Staff and Super Admin allowed
    IF NOT v_is_super_admin AND v_caller_role != 'delivery_staff'::public.app_role THEN
        RAISE EXCEPTION 'Unauthorized: Only Delivery Staff and Super Admin can schedule dispatch trips';
    END IF;

    -- Driver Isolation: Delivery Staff can only initiate dispatch trips for themselves
    IF NOT v_is_super_admin THEN
        IF p_delivery_staff_id IS NOT NULL AND p_delivery_staff_id != v_caller_id THEN
            RAISE EXCEPTION 'Unauthorized: Delivery staff can only create dispatch trips assigned to themselves';
        END IF;
        p_delivery_staff_id := v_caller_id;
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

    -- Validate delivery staff if provided (for Super Admin assigning someone else)
    IF p_delivery_staff_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.profiles
            WHERE id = p_delivery_staff_id AND is_active = true AND role IN ('delivery_staff', 'super_admin')
        ) THEN
            RAISE EXCEPTION 'Assigned delivery staff % does not exist or is not active', p_delivery_staff_id;
        END IF;
    END IF;

    -- Fleet Vehicle Availability Safeguard:
    -- Cannot select an unavailable vehicle actively deployed on another trip (status IN ('loading', 'in_transit'))
    IF p_vehicle_number IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_vehicle_number)) > 0 THEN
        IF EXISTS (
            SELECT 1 FROM public.dispatches
            WHERE (
                vehicle_number = pg_catalog.btrim(p_vehicle_number)
                OR (
                    pg_catalog.length(pg_catalog.split_part(pg_catalog.btrim(p_vehicle_number), ' ', 1)) > 3
                    AND (
                        vehicle_number ILIKE pg_catalog.split_part(pg_catalog.btrim(p_vehicle_number), ' ', 1) || '%'
                        OR pg_catalog.btrim(p_vehicle_number) ILIKE pg_catalog.split_part(vehicle_number, ' ', 1) || '%'
                    )
                )
            )
            AND status IN ('loading'::public.dispatch_status, 'in_transit'::public.dispatch_status)
        ) THEN
            RAISE EXCEPTION 'Vehicle % is currently deployed on an active delivery trip and has not returned to the factory',
                pg_catalog.btrim(p_vehicle_number);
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

        -- Fetch product name for clear error diagnostics
        SELECT name INTO v_prod_name
        FROM public.products
        WHERE id = v_prod_id;

        -- 1. Physical unreserved stock check FIRST
        v_physical_available := v_fac_on_hand - v_fac_reserved;
        IF v_physical_available < v_load_qty THEN
            RAISE EXCEPTION 'Insufficient factory inventory for %: available %, requested % (on-hand %, reserved %)',
                COALESCE(v_prod_name, v_prod_id::TEXT),
                v_physical_available,
                v_load_qty,
                v_fac_on_hand,
                v_fac_reserved;
        END IF;

        -- 2. Calculate pending commitments and blocking order number for this exact product
        v_pending_commitments := 0;
        v_blocking_order_number := NULL;
        IF v_has_skipped_orders THEN
            SELECT
                COALESCE(SUM(oi.approved_quantity), 0),
                (ARRAY_AGG(o.order_number ORDER BY COALESCE(o.week_start, o.created_at::date) ASC, o.created_at ASC))[1]
            INTO v_pending_commitments, v_blocking_order_number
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
        END IF;

        -- Available-to-Promise (ATP) = Physical unreserved stock - pending higher-priority commitments for this product
        v_atp := v_physical_available - v_pending_commitments;

        -- Check ATP constraint: only when earlier commitments for this same product reduce otherwise sufficient stock
        IF v_load_qty > v_atp THEN
            IF NOT (p_priority_override IS TRUE) THEN
                RAISE EXCEPTION 'Priority Violation: % (% requested) exceeds Available-to-Promise (% available after % committed to earlier order #%). Priority override with mandatory reason (at least 5 characters) required.',
                    COALESCE(v_prod_name, v_prod_id::TEXT),
                    v_load_qty,
                    v_atp,
                    v_pending_commitments,
                    COALESCE(v_blocking_order_number, v_first_skipped_order_number);
            END IF;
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

-- ==============================================================================
-- 2. HARDENED rpc_update_delivery_stop (Stop Resolution & Parent Dispatch Completion)
-- ==============================================================================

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
    v_stop_summary RECORD;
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

    -- Protect physical receipt verification: Cannot mutate stop after receipt is confirmed
    IF EXISTS (
        SELECT 1 FROM public.receipts r
        WHERE r.dispatch_id = p_dispatch_id AND r.order_id = p_order_id AND r.confirmed_by IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Cannot update delivery stop: Physical receipt has already been verified and confirmed';
    END IF;

    v_existing_status := pg_catalog.lower(pg_catalog.replace(COALESCE(v_stop.status, ''), '-', '_'));

    -- Completed delivery stop immutability: idempotent success if already completed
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

    -- Stop Failure Handling:
    -- 1. Releases factory stock reservation ONLY for this stop's items.
    -- 2. Permanently closes failed quantities on dispatch_order_items.
    -- 3. Transitions unfulfilled orders to 'cancelled'::public.order_status (or retains 'partially_delivered').
    -- 4. Never reverts to 'ready_for_dispatch'.
    IF v_norm_status = 'failed' THEN
        SELECT EXISTS (
            SELECT 1 FROM public.dispatch_order_items
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND quantity_loaded > 0
        ) INTO v_has_allocations;

        IF v_has_allocations THEN
            -- Release reserved stock specifically for this stop's allocated products
            FOR v_stop_item IN
                SELECT
                    doi.product_id,
                    COALESCE(doi.quantity_loaded, 0) AS qty_to_release
                FROM public.dispatch_order_items doi
                WHERE doi.dispatch_id = p_dispatch_id
                  AND doi.order_id = p_order_id
                  AND doi.quantity_loaded > 0
            LOOP
                UPDATE public.inventory
                SET reserved_quantity = GREATEST(0::NUMERIC, reserved_quantity - v_stop_item.qty_to_release),
                    updated_at = pg_catalog.now()
                WHERE product_id = v_stop_item.product_id
                  AND branch_id IS NULL;
            END LOOP;

            -- Permanently close failed line items in dispatch_order_items
            UPDATE public.dispatch_order_items
            SET quantity_delivered = 0,
                quantity_short = quantity_loaded,
                updated_at = pg_catalog.now()
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;
        ELSE
            -- Fallback to order_items approved_quantity if dispatch_order_items not present
            FOR v_stop_item IN
                SELECT
                    oi.product_id,
                    COALESCE(oi.approved_quantity, 0) AS qty_to_release
                FROM public.order_items oi
                WHERE oi.order_id = p_order_id
                  AND oi.approved_quantity > 0
            LOOP
                UPDATE public.inventory
                SET reserved_quantity = GREATEST(0::NUMERIC, reserved_quantity - v_stop_item.qty_to_release),
                    updated_at = pg_catalog.now()
                WHERE product_id = v_stop_item.product_id
                  AND branch_id IS NULL;
            END LOOP;
        END IF;

        -- Mark stop as failed
        UPDATE public.dispatch_orders
        SET status = 'failed',
            delivery_notes = p_notes
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

        -- Update order status: If already partially delivered, retain partially_delivered;
        -- otherwise permanently cancel unfulfilled order (NO reversion to ready_for_dispatch).
        UPDATE public.orders
        SET status = CASE
                WHEN status = 'partially_delivered'::public.order_status THEN 'partially_delivered'::public.order_status
                ELSE 'cancelled'::public.order_status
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

        -- Evaluate all stops on this dispatch trip to determine parent dispatch terminal status
        SELECT
            pg_catalog.count(*) AS total_stops,
            pg_catalog.count(*) FILTER (WHERE status IN ('delivered', 'partially_delivered', 'failed')) AS completed_stops,
            pg_catalog.count(*) FILTER (WHERE status = 'failed') AS failed_stops
        INTO v_stop_summary
        FROM public.dispatch_orders
        WHERE dispatch_id = p_dispatch_id;

        IF v_stop_summary.total_stops > 0 AND v_stop_summary.completed_stops = v_stop_summary.total_stops THEN
            IF v_stop_summary.failed_stops = v_stop_summary.total_stops THEN
                UPDATE public.dispatches
                SET status = 'failed'::public.dispatch_status,
                    completed_at = pg_catalog.now(),
                    updated_at = pg_catalog.now()
                WHERE id = p_dispatch_id;
            ELSE
                UPDATE public.dispatches
                SET status = 'completed'::public.dispatch_status,
                    completed_at = pg_catalog.now(),
                    updated_at = pg_catalog.now()
                WHERE id = p_dispatch_id;
            END IF;
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'dispatch_id', p_dispatch_id,
            'order_id', p_order_id,
            'status', 'failed',
            'reservation_released', true
        );
    END IF;

    -- Process delivered items payload for terminal delivery (delivered or partially_delivered)
    IF v_norm_status IN ('delivered', 'partially_delivered') THEN
        IF p_delivered_items IS NOT NULL AND pg_catalog.jsonb_array_length(p_delivered_items) > 0 THEN
            SELECT EXISTS (
                SELECT 1 FROM public.dispatch_order_items
                WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id
            ) INTO v_has_allocations;

            FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_delivered_items)
            LOOP
                IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
                    RAISE EXCEPTION 'Each delivered item must be a JSON object';
                END IF;

                IF (v_item->>'product_id') IS NULL OR NOT ((v_item->>'product_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
                    RAISE EXCEPTION 'Missing or invalid product UUID in delivered items: %', COALESCE(v_item->>'product_id', 'null');
                END IF;

                IF (v_item->>'quantity_delivered') IS NULL OR NOT ((v_item->>'quantity_delivered') ~ '^[0-9]+(\.[0-9]+)?$') THEN
                    RAISE EXCEPTION 'quantity_delivered must be a non-negative number for product %', v_item->>'product_id';
                END IF;

                IF (v_item->>'shortage_quantity') IS NOT NULL AND NOT ((v_item->>'shortage_quantity') ~ '^[0-9]+(\.[0-9]+)?$') THEN
                    RAISE EXCEPTION 'shortage_quantity must be a non-negative number for product %', v_item->>'product_id';
                END IF;

                v_prod_id := (v_item->>'product_id')::UUID;
                v_qty_del := (v_item->>'quantity_delivered')::NUMERIC;
                v_short_qty := COALESCE((v_item->>'shortage_quantity')::NUMERIC, 0);

                IF v_prod_id = ANY(v_seen_products) THEN
                    RAISE EXCEPTION 'Duplicate product entry % in delivered items', v_prod_id;
                END IF;
                v_seen_products := pg_catalog.array_append(v_seen_products, v_prod_id);

                IF v_has_allocations THEN
                    SELECT quantity_loaded INTO v_allocated_qty
                    FROM public.dispatch_order_items
                    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;

                    IF v_allocated_qty IS NOT NULL AND (v_qty_del + v_short_qty) != v_allocated_qty THEN
                        RAISE EXCEPTION 'Quantity mismatch for product %: delivered (%) + shortage (%) must equal loaded quantity (%)',
                            v_prod_id, v_qty_del, v_short_qty, v_allocated_qty;
                    END IF;

                    UPDATE public.dispatch_order_items
                    SET quantity_delivered = v_qty_del,
                        quantity_short = v_short_qty,
                        updated_at = pg_catalog.now()
                    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;
                END IF;
            END LOOP;
        END IF;

        UPDATE public.dispatch_orders
        SET status = v_norm_status,
            delivered_at = pg_catalog.now(),
            delivered_by = v_caller_id,
            delivery_notes = p_notes
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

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
                'stage', 1
            )
        );

        -- Evaluate all stops on this dispatch trip to determine parent dispatch terminal status
        SELECT
            pg_catalog.count(*) AS total_stops,
            pg_catalog.count(*) FILTER (WHERE status IN ('delivered', 'partially_delivered', 'failed')) AS completed_stops,
            pg_catalog.count(*) FILTER (WHERE status = 'failed') AS failed_stops
        INTO v_stop_summary
        FROM public.dispatch_orders
        WHERE dispatch_id = p_dispatch_id;

        IF v_stop_summary.total_stops > 0 AND v_stop_summary.completed_stops = v_stop_summary.total_stops THEN
            IF v_stop_summary.failed_stops = v_stop_summary.total_stops THEN
                UPDATE public.dispatches
                SET status = 'failed'::public.dispatch_status,
                    completed_at = pg_catalog.now(),
                    updated_at = pg_catalog.now()
                WHERE id = p_dispatch_id;
            ELSE
                UPDATE public.dispatches
                SET status = 'completed'::public.dispatch_status,
                    completed_at = pg_catalog.now(),
                    updated_at = pg_catalog.now()
                WHERE id = p_dispatch_id;
            END IF;
        ELSE
            -- In progress: ensure dispatch status is at least in_transit
            UPDATE public.dispatches
            SET status = CASE
                    WHEN status IN ('scheduled'::public.dispatch_status, 'loading'::public.dispatch_status) THEN 'in_transit'::public.dispatch_status
                    ELSE status
                END,
                dispatched_at = COALESCE(dispatched_at, pg_catalog.now()),
                updated_at = pg_catalog.now()
            WHERE id = p_dispatch_id
              AND status NOT IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status);
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'dispatch_id', p_dispatch_id,
            'order_id', p_order_id,
            'status', v_norm_status
        );
    END IF;

    -- Non-terminal status progression ('pending', 'in_transit', 'reached')
    UPDATE public.dispatch_orders
    SET status = v_norm_status,
        delivery_notes = p_notes
    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'DELIVERY_STOP_UPDATED',
        'dispatch_order',
        p_order_id::TEXT,
        pg_catalog.jsonb_build_object(
            'dispatch_id', p_dispatch_id,
            'status', v_norm_status,
            'notes', p_notes
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', p_dispatch_id,
        'order_id', p_order_id,
        'status', v_norm_status
    );
END;
$$;

-- ==============================================================================
-- 3. HARDENED rpc_update_dispatch_trip (Trip Progression & Vehicle Reassignment)
-- ==============================================================================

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
    v_norm_status TEXT;
    v_target_status public.dispatch_status;
    v_new_vehicle TEXT := NULL;
    v_new_departure TEXT := NULL;
    v_new_notes TEXT := NULL;
    v_update_notes BOOLEAN := false;
    v_reassigned_vehicle BOOLEAN := false;
    v_total_stops INT;
    v_uncompleted_stops INT;
    v_failed_stops INT;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_dispatch_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: dispatch_id is required';
    END IF;

    v_is_super_admin := public.is_super_admin();

    -- Lock dispatch row FOR UPDATE
    SELECT
        id,
        dispatch_number,
        vehicle_number,
        delivery_staff_id,
        departure_time,
        delivery_notes,
        status,
        dispatched_at,
        completed_at
    INTO v_dispatch
    FROM public.dispatches
    WHERE id = p_dispatch_id
    FOR UPDATE;

    IF v_dispatch.id IS NULL THEN
        RAISE EXCEPTION 'Dispatch % not found', p_dispatch_id;
    END IF;

    IF NOT (v_is_super_admin OR (v_dispatch.delivery_staff_id IS NOT NULL AND v_caller_id = v_dispatch.delivery_staff_id)) THEN
        RAISE EXCEPTION 'Unauthorized: Only assigned delivery staff or Super Admin can update dispatch trip';
    END IF;

    -- Completed, cancelled, or failed dispatches cannot be modified
    IF v_dispatch.status = 'completed'::public.dispatch_status THEN
        RAISE EXCEPTION 'Dispatch is already completed and cannot be modified';
    END IF;

    IF v_dispatch.status = 'cancelled'::public.dispatch_status THEN
        RAISE EXCEPTION 'Dispatch is cancelled and cannot be modified';
    END IF;

    IF v_dispatch.status = 'failed'::public.dispatch_status THEN
        RAISE EXCEPTION 'Dispatch has failed and cannot be modified';
    END IF;

    -- Fleet Vehicle Reassignment Hardening:
    -- 1. Strictly requires Super Admin authority.
    -- 2. Mandatory breakdown reason (minimum 5 characters).
    -- 3. Vehicle return-to-factory rule: replacement vehicle must NOT be actively deployed on another trip.
    -- 4. Atomically logs VEHICLE_BREAKDOWN_REPLACEMENT in audit_logs inside PostgreSQL.
    IF p_vehicle_number IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_vehicle_number)) > 0 THEN
        IF v_dispatch.vehicle_number IS NULL OR pg_catalog.btrim(p_vehicle_number) != v_dispatch.vehicle_number THEN
            IF NOT v_is_super_admin THEN
                RAISE EXCEPTION 'Unauthorized: Fleet vehicle reassignment requires Super Admin authority';
            END IF;

            IF p_notes IS NULL OR pg_catalog.length(pg_catalog.btrim(p_notes)) < 5 THEN
                RAISE EXCEPTION 'Mandatory audit reason required for vehicle reassignment (minimum 5 characters)';
            END IF;

            -- Fleet Availability Check: Verify replacement vehicle is at factory (no active dispatches in loading or in_transit)
            IF EXISTS (
                SELECT 1 FROM public.dispatches
                WHERE vehicle_number = pg_catalog.btrim(p_vehicle_number)
                  AND status IN ('loading'::public.dispatch_status, 'in_transit'::public.dispatch_status)
                  AND id != p_dispatch_id
            ) THEN
                RAISE EXCEPTION 'Vehicle % is currently deployed in an active dispatch trip and has not returned to the factory',
                    pg_catalog.btrim(p_vehicle_number);
            END IF;

            v_new_vehicle := pg_catalog.btrim(p_vehicle_number);
            v_reassigned_vehicle := true;

            -- In-database Transactional Audit Log
            INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
            VALUES (
                v_caller_id,
                'VEHICLE_BREAKDOWN_REPLACEMENT',
                'dispatch',
                p_dispatch_id::TEXT,
                pg_catalog.jsonb_build_object(
                    'dispatch_number', v_dispatch.dispatch_number,
                    'old_vehicle', v_dispatch.vehicle_number,
                    'new_vehicle', v_new_vehicle,
                    'reason', pg_catalog.btrim(p_notes)
                )
            );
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

    -- Status validation and lifecycle transitions
    IF p_status IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_status)) > 0 THEN
        v_norm_status := pg_catalog.lower(pg_catalog.replace(pg_catalog.btrim(p_status), '-', '_'));

        IF v_norm_status IN ('delivered', 'partially_delivered') THEN
            RAISE EXCEPTION 'Cannot set trip status to %: Stop delivery and receipt confirmation must occur via rpc_confirm_receipt', v_norm_status;
        END IF;

        IF v_norm_status NOT IN ('draft', 'scheduled', 'loading', 'in_transit', 'completed', 'failed', 'cancelled') THEN
            RAISE EXCEPTION 'Invalid dispatch trip status: %', p_status;
        END IF;

        -- Lifecycle Progression Rules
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

        -- Completion Integrity: all attached stops must have reached terminal delivery status
        IF v_norm_status = 'completed' THEN
            SELECT pg_catalog.count(*) INTO v_total_stops
            FROM public.dispatch_orders
            WHERE dispatch_id = p_dispatch_id;

            IF v_total_stops = 0 THEN
                RAISE EXCEPTION 'Cannot complete dispatch %: No route stops are attached to this dispatch trip', p_dispatch_id;
            END IF;

            SELECT pg_catalog.count(*) INTO v_uncompleted_stops
            FROM public.dispatch_orders do_stop
            WHERE do_stop.dispatch_id = p_dispatch_id
              AND do_stop.status NOT IN ('delivered', 'partially_delivered', 'failed');

            IF v_uncompleted_stops > 0 THEN
                RAISE EXCEPTION 'Cannot complete dispatch %: % stop(s) are still in transit or pending delivery',
                    p_dispatch_id, v_uncompleted_stops;
            END IF;

            SELECT pg_catalog.count(*) INTO v_failed_stops
            FROM public.dispatch_orders do_stop
            WHERE do_stop.dispatch_id = p_dispatch_id AND do_stop.status = 'failed';

            IF v_failed_stops = v_total_stops THEN
                v_target_status := 'failed'::public.dispatch_status;
            ELSE
                v_target_status := 'completed'::public.dispatch_status;
            END IF;
        ELSE
            v_target_status := v_norm_status::public.dispatch_status;
        END IF;
    END IF;

    -- Execute trip updates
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
            'delivery_notes', CASE WHEN v_update_notes THEN NULLIF(v_new_notes, '') ELSE v_dispatch.delivery_notes END
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', p_dispatch_id,
        'dispatch_number', v_dispatch.dispatch_number,
        'manifest_number', pg_catalog.concat('DSP-VRV-', v_dispatch.dispatch_number::TEXT),
        'status', (COALESCE(v_target_status, v_dispatch.status))::TEXT,
        'vehicle_number', COALESCE(v_new_vehicle, v_dispatch.vehicle_number),
        'departure_time', COALESCE(v_new_departure, v_dispatch.departure_time),
        'delivery_notes', CASE WHEN v_update_notes THEN NULLIF(v_new_notes, '') ELSE v_dispatch.delivery_notes END,
        'updated_at', pg_catalog.now()
    );
END;
$$;

-- Revoke from public and anon, grant execute to authenticated
REVOKE ALL ON FUNCTION public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB, BOOLEAN, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_update_dispatch_trip(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_dispatch_trip(UUID, TEXT, TEXT, TEXT, TEXT) TO authenticated;

COMMIT;

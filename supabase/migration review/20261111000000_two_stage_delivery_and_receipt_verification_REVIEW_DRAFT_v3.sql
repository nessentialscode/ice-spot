-- ==============================================================================
-- Icespot â€” Forward Migration: Two-Stage Delivery Verification, Dispatch Allocations & Receipt Manifest Hardening
-- File: supabase/migrations/20261111000000_two_stage_delivery_and_receipt_verification.sql
-- Target: icespot-dev Supabase project
--
-- PURPOSE:
-- 1. Adds delivered_at and delivered_by columns to public.dispatch_orders to record
--    Stage One delivery staff completion timestamps and identities.
-- 2. Introduces public.dispatch_order_items to track per-order, per-product dispatch
--    allocations, separating vehicle cargo (dispatch_items) from destination order manifest.
-- 3. Updates public.rpc_create_dispatch to populate per-order dispatch allocations
--    and enforce factory stock reservation against exact loaded quantities.
-- 4. Updates public.rpc_update_delivery_stop to record Stage One timestamps and
--    synchronize per-order delivered items with aggregate dispatch items.
-- 5. Updates public.rpc_confirm_receipt to strictly enforce:
--    - Fail-closed manifest completeness (every dispatched product must be accounted for).
--    - Authoritative expected quantity binding (client cannot override expected).
--    - Destination branch isolation and delivery staff confirmation prohibition.
--    - Exact dispatch-stop delivered prerequisite.
--    - Good/damaged/missing inventory reconciliation and audit logging.
-- ==============================================================================
-- REVIEW DRAFT ONLY — NOT APPROVED FOR EXECUTION
-- This file is a manually corrected review copy of Migration 17. It has not been
-- applied to any database. Validate against the final application payload contract
-- and run PostgreSQL integration tests before considering deployment.
-- Receipt sequence probe: MAX(receipt_number)=5, sequence last_value=5, is_called=true;
-- therefore the next nextval() is expected to return 6 at the time of the probe.
-- ==============================================================================

BEGIN;

-- 1. Add Stage One delivery audit columns to dispatch_orders
ALTER TABLE public.dispatch_orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
ALTER TABLE public.dispatch_orders ADD COLUMN IF NOT EXISTS delivered_by UUID REFERENCES auth.users(id);

-- 2. Create dispatch_order_items for per-order, per-product dispatch allocations
CREATE TABLE IF NOT EXISTS public.dispatch_order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dispatch_id UUID NOT NULL REFERENCES public.dispatches(id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
    quantity_loaded NUMERIC(10,2) NOT NULL CHECK (quantity_loaded >= 0),
    quantity_delivered NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (quantity_delivered >= 0),
    quantity_short NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (quantity_short >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT uq_dispatch_order_product UNIQUE (dispatch_id, order_id, product_id),
    CONSTRAINT dispatch_order_items_delivered_not_over_loaded CHECK (quantity_delivered <= quantity_loaded)
);

CREATE INDEX IF NOT EXISTS idx_dispatch_order_items_stop ON public.dispatch_order_items(dispatch_id, order_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_order_items_product ON public.dispatch_order_items(product_id);

ALTER TABLE public.dispatch_order_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "dispatch_order_items_select" ON public.dispatch_order_items;
CREATE POLICY "dispatch_order_items_select" ON public.dispatch_order_items
    FOR SELECT TO authenticated
    USING (
        public.is_super_admin()
        OR EXISTS (
            SELECT 1 FROM public.dispatches d
            WHERE d.id = dispatch_order_items.dispatch_id AND d.delivery_staff_id = (SELECT auth.uid())
        )
        OR EXISTS (
            SELECT 1 FROM public.orders o
            WHERE o.id = dispatch_order_items.order_id AND o.branch_id = public.current_branch_id()
        )
    );

GRANT SELECT ON public.dispatch_order_items TO authenticated;

-- Drop previous signatures to prevent overload ambiguity
DROP FUNCTION IF EXISTS public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB);
DROP FUNCTION IF EXISTS public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB);

-- 3. Update rpc_create_dispatch to populate per-order dispatch allocations
CREATE OR REPLACE FUNCTION public.rpc_create_dispatch(
    p_order_ids UUID[],
    p_delivery_staff_id UUID,
    p_notes TEXT,
    p_items JSONB,
    p_vehicle_number TEXT DEFAULT NULL,
    p_departure_time TEXT DEFAULT NULL,
    p_loading_bay TEXT DEFAULT NULL,
    p_order_allocations JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_caller_role public.app_role;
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
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to create a dispatch';
    END IF;
    IF p_items IS NOT NULL AND pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
        RAISE EXCEPTION 'Dispatch items must be a JSON array';
    END IF;
    IF p_order_allocations IS NOT NULL AND pg_catalog.jsonb_typeof(p_order_allocations) <> 'array' THEN
        RAISE EXCEPTION 'Order allocations must be a JSON array';
    END IF;

    SELECT role INTO v_caller_role
    FROM public.profiles
    WHERE id = v_caller_id AND is_active = true;

    IF NOT (public.is_super_admin() OR v_caller_role = 'delivery_staff'::public.app_role) THEN
        RAISE EXCEPTION 'Unauthorized: Super Admin or Delivery Staff authority required to create dispatches';
    END IF;

    IF p_order_ids IS NULL OR pg_catalog.array_length(p_order_ids, 1) = 0 THEN
        RAISE EXCEPTION 'At least one order must be attached to the dispatch trip';
    END IF;

    -- Validate no duplicate order IDs in request
    IF (SELECT COUNT(DISTINCT id) FROM unnest(p_order_ids) AS id) != pg_catalog.array_length(p_order_ids, 1) THEN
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
    ELSIF v_caller_role = 'delivery_staff'::public.app_role THEN
        p_delivery_staff_id := v_caller_id;
    END IF;

    v_is_multi_stop := (pg_catalog.array_length(p_order_ids, 1) > 1);

    -- Validate all orders are in approved/ready status, have positive approved quantities, and lock them
    FOREACH v_order_id IN ARRAY p_order_ids
    LOOP
        SELECT id, order_number, status INTO v_order
        FROM public.orders
        WHERE id = v_order_id
        FOR UPDATE;

        IF v_order.id IS NULL THEN
            RAISE EXCEPTION 'Order % does not exist', v_order_id;
        END IF;

        IF v_order.status NOT IN ('approved', 'preparation', 'ready_for_dispatch') THEN
            RAISE EXCEPTION 'Order % (ORD-%) cannot be dispatched: current status is %',
                v_order_id, v_order.order_number, v_order.status;
        END IF;

        IF EXISTS (
            SELECT 1 FROM public.dispatch_orders do_link
            JOIN public.dispatches d ON d.id = do_link.dispatch_id
            WHERE do_link.order_id = v_order_id
              AND d.status NOT IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status)
        ) THEN
            RAISE EXCEPTION 'Order % (ORD-%) is already attached to an active dispatch trip', v_order_id, v_order.order_number;
        END IF;

        -- Validate that each order has at least one positively approved item
        IF NOT EXISTS (
            SELECT 1 FROM public.order_items
            WHERE order_id = v_order_id AND approved_quantity > 0
        ) THEN
            RAISE EXCEPTION 'Order % (ORD-%) has no approved products to dispatch', v_order_id, v_order.order_number;
        END IF;
    END LOOP;

    -- =========================================================================
    -- PER-ORDER ALLOCATION & AGGREGATE CARGO RECONCILIATION
    -- =========================================================================
    IF v_is_multi_stop THEN
        -- Multi-stop dispatch: REQUIRE explicit per-order product allocations
        IF p_order_allocations IS NULL OR pg_catalog.jsonb_array_length(p_order_allocations) = 0 THEN
            RAISE EXCEPTION 'Validation error: Multi-stop dispatches require explicit per-order product allocations (p_order_allocations)';
        END IF;
    END IF;

    IF p_order_allocations IS NOT NULL AND pg_catalog.jsonb_array_length(p_order_allocations) > 0 THEN
        -- Reject duplicate (order_id, product_id) allocations
        IF EXISTS (
            SELECT (elem->>'order_id'), (elem->>'product_id')
            FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
            GROUP BY (elem->>'order_id'), (elem->>'product_id')
            HAVING COUNT(*) > 1
        ) THEN
            RAISE EXCEPTION 'Validation error: Duplicate order/product allocation detected in dispatch allocations';
        END IF;

        -- Validate each individual allocation
        FOR v_alloc_elem IN
            SELECT (elem->>'order_id')::UUID AS order_id,
                   (elem->>'product_id')::UUID AS product_id,
                   (elem->>'quantity_loaded')::NUMERIC AS quantity_loaded
            FROM pg_catalog.jsonb_array_elements(p_order_allocations) elem
        LOOP
            v_alloc_order_id := v_alloc_elem.order_id;
            v_alloc_prod_id := v_alloc_elem.product_id;
            v_alloc_qty := v_alloc_elem.quantity_loaded;

            IF v_alloc_order_id IS NULL THEN
                RAISE EXCEPTION 'Validation error: order_id cannot be null in allocation';
            END IF;

            IF v_alloc_prod_id IS NULL THEN
                RAISE EXCEPTION 'Validation error: product_id cannot be null in allocation';
            END IF;

            -- Invariant: Every allocation references an order included in the dispatch
            IF NOT (v_alloc_order_id = ANY(p_order_ids)) THEN
                RAISE EXCEPTION 'Validation error: Allocation references order % which is not included in this dispatch', v_alloc_order_id;
            END IF;

            -- Invariant: Allocation quantities are finite, numeric and non-negative
            IF v_alloc_qty IS NULL OR v_alloc_qty < 0 THEN
                RAISE EXCEPTION 'Validation error: Allocation quantity must be non-negative for product % on order %', v_alloc_prod_id, v_alloc_order_id;
            END IF;

            -- Invariant: Every product belongs to its referenced order and has approved_quantity > 0
            SELECT oi.approved_quantity INTO v_ord_approved
            FROM public.order_items oi
            WHERE oi.order_id = v_alloc_order_id AND oi.product_id = v_alloc_prod_id AND oi.approved_quantity > 0;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Validation error: Product % does not belong to order % or is not approved', v_alloc_prod_id, v_alloc_order_id;
            END IF;

            -- Invariant: No allocation exceeds the order approved quantity
            IF v_alloc_qty > v_ord_approved THEN
                RAISE EXCEPTION 'Validation error: Allocation quantity (%) for product % on order % exceeds approved quantity (%)',
                    v_alloc_qty, v_alloc_prod_id, v_alloc_order_id, v_ord_approved;
            END IF;
        END LOOP;

        -- Invariant: Every approved order/product must have an explicit allocation (including 0 if applicable)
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

        -- If aggregate cargo p_items is omitted, derive it strictly from p_order_allocations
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
            -- Invariant: SUM(order_allocations.quantity_loaded) = items.quantity_loaded for each product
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

            -- Invariant: No allocation with positive quantity can exist without corresponding aggregate cargo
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
        -- Single-stop dispatch without explicit allocations:
        -- Auto-derive aggregate cargo if p_items omitted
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

        -- Auto-populate single-stop allocations from p_items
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

    -- Reject duplicate product entries in aggregate payload
    IF EXISTS (
        SELECT (elem->>'product_id')
        FROM pg_catalog.jsonb_array_elements(p_items) elem
        GROUP BY (elem->>'product_id')
        HAVING COUNT(*) > 1
    ) THEN
        RAISE EXCEPTION 'Duplicate product entries detected in dispatch items payload';
    END IF;

    -- Validate supplied product loads against positively approved order quantities
    FOR v_item IN
        SELECT (elem->>'product_id')::UUID AS product_id,
               (elem->>'quantity_loaded')::NUMERIC AS quantity_loaded
        FROM pg_catalog.jsonb_array_elements(p_items) elem
    LOOP
        IF v_item.product_id IS NULL THEN
            RAISE EXCEPTION 'product_id cannot be null in dispatch items payload';
        END IF;

        IF v_item.quantity_loaded IS NULL OR v_item.quantity_loaded <= 0 THEN
            RAISE EXCEPTION 'Loaded quantity must be greater than zero for product %', v_item.product_id;
        END IF;

        SELECT COALESCE(SUM(approved_quantity), 0) INTO v_total_approved
        FROM public.order_items
        WHERE order_id = ANY(p_order_ids)
          AND product_id = v_item.product_id
          AND approved_quantity > 0;

        IF v_total_approved = 0 THEN
            RAISE EXCEPTION 'Product % is not approved on any of the selected orders', v_item.product_id;
        END IF;

        IF v_item.quantity_loaded > v_total_approved THEN
            RAISE EXCEPTION 'Loaded quantity % for product % exceeds total approved quantity % across selected orders',
                v_item.quantity_loaded, v_item.product_id, v_total_approved;
        END IF;
    END LOOP;

    -- Reserve Factory Stock with deterministic row-locking (ordered by product_id to prevent deadlocks)
    FOR v_item IN
        SELECT (elem->>'product_id')::UUID AS product_id,
               (elem->>'quantity_loaded')::NUMERIC AS quantity_loaded
        FROM pg_catalog.jsonb_array_elements(p_items) elem
        ORDER BY (elem->>'product_id')::UUID
    LOOP
        v_prod_id := v_item.product_id;
        v_load_qty := v_item.quantity_loaded;

        -- Lock factory stock row
        SELECT quantity, reserved_quantity INTO v_fac_on_hand, v_fac_reserved
        FROM public.inventory
        WHERE product_id = v_prod_id AND branch_id IS NULL
        FOR UPDATE;

        IF NOT FOUND THEN
            v_fac_on_hand := 0;
            v_fac_reserved := 0;
            INSERT INTO public.inventory (product_id, branch_id, quantity, reserved_quantity)
            VALUES (v_prod_id, NULL, 0, 0);
        END IF;

        IF (v_fac_on_hand - v_fac_reserved) < v_load_qty THEN
            RAISE EXCEPTION 'Insufficient factory inventory for product %: on-hand %, reserved %, available %, requested %',
                v_prod_id, v_fac_on_hand, v_fac_reserved, (v_fac_on_hand - v_fac_reserved), v_load_qty;
        END IF;

        UPDATE public.inventory
        SET reserved_quantity = reserved_quantity + v_load_qty,
            updated_at = pg_catalog.now()
        WHERE product_id = v_prod_id AND branch_id IS NULL;

        INSERT INTO public.inventory_movements (
            branch_id, product_id, movement_type, quantity_delta, reference_type, notes, created_by
        ) VALUES (
            NULL, v_prod_id, 'dispatch_out'::public.inventory_movement_type, -v_load_qty, 'dispatch', 'Stock reserved for dispatch trip', v_caller_id
        );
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

    -- Populate per-order product allocations in dispatch_order_items from verified p_order_allocations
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

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', v_dispatch_id,
        'dispatch_number', v_dispatch_number
    );
END;
$$;

-- 4. Update rpc_update_delivery_stop to update per-order and aggregate cargo
CREATE OR REPLACE FUNCTION public.rpc_update_delivery_stop(
    p_dispatch_id UUID,
    p_order_id UUID,
    p_status TEXT,
    p_notes TEXT,
    p_delivered_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_caller_role public.app_role;
    v_caller_active BOOLEAN;
    v_is_super_admin BOOLEAN := false;
    v_assigned_staff UUID;
    v_norm_status TEXT;
    v_item JSONB;
    v_prod_id UUID;
    v_del_qty NUMERIC;
    v_short_qty NUMERIC;
    v_doi_loaded NUMERIC;
    v_stop_count INTEGER;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to update route stops';
    END IF;

    SELECT role, is_active INTO v_caller_role, v_caller_active
    FROM public.profiles
    WHERE id = v_caller_id;

    IF v_caller_role IS NULL OR v_caller_active IS NOT TRUE THEN
        RAISE EXCEPTION 'Active administrator or staff profile required';
    END IF;

    v_is_super_admin := (v_caller_role = 'super_admin'::public.app_role);

    IF NOT v_is_super_admin AND v_caller_role <> 'delivery_staff'::public.app_role THEN
        RAISE EXCEPTION 'Unauthorized: Only Super Admin and Delivery Staff can update route stops';
    END IF;

    IF p_dispatch_id IS NULL OR p_order_id IS NULL THEN
        RAISE EXCEPTION 'Dispatch ID and order ID are required';
    END IF;
    IF p_status IS NULL THEN
        RAISE EXCEPTION 'Delivery status is required';
    END IF;
    -- Keep the RPC status contract aligned with updateStopStatusAction in
    -- src/lib/actions/dispatches.ts. The frontend sends hyphenated values;
    -- normalize them to the underscore form stored by this RPC.
    v_norm_status := pg_catalog.lower(pg_catalog.replace(p_status, '-', '_'));
    IF v_norm_status NOT IN (
        'pending',
        'in_transit',
        'reached',
        'delivered',
        'partially_delivered',
        'failed'
    ) THEN
        RAISE EXCEPTION 'Unsupported delivery status: %', p_status;
    END IF;
    IF p_delivered_items IS NOT NULL AND pg_catalog.jsonb_typeof(p_delivered_items) <> 'array' THEN
        RAISE EXCEPTION 'Delivered items must be a JSON array';
    END IF;

    -- Lock and validate the dispatch and its exact stop before any mutation.
    SELECT delivery_staff_id INTO v_assigned_staff
    FROM public.dispatches
    WHERE id = p_dispatch_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Dispatch % does not exist', p_dispatch_id;
    END IF;
    PERFORM 1 FROM public.dispatch_orders
    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Order % is not a stop on dispatch %', p_order_id, p_dispatch_id;
    END IF;
    SELECT COUNT(*) INTO v_stop_count
    FROM public.dispatch_orders WHERE dispatch_id = p_dispatch_id;

    -- Driver isolation

    IF NOT v_is_super_admin THEN
        IF v_assigned_staff IS NOT NULL AND v_assigned_staff <> v_caller_id THEN
            RAISE EXCEPTION 'Unauthorized: You are not the assigned delivery driver for this dispatch';
        END IF;

        IF v_assigned_staff IS NULL THEN
            UPDATE public.dispatches
            SET delivery_staff_id = v_caller_id,
                updated_at = pg_catalog.now()
            WHERE id = p_dispatch_id;
        END IF;
    END IF;

    -- Process per-item delivered quantities if supplied
    IF p_delivered_items IS NOT NULL AND pg_catalog.jsonb_array_length(p_delivered_items) > 0 THEN
        FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_delivered_items)
        LOOP
            IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
                RAISE EXCEPTION 'Each delivered item must be a JSON object';
            END IF;
            v_prod_id := (v_item->>'product_id')::UUID;
            IF v_prod_id IS NULL THEN
                RAISE EXCEPTION 'Delivered item product_id is required';
            END IF;
            v_del_qty := COALESCE((v_item->>'quantity_delivered')::NUMERIC, 0);
            v_short_qty := COALESCE((v_item->>'shortage_quantity')::NUMERIC, 0);
            IF v_del_qty < 0 OR v_short_qty < 0 THEN
                RAISE EXCEPTION 'Delivered and shortage quantities cannot be negative for product %', v_prod_id;
            END IF;

            -- Exact allocation is authoritative. Legacy aggregate fallback is permitted only
            -- for a single-stop dispatch with no per-order allocation rows at all.
            SELECT quantity_loaded INTO v_doi_loaded
            FROM public.dispatch_order_items
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;
            IF NOT FOUND THEN
                IF v_stop_count <> 1 OR EXISTS (
                    SELECT 1 FROM public.dispatch_order_items
                    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id
                ) THEN
                    RAISE EXCEPTION 'No per-order loaded allocation for product % on order %', v_prod_id, p_order_id;
                END IF;
                SELECT quantity_loaded INTO v_doi_loaded
                FROM public.dispatch_items
                WHERE dispatch_id = p_dispatch_id AND product_id = v_prod_id;
                IF NOT FOUND THEN
                    RAISE EXCEPTION 'No loaded dispatch manifest quantity for product %', v_prod_id;
                END IF;
                IF v_del_qty + v_short_qty > v_doi_loaded THEN
                    RAISE EXCEPTION 'Delivered (%) plus shortage (%) exceeds loaded quantity (%) for product %',
                        v_del_qty, v_short_qty, v_doi_loaded, v_prod_id;
                END IF;
                INSERT INTO public.dispatch_order_items (
                    dispatch_id, order_id, product_id, quantity_loaded,
                    quantity_delivered, quantity_short, created_at, updated_at
                ) VALUES (
                    p_dispatch_id, p_order_id, v_prod_id, v_doi_loaded,
                    v_del_qty, v_short_qty, pg_catalog.now(), pg_catalog.now()
                );
            ELSE
                IF v_del_qty + v_short_qty > v_doi_loaded THEN
                    RAISE EXCEPTION 'Delivered (%) plus shortage (%) exceeds loaded quantity (%) for product %',
                        v_del_qty, v_short_qty, v_doi_loaded, v_prod_id;
                END IF;
                UPDATE public.dispatch_order_items
                SET quantity_delivered = v_del_qty,
                    quantity_short = v_short_qty,
                    updated_at = pg_catalog.now()
                WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;
            END IF;

            -- 2. Synchronize aggregate vehicle dispatch_items
            UPDATE public.dispatch_items
            SET quantity_delivered = (
                    SELECT COALESCE(SUM(quantity_delivered), 0)
                    FROM public.dispatch_order_items
                    WHERE dispatch_id = p_dispatch_id AND product_id = v_prod_id
                ),
                quantity_short = (
                    SELECT COALESCE(SUM(quantity_short), 0)
                    FROM public.dispatch_order_items
                    WHERE dispatch_id = p_dispatch_id AND product_id = v_prod_id
                ),
                updated_at = pg_catalog.now()
            WHERE dispatch_id = p_dispatch_id AND product_id = v_prod_id;
        END LOOP;
    END IF;

    -- Update stop record in dispatch_orders with delivered timestamp & staff
    UPDATE public.dispatch_orders
    SET status = v_norm_status,
        delivery_notes = p_notes,
        delivered_at = CASE WHEN v_norm_status IN ('delivered', 'partially_delivered') THEN pg_catalog.now() ELSE delivered_at END,
        delivered_by = CASE WHEN v_norm_status IN ('delivered', 'partially_delivered') THEN v_caller_id ELSE delivered_by END
    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Dispatch stop disappeared during update';
    END IF;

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

    -- Audit Logging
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
        'status', v_norm_status
    );
END;
$$;

-- 5. Update rpc_confirm_receipt for Stage Two verification and Fail-Closed Manifest Completeness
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
    v_caller_role public.app_role;
    v_caller_branch UUID;
    v_order RECORD;
    v_stop RECORD;
    v_receipt_id UUID;
    v_item JSONB;
    v_prod_id UUID;
    v_exp_qty NUMERIC;
    v_rec_qty NUMERIC;
    v_short_qty NUMERIC;
    v_damaged_qty NUMERIC;
    v_disc_note TEXT;
    v_fac_on_hand NUMERIC;
    v_fac_reserved NUMERIC;
    v_norm_status public.receipt_status;
    v_seen_products UUID[] := '{}';
    v_manifest_count INT := 0;
    v_missing_pid UUID;
    v_stop_count INT := 0;
    v_agg_qty NUMERIC;
    v_has_order_allocations BOOLEAN := false;
    v_expected_total NUMERIC;
    v_good_plus_damaged NUMERIC;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to confirm physical receipt';
    END IF;

    SELECT role, branch_id INTO v_caller_role, v_caller_branch
    FROM public.profiles
    WHERE id = v_caller_id AND is_active = true;

    IF v_caller_role IS NULL THEN
        RAISE EXCEPTION 'Active user profile required to confirm physical receipt';
    END IF;

    -- Reject delivery staff from confirming physical receipt
    IF v_caller_role = 'delivery_staff'::public.app_role THEN
        RAISE EXCEPTION 'Unauthorized: Delivery Staff cannot confirm physical receipt';
    END IF;

    -- Fetch order with lock
    SELECT id, order_number, branch_id, status INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF v_order.id IS NULL THEN
        RAISE EXCEPTION 'Order not found: %', p_order_id;
    END IF;

    -- Branch isolation
    IF v_caller_role <> 'super_admin'::public.app_role THEN
        IF v_caller_branch IS NULL OR v_caller_branch <> v_order.branch_id THEN
            RAISE EXCEPTION 'Branch isolation violation: Cannot confirm receipt for another branch';
        END IF;
    END IF;

    -- Duplicate check: has this order already been physically confirmed?
    SELECT id INTO v_receipt_id
    FROM public.receipts
    WHERE order_id = p_order_id
    LIMIT 1;

    IF v_receipt_id IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', false,
            'already_confirmed', true,
            'receipt_id', v_receipt_id,
            'message', 'Shipment receipt has already been physically confirmed'
        );
    END IF;

    -- Stage One Check: Exact dispatch-stop resolution
    IF p_dispatch_id IS NULL THEN
        IF EXISTS (SELECT 1 FROM public.dispatch_orders WHERE order_id = p_order_id) THEN
            RAISE EXCEPTION 'Dispatch identifier (p_dispatch_id) is required to confirm physical receipt for dispatched order %', p_order_id;
        ELSE
            RAISE EXCEPTION 'Cannot confirm physical receipt: No dispatch stop record found for order %. Orders must be dispatched and delivered via factory logistics before receipt can be confirmed.', p_order_id;
        END IF;
    END IF;

    -- Resolve the exact stop using the exact combination of dispatch_id and order_id
    SELECT id, dispatch_id, order_id, status, delivered_at
    INTO v_stop
    FROM public.dispatch_orders
    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

    IF v_stop.id IS NULL THEN
        RAISE EXCEPTION 'Mismatched or nonexistent dispatch stop: Order % is not associated with dispatch %', p_order_id, p_dispatch_id;
    END IF;

    -- Strictly verify that THIS SPECIFIC STOP is delivered
    IF pg_catalog.lower(pg_catalog.replace(v_stop.status, '-', '_')) NOT IN ('delivered', 'partially_delivered')
       OR v_stop.delivered_at IS NULL THEN
        RAISE EXCEPTION 'Cannot confirm physical receipt: Delivery staff has not yet marked shipment as delivered for this stop (status: %, delivered_at: %)',
            v_stop.status, v_stop.delivered_at;
    END IF;

    -- Count stops for this dispatch trip
    SELECT COUNT(*) INTO v_stop_count
    FROM public.dispatch_orders
    WHERE dispatch_id = p_dispatch_id;

    -- Per-order allocations are authoritative whenever present. Legacy aggregate
    -- dispatch_items fallback is allowed only for a single-stop dispatch with no allocations.
    SELECT EXISTS (
        SELECT 1 FROM public.dispatch_order_items
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id
    ) INTO v_has_order_allocations;
    IF v_has_order_allocations THEN
        SELECT COUNT(*) INTO v_manifest_count
        FROM public.dispatch_order_items
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND quantity_loaded > 0;
    ELSIF v_stop_count = 1 THEN
        SELECT COUNT(*) INTO v_manifest_count
        FROM public.dispatch_items
        WHERE dispatch_id = p_dispatch_id AND quantity_loaded > 0;
    ELSE
        RAISE EXCEPTION 'Multi-stop dispatch % is missing per-order allocations for order %', p_dispatch_id, p_order_id;
    END IF;

    IF v_manifest_count = 0 THEN
        RAISE EXCEPTION 'Order % has no dispatched products on manifest to receive', p_order_id;
    END IF;

    -- Verify receipt items payload is non-empty
    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Validation error: Receipt items payload must be a non-empty JSON array. All dispatched products must be accounted for.';
    END IF;
    IF pg_catalog.lower(COALESCE(p_receipt_status, '')) NOT IN ('intact', 'discrepancy', 'rejected') THEN
        RAISE EXCEPTION 'Invalid physical receipt status %. Allowed values are intact, discrepancy, rejected.', p_receipt_status;
    END IF;

    -- =========================================================================
    -- MANIFEST VALIDATION (FAIL-CLOSED: STRICT VERIFICATION BEFORE ANY MUTATION)
    -- =========================================================================
    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
    LOOP
        IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'Each receipt item must be a JSON object';
        END IF;
        v_prod_id := (v_item->>'product_id')::UUID;
        v_rec_qty := COALESCE((v_item->>'quantity_received')::NUMERIC, 0);
        v_damaged_qty := COALESCE((v_item->>'quantity_damaged')::NUMERIC, 0);
        IF v_rec_qty < 0 OR v_damaged_qty < 0 THEN
            RAISE EXCEPTION 'Good and damaged quantities cannot be negative for product %', v_prod_id;
        END IF;

        IF v_prod_id IS NULL THEN
            RAISE EXCEPTION 'Validation error: product_id cannot be null in receipt items payload';
        END IF;

        -- V-04: Reject duplicate product IDs in receipt payload
        IF v_prod_id = ANY(v_seen_products) THEN
            RAISE EXCEPTION 'Validation error: Duplicate product entry detected for product %', v_prod_id;
        END IF;

        -- Authoritative source: per-order allocation if present; otherwise legacy aggregate
        -- cargo only for a single-stop dispatch with no per-order allocation rows.
        IF v_has_order_allocations THEN
            SELECT quantity_loaded INTO v_exp_qty
            FROM public.dispatch_order_items
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;
            IF NOT FOUND OR v_exp_qty IS NULL THEN
                RAISE EXCEPTION 'Product % is not in the per-order dispatch allocation for order %', v_prod_id, p_order_id;
            END IF;
            SELECT quantity_loaded INTO v_agg_qty
            FROM public.dispatch_items
            WHERE dispatch_id = p_dispatch_id AND product_id = v_prod_id;
            IF NOT FOUND OR v_exp_qty > v_agg_qty THEN
                RAISE EXCEPTION 'Per-order allocation (%) exceeds or lacks matching aggregate cargo (%) for product %',
                    v_exp_qty, COALESCE(v_agg_qty, 0), v_prod_id;
            END IF;
        ELSIF v_stop_count = 1 THEN
            SELECT quantity_loaded INTO v_exp_qty
            FROM public.dispatch_items
            WHERE dispatch_id = p_dispatch_id AND product_id = v_prod_id;
            IF NOT FOUND OR v_exp_qty IS NULL THEN
                RAISE EXCEPTION 'No legacy single-stop load evidence for product %', v_prod_id;
            END IF;
        ELSE
            RAISE EXCEPTION 'Multi-stop receipt requires per-order allocation rows';
        END IF;

        -- Verify product belongs to order approved items
        IF NOT EXISTS (
            SELECT 1 FROM public.order_items oi
            WHERE oi.order_id = p_order_id AND oi.product_id = v_prod_id AND oi.approved_quantity > 0
        ) THEN
            RAISE EXCEPTION 'Validation error: Product % does not belong to the manifest for order % on dispatch %', v_prod_id, p_order_id, p_dispatch_id;
        END IF;

        -- If client provided quantity_expected, ensure it does not contradict the authoritative manifest
        IF (v_item->>'quantity_expected') IS NOT NULL AND (v_item->>'quantity_expected')::NUMERIC <> v_exp_qty THEN
            RAISE EXCEPTION 'Validation error: Submitted expected quantity (%) does not match authoritative dispatched quantity (%) for product %',
                (v_item->>'quantity_expected')::NUMERIC, v_exp_qty, v_prod_id;
        END IF;

        -- Every dispatched unit must reconcile to good, damaged, or missing.
        IF (v_rec_qty + v_damaged_qty) > v_exp_qty THEN
            RAISE EXCEPTION 'Good (%) plus damaged (%) quantity exceeds dispatched quantity (%) for product %',
                v_rec_qty, v_damaged_qty, v_exp_qty, v_prod_id;
        END IF;

        v_seen_products := pg_catalog.array_append(v_seen_products, v_prod_id);
    END LOOP;

    -- Manifest completeness verification: verify every manifest product was accounted for
    IF pg_catalog.array_length(v_seen_products, 1) < v_manifest_count THEN
        IF v_has_order_allocations THEN
            SELECT product_id INTO v_missing_pid
            FROM public.dispatch_order_items
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id
              AND quantity_loaded > 0 AND NOT (product_id = ANY(v_seen_products))
            LIMIT 1;
        ELSE
            SELECT product_id INTO v_missing_pid
            FROM public.dispatch_items
            WHERE dispatch_id = p_dispatch_id AND quantity_loaded > 0
              AND NOT (product_id = ANY(v_seen_products))
            LIMIT 1;
        END IF;

        RAISE EXCEPTION 'Validation error: Incomplete receipt manifest. Dispatched product % is missing from receipt submission', v_missing_pid;
    END IF;

    -- Pre-mutation Factory Inventory Sufficiency Verification (row-locked FOR UPDATE)
    FOR v_item IN
        SELECT elem
        FROM pg_catalog.jsonb_array_elements(p_items) AS payload(elem)
        ORDER BY (elem->>'product_id')::UUID
    LOOP
        v_prod_id := (v_item->>'product_id')::UUID;
        v_rec_qty := COALESCE((v_item->>'quantity_received')::NUMERIC, 0);
        v_damaged_qty := COALESCE((v_item->>'quantity_damaged')::NUMERIC, 0);
        v_exp_qty := NULL;
        IF v_has_order_allocations THEN
            SELECT quantity_loaded INTO v_exp_qty FROM public.dispatch_order_items
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;
        ELSE
            SELECT quantity_loaded INTO v_exp_qty FROM public.dispatch_items
            WHERE dispatch_id = p_dispatch_id AND product_id = v_prod_id;
        END IF;
        v_expected_total := v_exp_qty;
        v_good_plus_damaged := v_rec_qty + v_damaged_qty;
        v_fac_on_hand := NULL;
        v_fac_reserved := NULL;
        SELECT quantity, reserved_quantity INTO v_fac_on_hand, v_fac_reserved
        FROM public.inventory
        WHERE product_id = v_prod_id AND branch_id IS NULL
        FOR UPDATE;
        IF NOT FOUND OR v_fac_on_hand IS NULL OR v_fac_on_hand < v_good_plus_damaged THEN
            RAISE EXCEPTION 'Factory stock deficit: on-hand % is less than good plus damaged units % for product %',
                COALESCE(v_fac_on_hand, 0), v_good_plus_damaged, v_prod_id;
        END IF;
        IF v_fac_reserved IS NULL OR v_fac_reserved < v_expected_total THEN
            RAISE EXCEPTION 'Factory reservation deficit: reserved % is less than full dispatched quantity % for product %',
                COALESCE(v_fac_reserved, 0), v_expected_total, v_prod_id;
        END IF;
    END LOOP;

    -- =========================================================================
    -- ATOMIC RECEIPT & INVENTORY PERSISTENCE (EXECUTED ONLY AFTER ALL CHECKS PASS)
    -- =========================================================================

    -- Status is descriptive only; inventory treatment is quantity/condition based.
    v_norm_status := pg_catalog.lower(p_receipt_status)::public.receipt_status;

    -- receipt_number is GENERATED ALWAYS AS IDENTITY; omit it so PostgreSQL
    -- obtains the next value from the attached identity sequence automatically.
    INSERT INTO public.receipts (
        dispatch_id,
        order_id,
        confirmed_by,
        receipt_status,
        notes,
        created_at,
        updated_at
    ) VALUES (
        p_dispatch_id,
        p_order_id,
        v_caller_id,
        v_norm_status,
        p_notes,
        pg_catalog.now(),
        pg_catalog.now()
    )
    RETURNING id INTO v_receipt_id;

    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
    LOOP
        v_prod_id := (v_item->>'product_id')::UUID;
        v_rec_qty := COALESCE((v_item->>'quantity_received')::NUMERIC, 0);
        v_damaged_qty := COALESCE((v_item->>'quantity_damaged')::NUMERIC, 0);

        -- Resolve each product independently; never retain a prior loop value.
        v_exp_qty := NULL;
        IF v_has_order_allocations THEN
            SELECT doi.quantity_loaded INTO v_exp_qty
            FROM public.dispatch_order_items doi
            WHERE doi.dispatch_id = p_dispatch_id
              AND doi.order_id = p_order_id
              AND doi.product_id = v_prod_id;
        ELSE
            SELECT di.quantity_loaded INTO v_exp_qty
            FROM public.dispatch_items di
            WHERE di.dispatch_id = p_dispatch_id
              AND di.product_id = v_prod_id;
        END IF;

        IF v_exp_qty IS NULL THEN
            RAISE EXCEPTION 'Validation error: Authoritative dispatched quantity missing for product %', v_prod_id;
        END IF;

        v_short_qty := v_exp_qty - v_rec_qty - v_damaged_qty;
        v_disc_note := v_item->>'discrepancy_note';

        INSERT INTO public.receipt_items (
            receipt_id,
            product_id,
            quantity_expected,
            quantity_received,
            quantity_short,
            quantity_damaged,
            discrepancy_note,
            created_at,
            updated_at
        ) VALUES (
            v_receipt_id,
            v_prod_id,
            v_exp_qty,
            v_rec_qty,
            v_short_qty,
            v_damaged_qty,
            v_disc_note,
            pg_catalog.now(),
            pg_catalog.now()
        );

        -- Accounting invariant:
        -- good: factory on-hand/reserved decrease; branch sellable stock increases.
        -- damaged: factory on-hand/reserved decrease; write-off movement; no branch credit.
        -- missing: reservation is released only; factory on-hand is unchanged.
        IF (v_rec_qty + v_damaged_qty) > 0 OR v_short_qty > 0 THEN
            UPDATE public.inventory
            SET quantity = quantity - (v_rec_qty + v_damaged_qty),
                reserved_quantity = reserved_quantity - v_exp_qty,
                updated_at = pg_catalog.now()
            WHERE product_id = v_prod_id AND branch_id IS NULL;
        END IF;

        IF v_rec_qty > 0 THEN
            INSERT INTO public.inventory_movements (
                branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, notes, created_by
            ) VALUES (
                NULL, v_prod_id, 'dispatch_out'::public.inventory_movement_type, -v_rec_qty,
                'receipt', v_receipt_id, 'Good units transferred out of factory stock', v_caller_id
            );
            INSERT INTO public.inventory (product_id, branch_id, quantity, reserved_quantity)
            VALUES (v_prod_id, v_order.branch_id, v_rec_qty, 0)
            ON CONFLICT (product_id, branch_id) DO UPDATE SET
                quantity = public.inventory.quantity + EXCLUDED.quantity,
                updated_at = pg_catalog.now();
            INSERT INTO public.inventory_movements (
                branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, notes, created_by
            ) VALUES (
                v_order.branch_id, v_prod_id, 'receipt_in'::public.inventory_movement_type, v_rec_qty,
                'receipt', v_receipt_id, 'Good-condition goods received into branch sellable stock', v_caller_id
            );
        END IF;

        IF v_damaged_qty > 0 THEN
            INSERT INTO public.inventory_movements (
                branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, notes, created_by
            ) VALUES (
                NULL, v_prod_id, 'write_off'::public.inventory_movement_type, -v_damaged_qty,
                'receipt', v_receipt_id, 'Damaged units written off during physical receipt', v_caller_id
            );
        END IF;
    END LOOP;

    -- Update order status to delivered
    UPDATE public.orders
    SET status = 'delivered'::public.order_status,
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;

    -- Audit log
    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'PHYSICAL_RECEIPT_CONFIRMED',
        'receipt',
        v_receipt_id::TEXT,
        pg_catalog.jsonb_build_object(
            'order_id', p_order_id,
            'dispatch_id', p_dispatch_id,
            'receipt_status', v_norm_status,
            'branch_id', v_order.branch_id,
            'notes', p_notes
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'receipt_id', v_receipt_id,
        'order_id', p_order_id,
        'receipt_status', v_norm_status,
        'confirmed_at', pg_catalog.now()
    );
END;
$$;

-- Privileges & PoLP Grants
REVOKE ALL ON FUNCTION public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_create_dispatch(UUID[], UUID, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_confirm_receipt(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_confirm_receipt(UUID, UUID, TEXT, TEXT, JSONB) TO authenticated;

COMMIT;


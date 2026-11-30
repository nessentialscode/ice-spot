-- ==============================================================================
-- IceSpot — Migration: Critical Workflow & Inventory Hardening
-- File: supabase/migrations/20261120000000_harden_receipt_and_workflow_integrity.sql
-- Target: icespot-dev Supabase project (Project Ref: punyeqlotfnvxhhugtud)
--
-- SUMMARY OF REMEDIATION:
-- 1. Receipt Integrity (rpc_confirm_receipt):
--    - Fail-closed validation: rejects empty or malformed items payload.
--    - Authoritative manifest cross-reconciliation against dispatch_order_items (or order_items).
--    - Rejects foreign products, un-dispatched products, and quantity mismatches.
--    - Deterministic factory inventory locking (ORDER BY product_id FOR UPDATE).
--    - Asserts factory inventory sufficiency before decrements.
--    - Complete quantity reconciliation: quantity_received + quantity_damaged + quantity_short == expected.
--    - Transactional inventory movements and audit logs.
-- 2. Failed-Stop Lifecycle (rpc_update_delivery_stop):
--    - Stop failure releases ONLY that stop's reserved factory stock.
--    - Permanently closes failed quantities (quantity_delivered = 0, quantity_short = quantity_loaded).
--    - Transitions unfulfilled orders to 'cancelled'::public.order_status (or retains 'partially_delivered').
--    - Prevents order reuse or redispatch.
-- 3. Order Resubmission Guard (rpc_resubmit_order):
--    - Rejects orders where approved_at IS NOT NULL.
--    - Strictly restricts resubmission to pre-approval statuses ('draft', 'submitted', 'amendment_requested').
-- 4. Vehicle Breakdown & Fleet Availability (rpc_update_dispatch_trip):
--    - Super Admin authorization strictly enforced for fleet reassignment.
--    - Enforces mandatory breakdown reason (minimum 5 characters).
--    - Enforces vehicle return-to-factory rule (no active trips in 'loading' or 'in_transit').
--    - Transactionally logs VEHICLE_BREAKDOWN_REPLACEMENT to audit_logs inside PostgreSQL.
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- 1. HARDENED rpc_confirm_receipt
-- ==============================================================================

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
    v_fac_on_hand NUMERIC;
    v_fac_reserved NUMERIC;
    v_has_allocations BOOLEAN := false;
    v_manifest_qty NUMERIC;
    v_manifest_count INT := 0;
    v_submitted_count INT := 0;
BEGIN
    -- 1. Authentication Check
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to confirm physical receipt';
    END IF;

    -- 2. Authorization Check: Super Admin only
    IF NOT public.is_super_admin() THEN
        RAISE EXCEPTION 'Unauthorized: Only Super Admin can confirm physical receipt and inventory reconciliation';
    END IF;

    -- 3. Validation of identifiers
    IF p_dispatch_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: dispatch_id is required';
    END IF;

    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'Validation error: order_id is required';
    END IF;

    -- 4. Lock order row FOR UPDATE
    SELECT id, order_number, branch_id, status INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF v_order.id IS NULL THEN
        RAISE EXCEPTION 'Order not found: %', p_order_id;
    END IF;

    -- 5. Idempotency Check: if receipt already confirmed for this order, return success safely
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

    -- 6. Verify dispatch stop exists and has Stage 1 delivery recorded
    SELECT id, status, delivered_at INTO v_stop
    FROM public.dispatch_orders
    WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id;

    IF v_stop.id IS NULL THEN
        RAISE EXCEPTION 'Mismatched or nonexistent dispatch stop: Order % is not associated with dispatch %', p_order_id, p_dispatch_id;
    END IF;

    IF pg_catalog.lower(pg_catalog.replace(v_stop.status, '-', '_')) NOT IN ('delivered', 'partially_delivered') THEN
        RAISE EXCEPTION 'Stage 1 incomplete: Delivery staff has not yet marked shipment as delivered (status: %)', v_stop.status;
    END IF;

    -- 7. Fail-closed Payload Check: items array cannot be null or empty
    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) != 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Validation error: Receipt items payload must be a non-empty JSON array';
    END IF;

    -- 8. Manifest Binding: Determine whether dispatch_order_items or order_items is authoritative
    SELECT EXISTS (
        SELECT 1 FROM public.dispatch_order_items
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND quantity_loaded > 0
    ) INTO v_has_allocations;

    IF v_has_allocations THEN
        SELECT pg_catalog.count(*) INTO v_manifest_count
        FROM public.dispatch_order_items
        WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND quantity_loaded > 0;
    ELSE
        SELECT pg_catalog.count(*) INTO v_manifest_count
        FROM public.order_items
        WHERE order_id = p_order_id AND approved_quantity > 0;
    END IF;

    IF v_manifest_count = 0 THEN
        RAISE EXCEPTION 'Validation error: No physical load or approved items found for order % on dispatch %', p_order_id, p_dispatch_id;
    END IF;

    -- 9. Normalize receipt status
    v_norm_status := pg_catalog.lower(pg_catalog.btrim(p_receipt_status))::public.receipt_status;

    -- 10. Generate receipt sequence number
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

    -- 11. Process and reconcile received line items in deterministic product UUID order
    FOR v_item IN
        SELECT elem
        FROM pg_catalog.jsonb_array_elements(p_items) AS elem
        ORDER BY (elem->>'product_id')::UUID
    LOOP
        IF pg_catalog.jsonb_typeof(v_item) != 'object' THEN
            RAISE EXCEPTION 'Validation error: Each item in p_items must be a JSON object';
        END IF;

        IF (v_item->>'product_id') IS NULL OR NOT ((v_item->>'product_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
            RAISE EXCEPTION 'Validation error: Missing or invalid product UUID in receipt items: %', COALESCE(v_item->>'product_id', 'null');
        END IF;

        v_prod_id := (v_item->>'product_id')::UUID;

        -- Validate numeric formats
        IF (v_item->>'quantity_expected') IS NULL OR NOT ((v_item->>'quantity_expected') ~ '^[0-9]+(\.[0-9]+)?$') THEN
            RAISE EXCEPTION 'Validation error: quantity_expected must be a valid non-negative number for product %', v_prod_id;
        END IF;

        IF (v_item->>'quantity_received') IS NULL OR NOT ((v_item->>'quantity_received') ~ '^[0-9]+(\.[0-9]+)?$') THEN
            RAISE EXCEPTION 'Validation error: quantity_received must be a valid non-negative number for product %', v_prod_id;
        END IF;

        v_exp_qty := (v_item->>'quantity_expected')::NUMERIC;
        v_rec_qty := (v_item->>'quantity_received')::NUMERIC;
        v_damaged_qty := CASE
            WHEN (v_item->>'quantity_damaged') IS NOT NULL AND ((v_item->>'quantity_damaged') ~ '^[0-9]+(\.[0-9]+)?$')
            THEN (v_item->>'quantity_damaged')::NUMERIC
            ELSE 0
        END;
        v_disc_note := v_item->>'discrepancy_note';

        IF v_exp_qty < 0 OR v_rec_qty < 0 OR v_damaged_qty < 0 THEN
            RAISE EXCEPTION 'Validation error: Quantities must be non-negative numbers for product %', v_prod_id;
        END IF;

        -- Deduplication check
        IF v_prod_id = ANY(v_seen_products) THEN
            RAISE EXCEPTION 'Validation error: Duplicate product entry % detected in receipt items', v_prod_id;
        END IF;
        v_seen_products := pg_catalog.array_append(v_seen_products, v_prod_id);

        -- Authoritative Manifest Cross-Check
        IF v_has_allocations THEN
            SELECT quantity_loaded INTO v_manifest_qty
            FROM public.dispatch_order_items
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;

            IF v_manifest_qty IS NULL THEN
                RAISE EXCEPTION 'Validation error: Product % was not dispatched for order % on dispatch %', v_prod_id, p_order_id, p_dispatch_id;
            END IF;

            IF v_exp_qty != v_manifest_qty THEN
                RAISE EXCEPTION 'Validation error: Expected quantity (%) does not match authoritative loaded quantity (%) for product %',
                    v_exp_qty, v_manifest_qty, v_prod_id;
            END IF;
        ELSE
            SELECT approved_quantity INTO v_manifest_qty
            FROM public.order_items
            WHERE order_id = p_order_id AND product_id = v_prod_id;

            IF v_manifest_qty IS NULL OR v_manifest_qty <= 0 THEN
                RAISE EXCEPTION 'Validation error: Product % is not approved for order %', v_prod_id, p_order_id;
            END IF;

            IF v_exp_qty != v_manifest_qty THEN
                RAISE EXCEPTION 'Validation error: Expected quantity (%) does not match approved quantity (%) for product %',
                    v_exp_qty, v_manifest_qty, v_prod_id;
            END IF;
        END IF;

        IF (v_rec_qty + v_damaged_qty) > v_exp_qty THEN
            RAISE EXCEPTION 'Validation error: Received quantity (%) plus damaged quantity (%) cannot exceed expected quantity (%) for product %',
                v_rec_qty, v_damaged_qty, v_exp_qty, v_prod_id;
        END IF;

        v_short_qty := v_exp_qty - (v_rec_qty + v_damaged_qty);
        v_submitted_count := v_submitted_count + 1;

        -- Record receipt item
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

        -- Deterministically lock factory stock row FOR UPDATE
        SELECT quantity, reserved_quantity INTO v_fac_on_hand, v_fac_reserved
        FROM public.inventory
        WHERE product_id = v_prod_id AND branch_id IS NULL
        FOR UPDATE;

        IF v_fac_on_hand IS NULL OR v_fac_on_hand < (v_rec_qty + v_damaged_qty) THEN
            RAISE EXCEPTION 'Factory inventory deficit: on-hand % is less than confirmed received quantity % for product %',
                COALESCE(v_fac_on_hand, 0), (v_rec_qty + v_damaged_qty), v_prod_id;
        END IF;

        -- Factory Inventory Adjustment:
        -- Decrement physical stock for good and damaged units.
        -- Release the entire expected allocation from factory reserved_quantity.
        UPDATE public.inventory
        SET quantity = quantity - (v_rec_qty + v_damaged_qty),
            reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_exp_qty),
            updated_at = pg_catalog.now()
        WHERE product_id = v_prod_id AND branch_id IS NULL;

        -- Branch Inventory Adjustment: Credit good units received
        IF v_rec_qty > 0 THEN
            INSERT INTO public.inventory (product_id, branch_id, quantity, reserved_quantity)
            VALUES (v_prod_id, v_order.branch_id, v_rec_qty, 0)
            ON CONFLICT (product_id, branch_id)
            DO UPDATE SET
                quantity = public.inventory.quantity + EXCLUDED.quantity,
                updated_at = pg_catalog.now();
        END IF;

        -- Update dispatch_order_items delivered and shortage quantities if present
        IF v_has_allocations THEN
            UPDATE public.dispatch_order_items
            SET quantity_delivered = v_rec_qty,
                quantity_short = v_short_qty,
                updated_at = pg_catalog.now()
            WHERE dispatch_id = p_dispatch_id AND order_id = p_order_id AND product_id = v_prod_id;
        END IF;

        -- Ledger Audit: Movements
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

    -- Manifest Completeness Check: Every allocated item must be accounted for
    IF v_submitted_count < v_manifest_count THEN
        RAISE EXCEPTION 'Validation error: Incomplete receipt manifest. Dispatched % products, but received % products in confirmation',
            v_manifest_count, v_submitted_count;
    END IF;

    -- 12. Final Order Status Determination
    IF v_total_short > 0 OR v_total_damaged > 0 OR v_norm_status = 'discrepancy'::public.receipt_status THEN
        v_target_order_status := 'partially_delivered'::public.order_status;
    ELSE
        v_target_order_status := 'delivered'::public.order_status;
    END IF;

    UPDATE public.orders
    SET status = v_target_order_status,
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;

    -- 13. Audit Log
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

REVOKE ALL ON FUNCTION public.rpc_confirm_receipt(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_confirm_receipt(UUID, UUID, TEXT, TEXT, JSONB) TO authenticated;


-- ==============================================================================
-- 2. HARDENED rpc_update_delivery_stop (Failed Stop Lifecycle)
-- ==============================================================================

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
                SET reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_stop_item.qty_to_release),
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
                SET reserved_quantity = pg_catalog.greatest(0, reserved_quantity - v_stop_item.qty_to_release),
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
                v_prod_id := (v_item->>'product_id')::UUID;
                v_qty_del := (v_item->>'quantity_delivered')::NUMERIC;
                v_short_qty := COALESCE((v_item->>'shortage_quantity')::NUMERIC, (v_item->>'quantity_short')::NUMERIC, 0);

                IF v_prod_id IS NULL THEN
                    RAISE EXCEPTION 'product_id cannot be null in delivered items';
                END IF;

                IF v_qty_del < 0 OR v_short_qty < 0 THEN
                    RAISE EXCEPTION 'Delivered and shortage quantities must be non-negative';
                END IF;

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

REVOKE ALL ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_delivery_stop(UUID, UUID, TEXT, TEXT, JSONB) TO authenticated;


-- ==============================================================================
-- 3. HARDENED rpc_resubmit_order (Order Resubmission Guard)
-- ==============================================================================

DROP FUNCTION IF EXISTS public.rpc_resubmit_order(UUID, DATE, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.rpc_resubmit_order(
    p_order_id UUID,
    p_week_start DATE,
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
    v_item JSONB;
    v_prod RECORD;
    v_product_id UUID;
    v_req_qty NUMERIC;
    v_unit_price NUMERIC;
    v_seen_products UUID[] := '{}';
    v_valid_item_count INTEGER := 0;
BEGIN
    -- 1. Authentication
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to resubmit orders';
    END IF;

    -- 2. Caller profile and role validation
    SELECT role, branch_id INTO v_caller_role, v_caller_branch
    FROM public.profiles
    WHERE id = v_caller_id AND is_active = TRUE;

    IF NOT FOUND OR v_caller_role IS NULL THEN
        RAISE EXCEPTION 'Active user profile required';
    END IF;

    IF v_caller_role NOT IN ('super_admin'::public.app_role, 'branch_admin'::public.app_role) THEN
        RAISE EXCEPTION 'Unauthorized: Only Super Admin and Branch Admin can resubmit orders';
    END IF;

    -- 3. Lock order FOR UPDATE
    SELECT id, order_number, branch_id, status, week_start, notes, approved_at INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Order % not found', p_order_id;
    END IF;

    -- 4. Branch Isolation Check
    IF v_caller_role = 'branch_admin'::public.app_role AND (v_caller_branch IS NULL OR v_caller_branch <> v_order.branch_id) THEN
        RAISE EXCEPTION 'Branch isolation violation: Cannot resubmit an order for another branch';
    END IF;

    -- 5. Strict Status & Approval Check:
    -- Orders with approved_at IS NOT NULL must never be resubmitted.
    IF v_order.approved_at IS NOT NULL THEN
        RAISE EXCEPTION 'Order has already been approved and cannot be resubmitted or modified';
    END IF;

    -- Orders can only be resubmitted from pre-approval states
    IF v_order.status NOT IN ('amendment_requested'::public.order_status, 'draft'::public.order_status, 'submitted'::public.order_status) THEN
        RAISE EXCEPTION 'Order cannot be resubmitted from status %', v_order.status;
    END IF;

    -- 6. Payload Validation
    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) != 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Resubmission items payload must be a non-empty JSON array';
    END IF;

    -- 7. Pre-validation Phase
    FOR v_item IN SELECT item.value FROM pg_catalog.jsonb_array_elements(p_items) AS item(value)
    LOOP
        IF pg_catalog.jsonb_typeof(v_item) != 'object' THEN
            RAISE EXCEPTION 'Invalid order item: Each item must be a JSON object';
        END IF;

        IF (v_item ->> 'product_id') IS NULL OR (v_item ->> 'product_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RAISE EXCEPTION 'Invalid product identifier: %', COALESCE(v_item ->> 'product_id', 'NULL');
        END IF;

        v_product_id := (v_item ->> 'product_id')::UUID;

        IF v_product_id = ANY(v_seen_products) THEN
            RAISE EXCEPTION 'Duplicate product % detected in resubmission payload', v_product_id;
        END IF;
        v_seen_products := pg_catalog.array_append(v_seen_products, v_product_id);

        IF (v_item ->> 'quantity') IS NULL OR (v_item ->> 'quantity') !~ '^[0-9]+(\.[0-9]+)?$' THEN
            RAISE EXCEPTION 'Invalid quantity for product %: Non-negative numeric quantity required', v_product_id;
        END IF;

        v_req_qty := (v_item ->> 'quantity')::NUMERIC;

        IF v_req_qty IS NULL OR v_req_qty <= 0 THEN
            RAISE EXCEPTION 'Invalid quantity for product %: Quantity must be greater than zero', v_product_id;
        END IF;

        IF v_req_qty <> pg_catalog.trunc(v_req_qty) THEN
            RAISE EXCEPTION 'Invalid quantity for product %: Crate quantity must be an integer', v_product_id;
        END IF;

        SELECT id, sku, name, selling_price, is_active INTO v_prod
        FROM public.products
        WHERE id = v_product_id
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Product % does not exist', v_product_id;
        END IF;

        IF v_prod.is_active IS NOT TRUE THEN
            RAISE EXCEPTION 'Product % (%) is inactive and cannot be ordered', v_prod.name, v_product_id;
        END IF;

        IF v_prod.selling_price IS NULL OR v_prod.selling_price < 0 THEN
            RAISE EXCEPTION 'Product % (%) has no valid selling price', v_prod.name, v_product_id;
        END IF;

        v_valid_item_count := v_valid_item_count + 1;
    END LOOP;

    -- 8. Mutation Phase: Replace items and reset approval metadata
    DELETE FROM public.order_items WHERE order_id = p_order_id;

    FOR v_item IN SELECT item.value FROM pg_catalog.jsonb_array_elements(p_items) AS item(value)
    LOOP
        v_product_id := (v_item ->> 'product_id')::UUID;
        v_req_qty := (v_item ->> 'quantity')::NUMERIC;

        SELECT selling_price INTO v_unit_price
        FROM public.products
        WHERE id = v_product_id;

        INSERT INTO public.order_items (
            order_id,
            product_id,
            requested_quantity,
            approved_quantity,
            unit_price
        ) VALUES (
            p_order_id,
            v_product_id,
            v_req_qty,
            0,
            v_unit_price
        );
    END LOOP;

    UPDATE public.orders
    SET status = 'submitted'::public.order_status,
        submitted_at = pg_catalog.now(),
        approved_at = NULL,
        approved_by = NULL,
        week_start = COALESCE(p_week_start, v_order.week_start),
        notes = COALESCE(p_notes, v_order.notes),
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;

    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'ORDER_RESUBMITTED',
        'order',
        p_order_id::TEXT,
        pg_catalog.jsonb_build_object(
            'previous_status', v_order.status,
            'new_status', 'submitted',
            'item_count', v_valid_item_count,
            'week_start', COALESCE(p_week_start, v_order.week_start),
            'notes', COALESCE(p_notes, v_order.notes)
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'order_id', p_order_id,
        'status', 'submitted',
        'item_count', v_valid_item_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resubmit_order(UUID, DATE, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_resubmit_order(UUID, DATE, TEXT, JSONB) TO authenticated;


-- ==============================================================================
-- 4. HARDENED rpc_update_dispatch_trip (Vehicle Reassignment & Fleet Availability)
-- ==============================================================================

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
    v_caller_role public.app_role;
    v_caller_active BOOLEAN;
    v_is_super_admin BOOLEAN := false;
    v_dispatch RECORD;
    v_norm_status TEXT;
    v_target_status public.dispatch_status;
    v_new_vehicle TEXT := NULL;
    v_new_departure TEXT := NULL;
    v_new_notes TEXT := NULL;
    v_update_notes BOOLEAN := false;
    v_total_stops INT := 0;
    v_failed_stops INT := 0;
    v_unconfirmed_stops INT := 0;
    v_reassigned_vehicle BOOLEAN := false;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: Authentication required';
    END IF;

    SELECT role, is_active INTO v_caller_role, v_caller_active
    FROM public.profiles
    WHERE id = v_caller_id;

    IF v_caller_role IS NULL OR NOT v_caller_active THEN
        RAISE EXCEPTION 'Unauthorized: Active user profile required';
    END IF;

    v_is_super_admin := public.is_super_admin();

    IF NOT (v_is_super_admin OR v_caller_role = 'delivery_staff'::public.app_role) THEN
        RAISE EXCEPTION 'Unauthorized: Delivery Staff or Super Admin authority required';
    END IF;

    SELECT
        id,
        dispatch_number,
        delivery_staff_id,
        vehicle_number,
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

        -- Completion Integrity: all attached stops must have confirmed receipts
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
            WHERE do_stop.dispatch_id = p_dispatch_id AND do_stop.status = 'failed';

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

        v_target_status := v_norm_status::public.dispatch_status;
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

REVOKE ALL ON FUNCTION public.rpc_update_dispatch_trip(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_dispatch_trip(UUID, TEXT, TEXT, TEXT, TEXT) TO authenticated;

COMMIT;

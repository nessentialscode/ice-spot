-- Allow the destination Branch Admin to confirm physical receipt after the driver records delivery.
BEGIN;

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

    -- Bind branch authority to the locked order before duplicate or stop checks.
    IF NOT public.is_super_admin() AND NOT EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE id = v_caller_id
          AND is_active
          AND role = 'branch_admin'::public.app_role
          AND branch_id = v_order.branch_id
    ) THEN
        RAISE EXCEPTION 'Only Super Admin or the destination Branch Admin may confirm physical receipt'
            USING ERRCODE = '42501';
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
            reserved_quantity = GREATEST(0::NUMERIC, reserved_quantity - v_exp_qty),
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

COMMIT;

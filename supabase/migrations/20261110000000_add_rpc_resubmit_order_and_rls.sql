
-- =============================================================================
-- ICESPOT PARLOUR MANAGEMENT SYSTEM
-- MIGRATION 16: ORDER CORRECTION AND RESUBMISSION
--
-- File:
-- supabase/migrations/20261110000000_add_rpc_resubmit_order_and_rls.sql
--
-- Target:
-- icespot-dev
-- Project Ref: punyeqlotfnvxhhugtud
--
-- PREPARATION STATUS:
-- Local review only. Do not apply without explicit authorization.
--
-- FEATURES:
-- 1. Configure Orea Cream selling price to INR 400.00.
-- 2. Validate Orea Cream UUID, SKU and active status.
-- 3. Reject NULL and negative selling prices.
-- 4. Enforce positive integer crate quantities.
-- 5. Enforce Super Admin and Branch Admin authorization.
-- 6. Enforce branch isolation.
-- 7. Lock orders and products during resubmission.
-- 8. Validate every item before replacing existing items.
-- 9. Reset approval information after resubmission.
-- 10. Record successful resubmission in audit_logs.
-- 11. Restrict RPC execution privileges.
--
-- MIGRATION 17 IS NOT MODIFIED.
-- =============================================================================

BEGIN;


-- =============================================================================
-- 1. OREA CREAM PRICE CONFIGURATION AND VALIDATION
-- =============================================================================

DO $$
DECLARE
    v_product RECORD;
BEGIN

    -- Identify the exact product using UUID and SKU.
    SELECT
        id,
        sku,
        name,
        selling_price,
        is_active
    INTO v_product
    FROM public.products
    WHERE id = 'f1b73c73-fdfa-494c-bb2b-21ce6a07d79a'::UUID
      AND sku = 'FLV-OREA-13'
    FOR UPDATE;

    -- Ensure the expected product exists.
    IF NOT FOUND THEN
        RAISE EXCEPTION
            'Migration aborted: Expected Orea Cream product FLV-OREA-13 was not found';
    END IF;

    -- Ensure the product is active.
    IF v_product.is_active IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION
            'Migration aborted: Orea Cream is not active';
    END IF;

    -- Set price only when currently NULL.
    IF v_product.selling_price IS NULL THEN

        UPDATE public.products
        SET selling_price = 400.00
        WHERE id = v_product.id
          AND sku = 'FLV-OREA-13';

    -- Do not overwrite an unexpected existing price.
    ELSIF v_product.selling_price <> 400.00 THEN

        RAISE EXCEPTION
            'Migration aborted: Orea Cream has unexpected selling price %. Expected 400.00',
            v_product.selling_price;

    END IF;

    -- Verify the final product price.
    PERFORM 1
    FROM public.products
    WHERE id = v_product.id
      AND sku = 'FLV-OREA-13'
      AND is_active = TRUE
      AND selling_price = 400.00;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'Migration aborted: Orea Cream price verification failed';
    END IF;

END;
$$;


-- =============================================================================
-- 2. UPDATE ORDERS UPDATE POLICY
-- =============================================================================

DROP POLICY IF EXISTS "orders_update_policy"
ON public.orders;

CREATE POLICY "orders_update_policy"
ON public.orders
FOR UPDATE
TO authenticated
USING (
    public.is_super_admin()
    OR (
        branch_id = public.current_branch_id()
        AND status IN (
            'draft',
            'submitted',
            'amendment_requested'
        )
    )
)
WITH CHECK (
    public.is_super_admin()
    OR (
        branch_id = public.current_branch_id()
        AND status IN (
            'draft',
            'submitted',
            'cancelled',
            'amendment_requested'
        )
    )
);


-- =============================================================================
-- 3. UPDATE ORDER ITEMS INSERT POLICY
-- =============================================================================

DROP POLICY IF EXISTS "order_items_insert"
ON public.order_items;

CREATE POLICY "order_items_insert"
ON public.order_items
FOR INSERT
TO authenticated
WITH CHECK (
    EXISTS (
        SELECT 1
        FROM public.orders o
        WHERE o.id = order_items.order_id
          AND (
              public.is_super_admin()
              OR (
                  o.branch_id = public.current_branch_id()
                  AND o.status IN (
                      'draft',
                      'submitted',
                      'amendment_requested'
                  )
              )
          )
    )
);


-- =============================================================================
-- 4. UPDATE ORDER ITEMS UPDATE POLICY
-- =============================================================================

DROP POLICY IF EXISTS "order_items_update"
ON public.order_items;

CREATE POLICY "order_items_update"
ON public.order_items
FOR UPDATE
TO authenticated
USING (
    public.is_super_admin()
    OR EXISTS (
        SELECT 1
        FROM public.orders o
        WHERE o.id = order_items.order_id
          AND o.branch_id = public.current_branch_id()
          AND o.status IN (
              'draft',
              'submitted',
              'amendment_requested'
          )
    )
);


-- =============================================================================
-- 5. CREATE ORDER ITEMS DELETE POLICY
-- =============================================================================

DROP POLICY IF EXISTS "order_items_delete"
ON public.order_items;

CREATE POLICY "order_items_delete"
ON public.order_items
FOR DELETE
TO authenticated
USING (
    public.is_super_admin()
    OR EXISTS (
        SELECT 1
        FROM public.orders o
        WHERE o.id = order_items.order_id
          AND o.branch_id = public.current_branch_id()
          AND o.status IN (
              'draft',
              'submitted',
              'amendment_requested'
          )
    )
);


-- =============================================================================
-- 6. CREATE ATOMIC ORDER RESUBMISSION RPC
-- =============================================================================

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
AS $function$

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

    -- -------------------------------------------------------------------------
    -- A. AUTHENTICATION
    -- -------------------------------------------------------------------------

    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION
            'Authentication required to resubmit orders';
    END IF;


    -- -------------------------------------------------------------------------
    -- B. ACTIVE PROFILE AND ROLE VALIDATION
    -- -------------------------------------------------------------------------

    SELECT
        role,
        branch_id
    INTO
        v_caller_role,
        v_caller_branch
    FROM public.profiles
    WHERE id = v_caller_id
      AND is_active = TRUE;

    IF NOT FOUND OR v_caller_role IS NULL THEN
        RAISE EXCEPTION
            'Active user profile required';
    END IF;

    IF v_caller_role NOT IN (
        'super_admin'::public.app_role,
        'branch_admin'::public.app_role
    ) THEN
        RAISE EXCEPTION
            'Unauthorized: Only Super Admin and Branch Admin can resubmit orders';
    END IF;


    -- -------------------------------------------------------------------------
    -- C. FETCH AND LOCK ORDER
    -- -------------------------------------------------------------------------

    SELECT
        id,
        order_number,
        branch_id,
        status,
        week_start,
        notes
    INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'Order % not found',
            p_order_id;
    END IF;


    -- -------------------------------------------------------------------------
    -- D. BRANCH ISOLATION
    -- -------------------------------------------------------------------------

    IF v_caller_role = 'branch_admin'::public.app_role
       AND (
           v_caller_branch IS NULL
           OR v_caller_branch <> v_order.branch_id
       )
    THEN
        RAISE EXCEPTION
            'Branch isolation violation: Cannot resubmit an order for another branch';
    END IF;


    -- -------------------------------------------------------------------------
    -- E. ORDER STATUS VALIDATION
    -- -------------------------------------------------------------------------

    IF v_order.status NOT IN (
        'amendment_requested'::public.order_status,
        'draft'::public.order_status,
        'submitted'::public.order_status
    ) THEN
        RAISE EXCEPTION
            'Order cannot be resubmitted from status %',
            v_order.status;
    END IF;


    -- -------------------------------------------------------------------------
    -- F. PAYLOAD VALIDATION
    -- -------------------------------------------------------------------------

    IF p_items IS NULL THEN
        RAISE EXCEPTION
            'Resubmission payload cannot be NULL';
    END IF;

    IF pg_catalog.jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION
            'Resubmission items payload must be a JSON array';
    END IF;

    IF pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION
            'Resubmitted order must contain at least one item';
    END IF;


    -- -------------------------------------------------------------------------
    -- G. PRE-VALIDATION
    -- Validate every item before modifying existing order items.
    -- -------------------------------------------------------------------------

    FOR v_item IN
        SELECT item.value
        FROM pg_catalog.jsonb_array_elements(p_items) AS item(value)
    LOOP

        -- Every item must be a JSON object.
        IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION
                'Invalid order item: Each item must be a JSON object';
        END IF;


        -- Validate product UUID.
        IF (v_item ->> 'product_id') IS NULL
           OR (v_item ->> 'product_id') !~*
              '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN
            RAISE EXCEPTION
                'Invalid product identifier: %',
                COALESCE(v_item ->> 'product_id', 'NULL');
        END IF;

        v_product_id := (v_item ->> 'product_id')::UUID;


        -- Reject duplicate product IDs.
        IF v_product_id = ANY(v_seen_products) THEN
            RAISE EXCEPTION
                'Duplicate product % detected in resubmission payload',
                v_product_id;
        END IF;

        v_seen_products :=
            pg_catalog.array_append(v_seen_products, v_product_id);


        -- Validate numeric quantity.
        IF (v_item ->> 'quantity') IS NULL
           OR (v_item ->> 'quantity') !~ '^-?[0-9]+(\.[0-9]+)?$'
        THEN
            RAISE EXCEPTION
                'Invalid quantity for product %: Numeric quantity required',
                v_product_id;
        END IF;

        v_req_qty := (v_item ->> 'quantity')::NUMERIC;


        -- Quantity must be positive.
        IF v_req_qty IS NULL OR v_req_qty <= 0 THEN
            RAISE EXCEPTION
                'Invalid quantity for product %: Quantity must be greater than zero',
                v_product_id;
        END IF;


        -- Crate quantity must be an integer.
        IF v_req_qty <> pg_catalog.trunc(v_req_qty) THEN
            RAISE EXCEPTION
                'Invalid quantity for product %: Crate quantity must be an integer',
                v_product_id;
        END IF;


        -- Fetch and lock product.
        SELECT
            id,
            sku,
            name,
            selling_price,
            is_active
        INTO v_prod
        FROM public.products
        WHERE id = v_product_id
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION
                'Product % does not exist',
                v_product_id;
        END IF;


        -- Reject inactive products.
        IF v_prod.is_active IS DISTINCT FROM TRUE THEN
            RAISE EXCEPTION
                'Product % (%) is inactive and cannot be ordered',
                v_prod.name,
                v_product_id;
        END IF;


        -- Reject missing or negative prices.
        IF v_prod.selling_price IS NULL
           OR v_prod.selling_price < 0
        THEN
            RAISE EXCEPTION
                'Product % (%) has no valid selling price',
                v_prod.name,
                v_product_id;
        END IF;


        v_valid_item_count := v_valid_item_count + 1;

    END LOOP;


    IF v_valid_item_count = 0 THEN
        RAISE EXCEPTION
            'Resubmitted order must contain at least one valid item';
    END IF;


    -- -------------------------------------------------------------------------
    -- H. MUTATION PHASE
    -- Reached only after every item passes validation.
    -- -------------------------------------------------------------------------

    DELETE FROM public.order_items
    WHERE order_id = p_order_id;


    -- Insert validated items using locked product prices.
    FOR v_item IN
        SELECT item.value
        FROM pg_catalog.jsonb_array_elements(p_items) AS item(value)
    LOOP

        v_product_id := (v_item ->> 'product_id')::UUID;
        v_req_qty := (v_item ->> 'quantity')::NUMERIC;

        -- Explicit product price lookup with row locking.
        -- IMPORTANT: FOR SHARE belongs to this SELECT statement.
        SELECT selling_price
        INTO v_unit_price
        FROM public.products
        WHERE id = v_product_id
        FOR SHARE;

        IF NOT FOUND OR v_unit_price IS NULL OR v_unit_price < 0 THEN
            RAISE EXCEPTION
                'Product % no longer has a valid selling price',
                v_product_id;
        END IF;

        INSERT INTO public.order_items (
            order_id,
            product_id,
            requested_quantity,
            approved_quantity,
            unit_price
        )
        VALUES (
            p_order_id,
            v_product_id,
            v_req_qty,
            0,
            v_unit_price
        );

    END LOOP;


    -- -------------------------------------------------------------------------
    -- I. UPDATE ORDER AND RESET APPROVAL
    -- -------------------------------------------------------------------------

    UPDATE public.orders
    SET
        status = 'submitted'::public.order_status,
        submitted_at = pg_catalog.now(),
        approved_at = NULL,
        approved_by = NULL,
        week_start = COALESCE(p_week_start, v_order.week_start),
        notes = COALESCE(p_notes, v_order.notes),
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;


    -- -------------------------------------------------------------------------
    -- J. AUDIT LOG
    -- -------------------------------------------------------------------------

    INSERT INTO public.audit_logs (
        actor_id,
        action,
        entity_type,
        entity_id,
        details
    )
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


    -- -------------------------------------------------------------------------
    -- K. SUCCESS RESPONSE
    -- -------------------------------------------------------------------------

    RETURN pg_catalog.jsonb_build_object(
        'success', TRUE,
        'order_id', p_order_id,
        'order_number', v_order.order_number
    );

END;

$function$;


-- =============================================================================
-- 7. RPC EXECUTION PRIVILEGES
-- =============================================================================

REVOKE ALL ON FUNCTION
    public.rpc_resubmit_order(UUID, DATE, TEXT, JSONB)
FROM
    PUBLIC,
    anon,
    service_role;

GRANT EXECUTE ON FUNCTION
    public.rpc_resubmit_order(UUID, DATE, TEXT, JSONB)
TO authenticated;


-- =============================================================================
-- 8. COMMIT
-- =============================================================================

COMMIT;


-- =============================================================================
-- END OF MIGRATION 16
-- =============================================================================

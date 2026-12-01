-- ==============================================================================
-- IceSpot Parlour Management System
-- Forward Migration: Per-Branch Product Assignments
-- File: supabase/migrations/20261201000000_add_branch_product_assignments.sql
--
-- PURPOSE:
-- 1. Introduces public.branch_products so Super Admin can control which products
--    each branch is permitted to order, independent of the global products.is_active flag.
-- 2. Backfills assignments (is_assigned = true) for all existing branches and
--    currently active products to preserve existing ordering behavior during rollout.
-- 3. Updates rpc_create_order and rpc_resubmit_order to enforce both branch
--    active status (branches.is_active = true), global product active status
--    (products.is_active = true), and per-branch assignment (branch_products.is_assigned = true).
-- 4. Preserves all historical orders and order items when assignments change.
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- 1. CREATE public.branch_products TABLE & INDEXES
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.branch_products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
    is_assigned BOOLEAN NOT NULL DEFAULT true,
    assigned_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT branch_products_branch_product_unique UNIQUE (branch_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_branch_products_branch_id ON public.branch_products(branch_id);
CREATE INDEX IF NOT EXISTS idx_branch_products_product_id ON public.branch_products(product_id);

DROP TRIGGER IF EXISTS branch_products_set_updated_at ON public.branch_products;
CREATE TRIGGER branch_products_set_updated_at
    BEFORE UPDATE ON public.branch_products
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ==============================================================================
-- 2. RLS & LEAST-PRIVILEGE GRANTS
-- ==============================================================================

ALTER TABLE public.branch_products ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.branch_products FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.branch_products TO authenticated;

DROP POLICY IF EXISTS "branch_products_select_policy" ON public.branch_products;
CREATE POLICY "branch_products_select_policy" ON public.branch_products
    FOR SELECT TO authenticated
    USING (
        public.is_super_admin()
        OR branch_id = public.current_branch_id()
    );

DROP POLICY IF EXISTS "branch_products_super_admin_manage" ON public.branch_products;
CREATE POLICY "branch_products_super_admin_manage" ON public.branch_products
    FOR ALL TO authenticated
    USING (public.is_super_admin())
    WITH CHECK (public.is_super_admin());

-- ==============================================================================
-- 3. ROLLOUT BACKFILL (PRESERVE EXISTING ORDERING BEHAVIOR)
-- ==============================================================================

INSERT INTO public.branch_products (branch_id, product_id, is_assigned)
SELECT b.id, p.id, true
FROM public.branches b
CROSS JOIN public.products p
WHERE p.is_active = true
ON CONFLICT (branch_id, product_id) DO NOTHING;

-- ==============================================================================
-- 4. ENFORCE BRANCH PRODUCT ASSIGNMENTS IN rpc_create_order
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.rpc_create_order(
    p_branch_id UUID,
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
    v_new_order_id UUID;
    v_new_order_number BIGINT;
    v_item JSONB;
    v_product_id UUID;
    v_req_qty NUMERIC;
    v_unit_price NUMERIC;
    v_pending_order_id UUID;
    v_pending_order_num BIGINT;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required to create orders';
    END IF;

    SELECT role, branch_id INTO v_caller_role, v_caller_branch
    FROM public.profiles
    WHERE id = v_caller_id AND is_active = true;

    IF v_caller_role IS NULL THEN
        RAISE EXCEPTION 'Active administrator profile required';
    END IF;

    IF v_caller_role NOT IN ('super_admin'::public.app_role, 'branch_admin'::public.app_role) THEN
        RAISE EXCEPTION 'Unauthorized: Only super_admin or branch_admin can create orders';
    END IF;

    IF v_caller_role = 'branch_admin'::public.app_role AND (v_caller_branch IS NULL OR v_caller_branch <> p_branch_id) THEN
        RAISE EXCEPTION 'Branch isolation violation: Branch admin can only place orders for their assigned branch';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = p_branch_id AND is_active = true) THEN
        RAISE EXCEPTION 'Target branch % does not exist or is inactive', p_branch_id;
    END IF;

    -- Proactive Pending Order Check: Only one pending order allowed per branch
    SELECT id, order_number INTO v_pending_order_id, v_pending_order_num
    FROM public.orders
    WHERE branch_id = p_branch_id
      AND status IN ('submitted'::public.order_status, 'under_review'::public.order_status)
    LIMIT 1;

    IF v_pending_order_id IS NOT NULL THEN
        RAISE EXCEPTION 'A replenishment order (ORD-2026-%) is already pending review for this branch.', v_pending_order_num
            USING ERRCODE = '23505';
    END IF;

    IF p_items IS NULL OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Order must contain at least one product item';
    END IF;

    -- Insert Order
    v_new_order_number := pg_catalog.nextval('public.orders_order_number_seq'::pg_catalog.regclass);

    INSERT INTO public.orders (
        order_number,
        branch_id,
        week_start,
        status,
        notes,
        created_by,
        submitted_at
    ) VALUES (
        v_new_order_number,
        p_branch_id,
        p_week_start,
        'submitted'::public.order_status,
        p_notes,
        v_caller_id,
        pg_catalog.now()
    )
    RETURNING id INTO v_new_order_id;

    -- Validate and Insert Line Items
    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
    LOOP
        v_product_id := (v_item->>'product_id')::UUID;
        v_req_qty := (v_item->>'requested_quantity')::NUMERIC;
        v_unit_price := NULLIF(v_item->>'unit_price', '')::NUMERIC;

        IF v_product_id IS NULL THEN
            RAISE EXCEPTION 'Missing product_id in order items';
        END IF;

        IF v_req_qty IS NULL OR v_req_qty <= 0 THEN
            RAISE EXCEPTION 'Requested quantity must be positive for product %', v_product_id;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = v_product_id AND is_active = true) THEN
            RAISE EXCEPTION 'Invalid or inactive product: %', v_product_id;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM public.branch_products bp
            WHERE bp.branch_id = p_branch_id
              AND bp.product_id = v_product_id
              AND bp.is_assigned = true
        ) THEN
            RAISE EXCEPTION 'Product % is not assigned to branch %', v_product_id, p_branch_id;
        END IF;

        INSERT INTO public.order_items (
            order_id,
            product_id,
            requested_quantity,
            approved_quantity,
            unit_price
        ) VALUES (
            v_new_order_id,
            v_product_id,
            v_req_qty,
            0,
            v_unit_price
        )
        ON CONFLICT (order_id, product_id) DO UPDATE SET
            requested_quantity = public.order_items.requested_quantity + EXCLUDED.requested_quantity,
            unit_price = COALESCE(EXCLUDED.unit_price, public.order_items.unit_price),
            updated_at = pg_catalog.now();
    END LOOP;

    -- Audit Log
    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (
        v_caller_id,
        'ORDER_CREATED',
        'order',
        v_new_order_id::TEXT,
        pg_catalog.jsonb_build_object(
            'order_number', v_new_order_number,
            'branch_id', p_branch_id,
            'item_count', pg_catalog.jsonb_array_length(p_items)
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'order_id', v_new_order_id,
        'order_number', v_new_order_number
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_create_order(UUID, DATE, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_create_order(UUID, DATE, TEXT, JSONB) TO authenticated;

-- ==============================================================================
-- 5. ENFORCE BRANCH STATUS & PRODUCT ASSIGNMENTS IN rpc_resubmit_order
-- ==============================================================================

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

    -- 5. Target Branch Active Check
    IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = v_order.branch_id AND is_active = TRUE) THEN
        RAISE EXCEPTION 'Target branch % does not exist or is inactive', v_order.branch_id;
    END IF;

    -- 6. Strict Status & Approval Check
    IF v_order.approved_at IS NOT NULL THEN
        RAISE EXCEPTION 'Order has already been approved and cannot be resubmitted or modified';
    END IF;

    IF v_order.status NOT IN ('amendment_requested'::public.order_status, 'draft'::public.order_status, 'submitted'::public.order_status) THEN
        RAISE EXCEPTION 'Order cannot be resubmitted from status %', v_order.status;
    END IF;

    -- 7. Payload Validation
    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) != 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Resubmission items payload must be a non-empty JSON array';
    END IF;

    -- 8. Pre-validation Phase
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

        IF NOT EXISTS (
            SELECT 1 FROM public.branch_products bp
            WHERE bp.branch_id = v_order.branch_id
              AND bp.product_id = v_product_id
              AND bp.is_assigned = TRUE
        ) THEN
            RAISE EXCEPTION 'Product % (%) is not assigned to this branch and cannot be ordered', v_prod.name, v_product_id;
        END IF;

        IF v_prod.selling_price IS NULL OR v_prod.selling_price < 0 THEN
            RAISE EXCEPTION 'Product % (%) has no valid selling price', v_prod.name, v_product_id;
        END IF;

        v_valid_item_count := v_valid_item_count + 1;
    END LOOP;

    -- 9. Mutation Phase: Replace items and reset approval metadata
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
            'order_number', v_order.order_number,
            'branch_id', v_order.branch_id,
            'previous_status', v_order.status,
            'new_status', 'submitted',
            'item_count', v_valid_item_count
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'order_id', p_order_id,
        'order_number', v_order.order_number,
        'status', 'submitted',
        'item_count', v_valid_item_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resubmit_order(UUID, DATE, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_resubmit_order(UUID, DATE, TEXT, JSONB) TO authenticated;

COMMIT;

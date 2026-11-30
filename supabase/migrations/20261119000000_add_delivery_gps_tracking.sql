-- ==============================================================================
-- Icespot — Migration: Live Delivery GPS Tracking
-- File: supabase/migrations/20261119000000_add_delivery_gps_tracking.sql
-- Target: icespot-dev Supabase project
--
-- PURPOSE:
-- 1. Creates public.dispatch_tracking table to store the single latest GPS coordinate
--    for each active delivery trip (strictly overwriting previous coordinates, no route history).
-- 2. Implements atomic RPC rpc_update_delivery_gps_location with strict server-side
--    validation of dispatch assignment, active trip status, and geographic coordinate bounds.
-- 3. Implements atomic RPC rpc_stop_delivery_gps_tracking to clean up tracking records upon trip completion.
-- 4. Enforces strict Row Level Security (RLS) guaranteeing that:
--    - Only Super Admin / Factory Admin and assigned Delivery Staff can read tracking data.
--    - Branch Admin is strictly forbidden from reading live GPS locations.
--    - Delivery Staff can only update their own assigned, active delivery trips.
-- 5. Enables Supabase Realtime publication for dispatch_tracking.
-- ==============================================================================

BEGIN;

-- 1. Create table public.dispatch_tracking
CREATE TABLE IF NOT EXISTS public.dispatch_tracking (
    dispatch_id UUID PRIMARY KEY REFERENCES public.dispatches(id) ON DELETE CASCADE,
    delivery_staff_id UUID NOT NULL REFERENCES public.profiles(id),
    latitude NUMERIC(10, 7) NOT NULL CHECK (latitude >= -90.0 AND latitude <= 90.0),
    longitude NUMERIC(10, 7) NOT NULL CHECK (longitude >= -180.0 AND longitude <= 180.0),
    accuracy NUMERIC(8, 2) CHECK (accuracy IS NULL OR accuracy >= 0),
    speed NUMERIC(8, 2) CHECK (speed IS NULL OR speed >= 0),
    heading NUMERIC(6, 2) CHECK (heading IS NULL OR (heading >= 0 AND heading <= 360)),
    is_active BOOLEAN NOT NULL DEFAULT true,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

-- 2. Indexes for efficient lookup
CREATE INDEX IF NOT EXISTS idx_dispatch_tracking_staff ON public.dispatch_tracking(delivery_staff_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_tracking_active ON public.dispatch_tracking(is_active, updated_at);

-- 3. Enable RLS
ALTER TABLE public.dispatch_tracking ENABLE ROW LEVEL SECURITY;

-- 4. RLS Policies
-- 4a. SELECT: Super Admin can read all active locations. Delivery Staff can read their own assigned dispatch location.
-- Branch Admin has NO access.
DROP POLICY IF EXISTS dispatch_tracking_select_policy ON public.dispatch_tracking;
CREATE POLICY dispatch_tracking_select_policy ON public.dispatch_tracking
    FOR SELECT
    TO authenticated
    USING (
        public.is_super_admin()
        OR (
            delivery_staff_id = auth.uid()
            AND public.current_app_role() = 'delivery_staff'::public.app_role
        )
    );

-- 4b. INSERT: Super Admin or assigned Delivery Staff for active dispatches only
DROP POLICY IF EXISTS dispatch_tracking_insert_policy ON public.dispatch_tracking;
CREATE POLICY dispatch_tracking_insert_policy ON public.dispatch_tracking
    FOR INSERT
    TO authenticated
    WITH CHECK (
        public.is_super_admin()
        OR (
            delivery_staff_id = auth.uid()
            AND public.current_app_role() = 'delivery_staff'::public.app_role
            AND EXISTS (
                SELECT 1 FROM public.dispatches d
                WHERE d.id = dispatch_id
                  AND d.delivery_staff_id = auth.uid()
                  AND d.status NOT IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status)
            )
        )
    );

-- 4c. UPDATE: Super Admin or assigned Delivery Staff for active dispatches only
DROP POLICY IF EXISTS dispatch_tracking_update_policy ON public.dispatch_tracking;
CREATE POLICY dispatch_tracking_update_policy ON public.dispatch_tracking
    FOR UPDATE
    TO authenticated
    USING (
        public.is_super_admin()
        OR (
            delivery_staff_id = auth.uid()
            AND public.current_app_role() = 'delivery_staff'::public.app_role
            AND EXISTS (
                SELECT 1 FROM public.dispatches d
                WHERE d.id = dispatch_id
                  AND d.delivery_staff_id = auth.uid()
                  AND d.status NOT IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status)
            )
        )
    )
    WITH CHECK (
        public.is_super_admin()
        OR (
            delivery_staff_id = auth.uid()
            AND public.current_app_role() = 'delivery_staff'::public.app_role
        )
    );

-- 4d. DELETE: Super Admin or assigned Delivery Staff
DROP POLICY IF EXISTS dispatch_tracking_delete_policy ON public.dispatch_tracking;
CREATE POLICY dispatch_tracking_delete_policy ON public.dispatch_tracking
    FOR DELETE
    TO authenticated
    USING (
        public.is_super_admin()
        OR (
            delivery_staff_id = auth.uid()
            AND public.current_app_role() = 'delivery_staff'::public.app_role
        )
    );

-- 5. RPC: rpc_update_delivery_gps_location
-- Safely upserts latest coordinates with strict server-side validation
CREATE OR REPLACE FUNCTION public.rpc_update_delivery_gps_location(
    p_dispatch_id UUID,
    p_latitude NUMERIC,
    p_longitude NUMERIC,
    p_accuracy NUMERIC DEFAULT NULL,
    p_speed NUMERIC DEFAULT NULL,
    p_heading NUMERIC DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_dispatch RECORD;
    v_is_super_admin BOOLEAN;
BEGIN
    -- 1. Authentication check
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: User not authenticated';
    END IF;

    v_is_super_admin := public.is_super_admin();

    -- 2. Validate coordinates range
    IF p_latitude IS NULL OR p_latitude < -90.0 OR p_latitude > 90.0 THEN
        RAISE EXCEPTION 'Invalid latitude value: % (must be between -90.0 and 90.0)', p_latitude;
    END IF;

    IF p_longitude IS NULL OR p_longitude < -180.0 OR p_longitude > 180.0 THEN
        RAISE EXCEPTION 'Invalid longitude value: % (must be between -180.0 and 180.0)', p_longitude;
    END IF;

    -- 3. Lock & validate dispatch existence and active status
    SELECT id, delivery_staff_id, status INTO v_dispatch
    FROM public.dispatches
    WHERE id = p_dispatch_id
    FOR SHARE;

    IF v_dispatch.id IS NULL THEN
        RAISE EXCEPTION 'Dispatch trip % not found', p_dispatch_id;
    END IF;

    -- 4. Authorization: Caller must be assigned delivery staff or Super Admin
    IF NOT (v_is_super_admin OR (v_dispatch.delivery_staff_id IS NOT NULL AND v_caller_id = v_dispatch.delivery_staff_id)) THEN
        RAISE EXCEPTION 'Unauthorized: Caller is not assigned to dispatch trip %', p_dispatch_id;
    END IF;

    -- 5. Active trip requirement: Completed, cancelled, or failed trips cannot receive GPS updates
    IF v_dispatch.status IN ('completed'::public.dispatch_status, 'cancelled'::public.dispatch_status, 'failed'::public.dispatch_status) THEN
        RAISE EXCEPTION 'Cannot update GPS location for inactive dispatch (current status: %)', v_dispatch.status;
    END IF;

    -- 6. Upsert the single latest tracking record (overwrites previous coordinates)
    INSERT INTO public.dispatch_tracking (
        dispatch_id,
        delivery_staff_id,
        latitude,
        longitude,
        accuracy,
        speed,
        heading,
        is_active,
        recorded_at,
        updated_at
    ) VALUES (
        p_dispatch_id,
        COALESCE(v_dispatch.delivery_staff_id, v_caller_id),
        p_latitude,
        p_longitude,
        p_accuracy,
        p_speed,
        p_heading,
        true,
        pg_catalog.now(),
        pg_catalog.now()
    )
    ON CONFLICT (dispatch_id) DO UPDATE SET
        latitude = EXCLUDED.latitude,
        longitude = EXCLUDED.longitude,
        accuracy = EXCLUDED.accuracy,
        speed = EXCLUDED.speed,
        heading = EXCLUDED.heading,
        is_active = true,
        recorded_at = EXCLUDED.recorded_at,
        updated_at = EXCLUDED.updated_at;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', p_dispatch_id,
        'recorded_at', pg_catalog.now()
    );
END;
$$;

-- 6. RPC: rpc_stop_delivery_gps_tracking
CREATE OR REPLACE FUNCTION public.rpc_stop_delivery_gps_tracking(
    p_dispatch_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_dispatch RECORD;
    v_is_super_admin BOOLEAN;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: User not authenticated';
    END IF;

    v_is_super_admin := public.is_super_admin();

    SELECT id, delivery_staff_id INTO v_dispatch
    FROM public.dispatches
    WHERE id = p_dispatch_id;

    IF v_dispatch.id IS NULL THEN
        RAISE EXCEPTION 'Dispatch trip % not found', p_dispatch_id;
    END IF;

    IF NOT (v_is_super_admin OR (v_dispatch.delivery_staff_id IS NOT NULL AND v_caller_id = v_dispatch.delivery_staff_id)) THEN
        RAISE EXCEPTION 'Unauthorized: Caller is not assigned to dispatch trip %', p_dispatch_id;
    END IF;

    -- Delete the tracking record upon stop/completion to ensure no historical trails are retained
    DELETE FROM public.dispatch_tracking
    WHERE dispatch_id = p_dispatch_id;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'dispatch_id', p_dispatch_id,
        'stopped_at', pg_catalog.now()
    );
END;
$$;

-- 7. Grant Privileges
REVOKE ALL ON TABLE public.dispatch_tracking FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.dispatch_tracking TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_update_delivery_gps_location(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_delivery_gps_location(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_stop_delivery_gps_tracking(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_stop_delivery_gps_tracking(UUID) TO authenticated;

-- 8. Enable Realtime publication
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'dispatch_tracking'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.dispatch_tracking;
        END IF;
    END IF;
END $$;

COMMIT;

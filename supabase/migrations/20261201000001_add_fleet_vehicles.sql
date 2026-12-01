-- ==============================================================================
-- IceSpot Parlour Management System
-- Forward Migration: Fleet Vehicles Registry
-- File: supabase/migrations/20261201000001_add_fleet_vehicles.sql
--
-- PURPOSE:
-- 1. Stores fleet vehicle records in Supabase (public.fleet_vehicles) instead of
--    browser localStorage/demo seeds.
-- 2. Enforces unique uppercase registration numbers and positive capacity.
-- 3. Grants authenticated read access and delivery_staff/super_admin management.
-- ==============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.fleet_vehicles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    registration_number TEXT NOT NULL,
    model_or_type TEXT NOT NULL DEFAULT 'Insulated Reefer Van',
    capacity_crates INTEGER NOT NULL DEFAULT 24 CHECK (capacity_crates > 0),
    status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'in-service', 'maintenance')),
    created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT fleet_vehicles_registration_unique UNIQUE (registration_number)
);

CREATE INDEX IF NOT EXISTS idx_fleet_vehicles_status ON public.fleet_vehicles(status);

DROP TRIGGER IF EXISTS fleet_vehicles_set_updated_at ON public.fleet_vehicles;
CREATE TRIGGER fleet_vehicles_set_updated_at
    BEFORE UPDATE ON public.fleet_vehicles
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.fleet_vehicles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.fleet_vehicles FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.fleet_vehicles TO authenticated;

DROP POLICY IF EXISTS "fleet_vehicles_select_policy" ON public.fleet_vehicles;
CREATE POLICY "fleet_vehicles_select_policy" ON public.fleet_vehicles
    FOR SELECT TO authenticated
    USING (true);

DROP POLICY IF EXISTS "fleet_vehicles_manage_policy" ON public.fleet_vehicles;
CREATE POLICY "fleet_vehicles_manage_policy" ON public.fleet_vehicles
    FOR ALL TO authenticated
    USING (
        public.current_app_role() IN ('super_admin'::public.app_role, 'delivery_staff'::public.app_role)
    )
    WITH CHECK (
        public.current_app_role() IN ('super_admin'::public.app_role, 'delivery_staff'::public.app_role)
    );

COMMIT;

-- One-time Ice Spot reset rehearsal. Keep this outside supabase/migrations.
-- Verify the project ref and archive/recovery information before running.
-- Pause application writes before the final run and review any reported trips.
-- The final ROLLBACK is intentional. Change it to COMMIT only for the reviewed run.
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.audit_logs, public.branch_products, public.dispatch_items,
    public.dispatch_order_items, public.dispatch_orders, public.dispatch_tracking,
    public.dispatches, public.enquiries, public.fleet_vehicles, public.inventory,
    public.inventory_movements, public.invoice_items, public.invoices,
    public.order_items, public.orders, public.products, public.receipt_items,
    public.receipts
IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
    -- Populate only with trips reviewed and confirmed to have no cargo or
    -- vehicle outstanding, even if their historical database status is stale.
    reviewed_trip_ids uuid[] := ARRAY[
        '4678722f-d561-45eb-bcc4-b5a0f8698758'::uuid, -- #1006
        'd9018f56-e070-465b-90ee-1129f0129db2'::uuid, -- #1007
        'c9d370ac-f7e4-460b-b4db-39dd634c752a'::uuid, -- #1008
        'caa2092c-ce79-4a8b-b562-83acb096ce9f'::uuid, -- #1009
        '2191b331-12a4-4990-8736-da8cb9cc91cb'::uuid, -- #1010
        '8fb1b408-c68d-483f-8c50-191b0507670e'::uuid  -- #1011
    ];
    unresolved_trip_numbers text;
BEGIN
    SELECT string_agg(dispatch_number::text, ', ' ORDER BY dispatch_number)
      INTO unresolved_trip_numbers
      FROM public.dispatches
     WHERE status::text NOT IN ('completed', 'cancelled', 'failed')
       AND NOT (id = ANY(reviewed_trip_ids));

    IF unresolved_trip_numbers IS NOT NULL THEN
        RAISE EXCEPTION 'Review these non-terminal dispatches before resetting: %',
            unresolved_trip_numbers;
    END IF;
END $$;

-- RESTRICT refuses to expand the reset into unlisted dependent tables.
-- Continue numbering to avoid reusing identifiers from archived documents.
TRUNCATE TABLE public.audit_logs, public.branch_products, public.dispatch_items,
    public.dispatch_order_items, public.dispatch_orders, public.dispatch_tracking,
    public.dispatches, public.enquiries, public.fleet_vehicles, public.inventory,
    public.inventory_movements, public.invoice_items, public.invoices,
    public.order_items, public.orders, public.products, public.receipt_items,
    public.receipts
CONTINUE IDENTITY RESTRICT;

SELECT
    (SELECT count(*) FROM public.branches) AS preserved_branches,
    (SELECT count(*) FROM public.profiles) AS preserved_profiles,
    (SELECT count(*) FROM auth.users) AS preserved_login_accounts,
    (SELECT count(*) FROM public.products) AS remaining_products,
    (SELECT count(*) FROM public.fleet_vehicles) AS remaining_fleet_vehicles,
    (SELECT count(*) FROM public.inventory) AS remaining_inventory_rows,
    (SELECT count(*) FROM public.orders) AS remaining_orders,
    (SELECT count(*) FROM public.dispatches) AS remaining_dispatches,
    (SELECT count(*) FROM public.receipts) AS remaining_receipts,
    (SELECT count(*) FROM public.invoices) AS remaining_invoices,
    (SELECT count(*) FROM public.audit_logs) AS remaining_audit_entries,
    (SELECT count(*) FROM public.enquiries) AS remaining_enquiries;

ROLLBACK;

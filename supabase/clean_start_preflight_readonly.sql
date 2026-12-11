-- Run in the intended Ice Spot project's SQL Editor.
-- Collect counts and dependencies before approving a clean start.
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;

SELECT 'auth.users' AS relation, count(*) AS row_count FROM auth.users
UNION ALL SELECT 'public.profiles', count(*) FROM public.profiles
UNION ALL SELECT 'public.branches', count(*) FROM public.branches
UNION ALL SELECT 'public.branch_products', count(*) FROM public.branch_products
UNION ALL SELECT 'public.products', count(*) FROM public.products
UNION ALL SELECT 'public.inventory', count(*) FROM public.inventory
UNION ALL SELECT 'public.inventory_movements', count(*) FROM public.inventory_movements
UNION ALL SELECT 'public.orders', count(*) FROM public.orders
UNION ALL SELECT 'public.order_items', count(*) FROM public.order_items
UNION ALL SELECT 'public.dispatches', count(*) FROM public.dispatches
UNION ALL SELECT 'public.dispatch_items', count(*) FROM public.dispatch_items
UNION ALL SELECT 'public.dispatch_orders', count(*) FROM public.dispatch_orders
UNION ALL SELECT 'public.dispatch_order_items', count(*) FROM public.dispatch_order_items
UNION ALL SELECT 'public.dispatch_tracking', count(*) FROM public.dispatch_tracking
UNION ALL SELECT 'public.receipts', count(*) FROM public.receipts
UNION ALL SELECT 'public.receipt_items', count(*) FROM public.receipt_items
UNION ALL SELECT 'public.invoices', count(*) FROM public.invoices
UNION ALL SELECT 'public.invoice_items', count(*) FROM public.invoice_items
UNION ALL SELECT 'public.enquiries', count(*) FROM public.enquiries
UNION ALL SELECT 'public.fleet_vehicles', count(*) FROM public.fleet_vehicles
UNION ALL SELECT 'public.audit_logs', count(*) FROM public.audit_logs
ORDER BY relation;

SELECT status, count(*) AS dispatch_count
FROM public.dispatches
GROUP BY status
ORDER BY status;

SELECT
    CASE WHEN branch_id IS NULL THEN 'factory' ELSE 'branch' END AS stock_location,
    count(*) AS inventory_rows,
    count(*) FILTER (WHERE quantity <> 0) AS rows_with_stock,
    count(*) FILTER (WHERE reserved_quantity <> 0) AS rows_with_reservations
FROM public.inventory
GROUP BY 1
ORDER BY 1;

SELECT child_ns.nspname AS child_schema, child.relname AS child_table,
       parent_ns.nspname AS parent_schema, parent.relname AS parent_table,
       pg_catalog.pg_get_constraintdef(fk.oid) AS definition
FROM pg_catalog.pg_constraint AS fk
JOIN pg_catalog.pg_class AS child ON child.oid = fk.conrelid
JOIN pg_catalog.pg_namespace AS child_ns ON child_ns.oid = child.relnamespace
JOIN pg_catalog.pg_class AS parent ON parent.oid = fk.confrelid
JOIN pg_catalog.pg_namespace AS parent_ns ON parent_ns.oid = parent.relnamespace
WHERE fk.contype = 'f'
  AND (child_ns.nspname = 'public' OR parent_ns.nspname = 'public')
ORDER BY child_schema, child_table, parent_schema, parent_table, fk.conname;

ROLLBACK;

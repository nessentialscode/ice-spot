-- Import factory products and their opening inventory as one transaction.
BEGIN;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS category text,
  ADD COLUMN IF NOT EXISTS low_stock_alert integer CHECK (low_stock_alert >= 0);

CREATE OR REPLACE FUNCTION public.rpc_import_factory_products(p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row record;
  v_product_id uuid;
  v_existing_sku text;
  v_display_order integer;
  v_count integer := 0;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_super_admin(), false) THEN
    RAISE EXCEPTION 'Super Admin privileges required to import inventory.' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Expected a product list.' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_array_length(p_rows) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Import between 1 and 200 products.' USING ERRCODE = '22023';
  END IF;

  -- Serialize catalogue writes so the duplicate check and display order cannot race.
  LOCK TABLE public.products IN SHARE ROW EXCLUSIVE MODE;
  SELECT COALESCE(MAX(display_order), 0) INTO v_display_order FROM public.products;

  FOR v_row IN
    SELECT *
    FROM ROWS FROM (pg_catalog.jsonb_to_recordset(p_rows) AS (
      name text, sku text, category text, packaging text, price numeric,
      units_per_crate integer, stock integer, low_alert integer
    )) WITH ORDINALITY AS incoming
    ORDER BY ordinality
  LOOP
    IF COALESCE(pg_catalog.length(pg_catalog.btrim(v_row.name)), 0) NOT BETWEEN 1 AND 160
       OR COALESCE(pg_catalog.length(pg_catalog.btrim(v_row.sku)), 0) NOT BETWEEN 1 AND 80
       OR COALESCE(pg_catalog.length(pg_catalog.btrim(v_row.category)), 0) NOT BETWEEN 1 AND 160
       OR COALESCE(pg_catalog.length(pg_catalog.btrim(v_row.packaging)), 0) NOT BETWEEN 1 AND 160
       OR v_row.packaging ~* '\mbox of (12|24) sticks\M'
       OR v_row.price IS NULL OR v_row.price NOT BETWEEN 0.01 AND 99999999.99
       OR v_row.price <> pg_catalog.round(v_row.price, 2)
       OR v_row.units_per_crate IS DISTINCT FROM 10
       OR v_row.stock IS NULL OR v_row.stock < 0
       OR v_row.low_alert IS NULL OR v_row.low_alert < 0
    THEN
      RAISE EXCEPTION 'Invalid product details in import entry %.', v_row.ordinality USING ERRCODE = '22023';
    END IF;

    SELECT p.sku INTO v_existing_sku FROM public.products AS p
    WHERE pg_catalog.lower(pg_catalog.btrim(p.sku)) = pg_catalog.lower(pg_catalog.btrim(v_row.sku))
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'SKU "%" already exists or is repeated. Nothing was imported.', v_existing_sku USING ERRCODE = '23505';
    END IF;

    v_display_order := v_display_order + 1;
    INSERT INTO public.products (sku, name, category, unit, selling_price, low_stock_alert, display_order, is_active)
    VALUES (pg_catalog.btrim(v_row.sku), pg_catalog.btrim(v_row.name), pg_catalog.btrim(v_row.category),
            pg_catalog.btrim(v_row.packaging), v_row.price, v_row.low_alert, v_display_order, true)
    RETURNING id INTO v_product_id;

    IF v_row.stock > 0 THEN
      PERFORM public.rpc_adjust_inventory(v_product_id, NULL::uuid, v_row.stock::numeric / 10, 'Excel inventory import');
    ELSE
      INSERT INTO public.inventory (product_id, branch_id, quantity, reserved_quantity)
      VALUES (v_product_id, NULL, 0, 0);
    END IF;
    v_count := v_count + 1;
  END LOOP;

  INSERT INTO public.audit_logs (actor_id, action, entity_type, details)
  VALUES (auth.uid(), 'FACTORY_PRODUCTS_IMPORTED', 'product',
          pg_catalog.jsonb_build_object('count', v_count));
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_import_factory_products(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_import_factory_products(jsonb) TO authenticated;
COMMIT;

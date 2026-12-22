INSERT INTO storage.buckets (id, name, public)
VALUES ('exports', 'exports', false)
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.get_export_data(p_product_ids jsonb, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_ids bigint[];
  v_distinct int;
  v_owned int;
  v_items jsonb;
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    IF p_product_ids IS NULL OR jsonb_typeof(p_product_ids) <> 'array'
       OR jsonb_array_length(p_product_ids) > 500
       OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(p_product_ids) e
         WHERE jsonb_typeof(e) <> 'number'
            OR (e #>> '{}')::numeric <> trunc((e #>> '{}')::numeric)
            OR (e #>> '{}')::numeric < 1
            OR (e #>> '{}')::numeric > 9223372036854775807
       ) THEN
      PERFORM public.log_error('FLOW_6', 'VALIDATION_ERROR', 'get_export_data: invalid product_ids', NULL);
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields',
        jsonb_build_array(jsonb_build_object('field', 'product_ids',
          'message', 'Must be an array of up to 500 positive integers')));
    END IF;

    IF jsonb_array_length(p_product_ids) = 0 THEN
      PERFORM public.log_error('FLOW_6', 'EXPORT_EMPTY', 'get_export_data: no products selected', NULL);
      RETURN jsonb_build_object('ok', false, 'code', 'EXPORT_EMPTY');
    END IF;

    SELECT array_agg(d.id ORDER BY d.first_pos) INTO v_ids
    FROM (
      SELECT (e.value #>> '{}')::numeric::bigint AS id, min(e.ordinality) AS first_pos
      FROM jsonb_array_elements(p_product_ids) WITH ORDINALITY AS e(value, ordinality)
      GROUP BY 1
    ) d;

    v_distinct := coalesce(array_length(v_ids, 1), 0);
    SELECT count(*) INTO v_owned FROM public.products pr
    WHERE pr.product_id = ANY (v_ids) AND pr.user_id = v_uid;

    IF v_owned <> v_distinct THEN
      PERFORM public.log_error('FLOW_6', 'PRODUCT_NOT_FOUND', 'get_export_data: product not found', NULL);
      RETURN jsonb_build_object('ok', false, 'code', 'PRODUCT_NOT_FOUND');
    END IF;

    SELECT jsonb_agg(jsonb_build_object(
      'product_id', pr.product_id,
      'brand', pr.brand,
      'model', pr.model,
      'serial_number', pr.serial_number,
      'store_name', pr.store_name,
      'purchase_date', to_char(pr.purchase_date, 'YYYY-MM-DD'),
      'receipt_path', pr.receipt_path,
      'warranties', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'type', w.type,
          'period_months', w.period_months,
          'expiry_date', to_char(w.expiry_date, 'YYYY-MM-DD'),
          'state', CASE WHEN public.remaining_days(w.expiry_date, p_now) >= 0 THEN 'active' ELSE 'expired' END,
          'terms', w.terms
        ) ORDER BY w.type)
        FROM public.warranty_records w WHERE w.product_id = pr.product_id
      ), '[]'::jsonb),
      'repairs', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'repair_date', to_char(r.repair_date, 'YYYY-MM-DD'),
          'description', r.description,
          'cost', r.cost,
          'service_center', r.service_center
        ) ORDER BY r.repair_date, r.repair_id)
        FROM public.repair_history r WHERE r.product_id = pr.product_id
      ), '[]'::jsonb)
    ) ORDER BY o.pos)
    INTO v_items
    FROM unnest(v_ids) WITH ORDINALITY AS o(id, pos)
    JOIN public.products pr ON pr.product_id = o.id AND pr.user_id = v_uid;

    RETURN jsonb_build_object('ok', true, 'items', v_items);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_6', 'EXPORT_GENERATION_FAILED', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'EXPORT_GENERATION_FAILED');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_export_data(jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_export_data(jsonb, timestamptz) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.unreferenced_receipt_paths(p_paths text[])
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(p.path), ARRAY[]::text[])
  FROM (SELECT DISTINCT unnest(coalesce(p_paths, ARRAY[]::text[])) AS path) p
  WHERE NOT EXISTS (SELECT 1 FROM public.products pr WHERE pr.receipt_path = p.path)
    AND NOT EXISTS (SELECT 1 FROM public.ocr_drafts d WHERE d.raw_image_path = p.path);
$$;

REVOKE EXECUTE ON FUNCTION public.unreferenced_receipt_paths(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unreferenced_receipt_paths(text[]) TO service_role;

SELECT cron.schedule('purge-exports-hourly', '0 * * * *', $cmd$SELECT public.invoke_edge_function('purge-exports')$cmd$);

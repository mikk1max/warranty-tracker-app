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

CREATE OR REPLACE FUNCTION public.is_valid_user_path(p_path text, p_uid uuid)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_path IS NOT NULL AND p_uid IS NOT NULL
    AND p_path LIKE p_uid::text || '/%'
    AND p_path !~ '(^|/)(\.|\.\.)?(/|$)';
$$;

ALTER TABLE public.products ADD CONSTRAINT products_receipt_path_user_folder
  CHECK (public.is_valid_user_path(receipt_path, user_id));
ALTER TABLE public.ocr_drafts ADD CONSTRAINT ocr_drafts_raw_image_path_user_folder
  CHECK (public.is_valid_user_path(raw_image_path, user_id));

CREATE OR REPLACE FUNCTION public.create_ocr_draft(p_raw_image_path text, p_extracted_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_id bigint;
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    IF p_raw_image_path IS NULL OR NOT public.is_valid_user_path(p_raw_image_path, v_uid) THEN
      PERFORM public.log_error('FLOW_2', 'IMAGE_INVALID', 'create_ocr_draft: path outside user folder', NULL);
      RETURN jsonb_build_object('ok', false, 'code', 'IMAGE_INVALID');
    END IF;

    INSERT INTO public.ocr_drafts (user_id, raw_image_path, extracted_data)
    VALUES (v_uid, p_raw_image_path,
      CASE WHEN p_extracted_data IS NULL OR jsonb_typeof(p_extracted_data) <> 'object'
           THEN '{}'::jsonb ELSE p_extracted_data END)
    RETURNING draft_id INTO v_id;

    RETURN jsonb_build_object('ok', true, 'draft_id', v_id);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_2', 'DB_ERROR', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'DB_ERROR');
  END;
END;
$$;

CREATE OR REPLACE FUNCTION public.register_product(p jsonb, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_fields jsonb := '[]'::jsonb;
  v_brand text;
  v_model text;
  v_serial text;
  v_store text;
  v_date_text text;
  v_date date;
  v_today date;
  v_path text;
  v_has_path boolean := false;
  v_has_draft boolean;
  v_draft_id bigint;
  v_draft_path text;
  v_product_id bigint;
  v_comm_months int;
  v_comm_terms text;
  v_has_comm boolean := false;
  v_warranties jsonb;
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
      p := '{}'::jsonb;
    END IF;
    v_today := (p_now AT TIME ZONE 'UTC')::date;

    IF jsonb_typeof(p -> 'brand') = 'string' THEN
      v_brand := regexp_replace(p ->> 'brand', '^\s+|\s+$', '', 'g');
    END IF;
    IF v_brand IS NULL OR v_brand = '' OR char_length(v_brand) > 255 THEN
      v_fields := v_fields || jsonb_build_object('field', 'brand', 'message', 'Brand is required (max 255 characters)');
    END IF;
    IF jsonb_typeof(p -> 'model') = 'string' THEN
      v_model := regexp_replace(p ->> 'model', '^\s+|\s+$', '', 'g');
    END IF;
    IF v_model IS NULL OR v_model = '' OR char_length(v_model) > 255 THEN
      v_fields := v_fields || jsonb_build_object('field', 'model', 'message', 'Model is required (max 255 characters)');
    END IF;

    IF jsonb_typeof(p -> 'serial_number') = 'string' THEN
      v_serial := nullif(regexp_replace(p ->> 'serial_number', '^\s+|\s+$', '', 'g'), '');
    ELSIF jsonb_typeof(p -> 'serial_number') NOT IN ('null') AND p ? 'serial_number' THEN
      v_fields := v_fields || jsonb_build_object('field', 'serial_number', 'message', 'Serial number must be text');
    END IF;
    IF char_length(v_serial) > 255 THEN
      v_fields := v_fields || jsonb_build_object('field', 'serial_number', 'message', 'Serial number is too long (max 255 characters)');
    END IF;
    IF jsonb_typeof(p -> 'store_name') = 'string' THEN
      v_store := nullif(regexp_replace(p ->> 'store_name', '^\s+|\s+$', '', 'g'), '');
    ELSIF jsonb_typeof(p -> 'store_name') NOT IN ('null') AND p ? 'store_name' THEN
      v_fields := v_fields || jsonb_build_object('field', 'store_name', 'message', 'Store name must be text');
    END IF;
    IF char_length(v_store) > 255 THEN
      v_fields := v_fields || jsonb_build_object('field', 'store_name', 'message', 'Store name is too long (max 255 characters)');
    END IF;

    IF jsonb_typeof(p -> 'purchase_date') = 'string' THEN
      v_date_text := p ->> 'purchase_date';
      IF v_date_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        BEGIN
          v_date := v_date_text::date;
          IF to_char(v_date, 'YYYY-MM-DD') <> v_date_text THEN
            v_date := NULL;
          END IF;
        EXCEPTION WHEN OTHERS THEN
          v_date := NULL;
        END;
      END IF;
    END IF;
    IF v_date IS NULL THEN
      v_fields := v_fields || jsonb_build_object('field', 'purchase_date', 'message', 'Purchase date must be a valid date (YYYY-MM-DD)');
    ELSIF v_date > v_today + 1 OR v_date < (v_today - interval '240 months')::date THEN
      v_fields := v_fields || jsonb_build_object('field', 'purchase_date', 'message', 'Purchase date is out of the allowed range');
    END IF;

    IF p ? 'commercial_period_months' AND jsonb_typeof(p -> 'commercial_period_months') <> 'null' THEN
      IF jsonb_typeof(p -> 'commercial_period_months') = 'number'
         AND (p ->> 'commercial_period_months') ~ '^[0-9]+$'
         AND (p ->> 'commercial_period_months')::numeric BETWEEN 1 AND 120 THEN
        v_comm_months := (p ->> 'commercial_period_months')::int;
        v_has_comm := true;
      ELSE
        v_fields := v_fields || jsonb_build_object('field', 'commercial_period_months', 'message', 'Commercial warranty period must be a whole number of months (1-120)');
      END IF;
    END IF;
    IF p ? 'commercial_terms' AND jsonb_typeof(p -> 'commercial_terms') <> 'null' THEN
      IF jsonb_typeof(p -> 'commercial_terms') <> 'string' THEN
        v_fields := v_fields || jsonb_build_object('field', 'commercial_terms', 'message', 'Commercial terms must be text');
      ELSE
        v_comm_terms := p ->> 'commercial_terms';
        IF char_length(v_comm_terms) > 2000 THEN
          v_fields := v_fields || jsonb_build_object('field', 'commercial_terms', 'message', 'Commercial terms are too long (max 2000 characters)');
        ELSIF NOT (p ? 'commercial_period_months' AND jsonb_typeof(p -> 'commercial_period_months') <> 'null') THEN
          v_fields := v_fields || jsonb_build_object('field', 'commercial_terms', 'message', 'Commercial terms require a commercial warranty period');
        END IF;
      END IF;
    END IF;

    -- receipt: exactly one of receipt_path / draft_id
    IF jsonb_typeof(p -> 'receipt_path') = 'string' THEN
      v_path := p ->> 'receipt_path';
      v_has_path := v_path <> '';
    ELSIF p ? 'receipt_path' AND jsonb_typeof(p -> 'receipt_path') <> 'null' THEN
      v_has_path := true;
    END IF;
    v_has_draft := p ? 'draft_id' AND jsonb_typeof(p -> 'draft_id') <> 'null';
    IF v_has_path = v_has_draft THEN
      v_fields := v_fields || jsonb_build_object('field', 'receipt', 'message', 'Provide exactly one of receipt_path or draft_id');
    ELSIF v_has_path AND (v_path IS NULL OR NOT public.is_valid_user_path(v_path, v_uid)) THEN
      v_fields := v_fields || jsonb_build_object('field', 'receipt', 'message', 'Receipt path is invalid');
    ELSIF v_has_draft THEN
      IF jsonb_typeof(p -> 'draft_id') = 'number' AND (p ->> 'draft_id') ~ '^[0-9]{1,18}$' THEN
        v_draft_id := (p ->> 'draft_id')::bigint;
      ELSE
        v_fields := v_fields || jsonb_build_object('field', 'receipt', 'message', 'Draft id is invalid');
      END IF;
    END IF;

    IF jsonb_array_length(v_fields) > 0 THEN
      PERFORM public.log_error('FLOW_1', 'VALIDATION_ERROR', 'register_product validation failed',
        jsonb_build_object('fields', v_fields));
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
    END IF;

    IF v_has_draft THEN
      SELECT d.raw_image_path INTO v_draft_path FROM public.ocr_drafts d
      WHERE d.draft_id = v_draft_id AND d.user_id = v_uid AND d.status = 'pending'
      FOR UPDATE;
      IF NOT FOUND THEN
        PERFORM public.log_error('FLOW_1', 'DRAFT_NOT_FOUND', 'register_product: draft not found',
          jsonb_build_object('draft_id', v_draft_id));
        RETURN jsonb_build_object('ok', false, 'code', 'DRAFT_NOT_FOUND');
      END IF;
      v_path := v_draft_path;
    END IF;

    INSERT INTO public.products (user_id, brand, model, serial_number, store_name, purchase_date, receipt_path)
    VALUES (v_uid, v_brand, v_model, v_serial, v_store, v_date, v_path)
    RETURNING product_id INTO v_product_id;

    INSERT INTO public.warranty_records (product_id, type, period_months, expiry_date, terms)
    VALUES (v_product_id, 'statutory', 24, public.add_months_clamped(v_date, 24), NULL);
    IF v_has_comm THEN
      INSERT INTO public.warranty_records (product_id, type, period_months, expiry_date, terms)
      VALUES (v_product_id, 'commercial', v_comm_months, public.add_months_clamped(v_date, v_comm_months), v_comm_terms);
    END IF;

    IF v_has_draft THEN
      UPDATE public.ocr_drafts SET status = 'confirmed', product_id = v_product_id WHERE draft_id = v_draft_id;
    END IF;

    SELECT jsonb_agg(jsonb_build_object('type', w.type, 'period_months', w.period_months,
                                        'expiry_date', to_char(w.expiry_date, 'YYYY-MM-DD'))
                     ORDER BY w.type)
    INTO v_warranties
    FROM public.warranty_records w WHERE w.product_id = v_product_id;

    RETURN jsonb_build_object('ok', true, 'product_id', v_product_id, 'warranties', v_warranties);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_1', 'TRANSACTION_FAILED', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'TRANSACTION_FAILED');
  END;
END;
$$;

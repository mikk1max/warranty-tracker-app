CREATE OR REPLACE FUNCTION public.add_months_clamped(p_date date, p_months int)
RETURNS date
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT (p_date + pg_catalog.make_interval(months => p_months))::date;
$$;

CREATE OR REPLACE FUNCTION public.remaining_days(p_expiry date, p_now timestamptz)
RETURNS int
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT (p_expiry - ((p_now AT TIME ZONE 'UTC')::date))::int;
$$;

CREATE TABLE IF NOT EXISTS public.warranty_records (
  warranty_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id    bigint NOT NULL REFERENCES public.products (product_id) ON DELETE CASCADE,
  type          varchar(20) NOT NULL CHECK (type IN ('commercial', 'statutory')),
  period_months int NOT NULL CHECK (period_months BETWEEN 1 AND 120),
  expiry_date   date NOT NULL,
  terms         text NULL,
  UNIQUE (product_id, type),
  CHECK (type = 'commercial' OR (period_months = 24 AND terms IS NULL))
);

CREATE INDEX IF NOT EXISTS warranty_records_product_idx ON public.warranty_records (product_id);
CREATE INDEX IF NOT EXISTS warranty_records_expiry_idx ON public.warranty_records (expiry_date);

ALTER TABLE public.warranty_records ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS warranty_records_select_own ON public.warranty_records;
CREATE POLICY warranty_records_select_own ON public.warranty_records FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = warranty_records.product_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS warranty_records_insert_own ON public.warranty_records;
CREATE POLICY warranty_records_insert_own ON public.warranty_records FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = warranty_records.product_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS warranty_records_update_own ON public.warranty_records;
CREATE POLICY warranty_records_update_own ON public.warranty_records FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = warranty_records.product_id AND p.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = warranty_records.product_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS warranty_records_delete_own ON public.warranty_records;
CREATE POLICY warranty_records_delete_own ON public.warranty_records FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = warranty_records.product_id AND p.user_id = auth.uid()));

INSERT INTO public.warranty_records (product_id, type, period_months, expiry_date, terms)
SELECT p.product_id, 'statutory', 24, public.add_months_clamped(p.purchase_date, 24), NULL
FROM public.products p
WHERE NOT EXISTS (
  SELECT 1 FROM public.warranty_records w WHERE w.product_id = p.product_id AND w.type = 'statutory'
);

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

    -- brand, model (required)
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

    -- optional text fields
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

    -- purchase_date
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

    -- commercial warranty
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
    ELSIF v_has_path AND (v_path IS NULL OR left(v_path, char_length(v_uid::text) + 1) <> v_uid::text || '/') THEN
      v_fields := v_fields || jsonb_build_object('field', 'receipt', 'message', 'Receipt path is invalid');
    ELSIF v_has_draft THEN
      v_fields := v_fields || jsonb_build_object('field', 'receipt', 'message', 'Drafts are not supported yet');
    END IF;

    IF jsonb_array_length(v_fields) > 0 THEN
      PERFORM public.log_error('FLOW_1', 'VALIDATION_ERROR', 'register_product validation failed',
        jsonb_build_object('fields', v_fields));
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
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

REVOKE EXECUTE ON FUNCTION public.register_product(jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_product(jsonb, timestamptz) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_product(p_product_id bigint, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_row public.products%ROWTYPE;
  v_warranties jsonb;
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    SELECT * INTO v_row FROM public.products p
    WHERE p.product_id = p_product_id AND p.user_id = v_uid;
    IF NOT FOUND THEN
      PERFORM public.log_error('FLOW_3', 'PRODUCT_NOT_FOUND', 'get_product: product not found',
        jsonb_build_object('product_id', p_product_id));
      RETURN jsonb_build_object('ok', false, 'code', 'PRODUCT_NOT_FOUND');
    END IF;

    SELECT jsonb_agg(jsonb_build_object(
      'type', w.type,
      'period_months', w.period_months,
      'expiry_date', to_char(w.expiry_date, 'YYYY-MM-DD'),
      'remaining_days', public.remaining_days(w.expiry_date, p_now),
      'state', CASE WHEN public.remaining_days(w.expiry_date, p_now) >= 0 THEN 'active' ELSE 'expired' END,
      'terms', w.terms
    ) ORDER BY w.type)
    INTO v_warranties
    FROM public.warranty_records w WHERE w.product_id = v_row.product_id;

    IF v_warranties IS NULL THEN
      PERFORM public.log_error('FLOW_3', 'WARRANTY_NOT_FOUND', 'get_product: warranty not found',
        jsonb_build_object('product_id', p_product_id));
      RETURN jsonb_build_object('ok', false, 'code', 'WARRANTY_NOT_FOUND');
    END IF;

    RETURN jsonb_build_object('ok', true, 'product', jsonb_build_object(
      'product_id', v_row.product_id,
      'brand', v_row.brand,
      'model', v_row.model,
      'serial_number', v_row.serial_number,
      'store_name', v_row.store_name,
      'purchase_date', to_char(v_row.purchase_date, 'YYYY-MM-DD'),
      'created_at', to_char(v_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'receipt_path', v_row.receipt_path,
      'warranties', v_warranties
    ));
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_3', 'TRANSACTION_FAILED', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'TRANSACTION_FAILED');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_product(bigint, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_product(bigint, timestamptz) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.list_products(
  p_state text DEFAULT 'all',
  p_q text DEFAULT NULL,
  p_sort text DEFAULT 'nearest_expiry',
  p_now timestamptz DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_items jsonb;
  v_missing bigint;
  v_err text;
  v_state text := coalesce(p_state, 'all');
  v_sort text := coalesce(p_sort, 'nearest_expiry');
  v_q text := lower(btrim(coalesce(p_q, '')));
  v_fields jsonb := '[]'::jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    IF v_state NOT IN ('all', 'active', 'expiring_soon', 'expired') THEN
      v_fields := v_fields || jsonb_build_object('field', 'state', 'message', 'Unknown state');
    END IF;
    IF v_sort NOT IN ('nearest_expiry', 'purchase_date', 'brand') THEN
      v_fields := v_fields || jsonb_build_object('field', 'sort', 'message', 'Unknown sort');
    END IF;
    IF char_length(v_q) > 100 THEN
      v_fields := v_fields || jsonb_build_object('field', 'q', 'message', 'Query must be at most 100 characters');
    END IF;
    IF jsonb_array_length(v_fields) > 0 THEN
      PERFORM public.log_error('FLOW_3', 'VALIDATION_ERROR', 'list_products validation failed',
        jsonb_build_object('fields', v_fields));
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
    END IF;

    SELECT p.product_id INTO v_missing
    FROM public.products p
    WHERE p.user_id = v_uid
      AND NOT EXISTS (SELECT 1 FROM public.warranty_records w WHERE w.product_id = p.product_id)
    ORDER BY p.product_id
    LIMIT 1;
    IF FOUND THEN
      PERFORM public.log_error('FLOW_3', 'WARRANTY_NOT_FOUND', 'list_products: warranty not found',
        jsonb_build_object('product_id', v_missing));
      RETURN jsonb_build_object('ok', false, 'code', 'WARRANTY_NOT_FOUND');
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'product_id', s.product_id,
      'brand', s.brand,
      'model', s.model,
      'purchase_date', to_char(s.purchase_date, 'YYYY-MM-DD'),
      'nearest_expiry_date', to_char(s.nearest, 'YYYY-MM-DD'),
      'days_remaining', public.remaining_days(s.nearest, p_now),
      'badge', CASE
        WHEN public.remaining_days(s.nearest, p_now) < 0 THEN 'expired'
        WHEN public.remaining_days(s.nearest, p_now) <= 30 THEN 'expiring_soon'
        ELSE 'active' END
    ) ORDER BY
      CASE WHEN v_sort = 'nearest_expiry' THEN s.nearest END ASC,
      CASE WHEN v_sort = 'purchase_date' THEN s.purchase_date END DESC,
      CASE WHEN v_sort = 'brand' THEN lower(s.brand) END ASC,
      CASE WHEN v_sort = 'brand' THEN lower(s.model) END ASC,
      s.product_id ASC), '[]'::jsonb)
    INTO v_items
    FROM (
      SELECT p.product_id, p.brand, p.model, p.purchase_date,
        coalesce(
          (SELECT min(w.expiry_date) FROM public.warranty_records w
            WHERE w.product_id = p.product_id AND w.expiry_date >= (p_now AT TIME ZONE 'UTC')::date),
          (SELECT max(w.expiry_date) FROM public.warranty_records w WHERE w.product_id = p.product_id)
        ) AS nearest
      FROM public.products p
      WHERE p.user_id = v_uid
    ) s
    WHERE (v_q = '' OR strpos(lower(s.brand), v_q) > 0 OR strpos(lower(s.model), v_q) > 0)
      AND (v_state = 'all' OR v_state = CASE
        WHEN public.remaining_days(s.nearest, p_now) < 0 THEN 'expired'
        WHEN public.remaining_days(s.nearest, p_now) <= 30 THEN 'expiring_soon'
        ELSE 'active' END);

    RETURN jsonb_build_object('ok', true, 'items', v_items);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_3', 'TRANSACTION_FAILED', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'TRANSACTION_FAILED');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.list_products(text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_products(text, text, text, timestamptz) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.update_product(p_product_id bigint, p jsonb, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_fields jsonb := '[]'::jsonb;
  v_row public.products%ROWTYPE;
  v_key text;
  v_brand text;
  v_model text;
  v_serial text;
  v_store text;
  v_date date;
  v_date_text text;
  v_today date;
  v_period numeric;
  v_terms text;
  v_err text;
  v_period_given boolean;
  v_terms_given boolean;
  v_stat public.warranty_records%ROWTYPE;
  v_comm public.warranty_records%ROWTYPE;
  v_comm_found boolean;
  v_merged_period int;
  v_warranties jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    PERFORM public.lock_product(p_product_id);
    SELECT * INTO v_row FROM public.products x WHERE x.product_id = p_product_id;
    SELECT * INTO v_stat FROM public.warranty_records w WHERE w.product_id = p_product_id AND w.type = 'statutory';
    SELECT * INTO v_comm FROM public.warranty_records w WHERE w.product_id = p_product_id AND w.type = 'commercial';
    v_comm_found := v_comm.warranty_id IS NOT NULL;

    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
      p := '{}'::jsonb;
    END IF;
    v_today := (p_now AT TIME ZONE 'UTC')::date;

    FOR v_key IN SELECT jsonb_object_keys(p) LOOP
      IF v_key NOT IN ('brand', 'model', 'serial_number', 'store_name', 'purchase_date',
                       'commercial_period_months', 'commercial_terms') THEN
        v_fields := v_fields || jsonb_build_object('field', v_key, 'message', 'Field cannot be updated');
      END IF;
    END LOOP;

    v_brand := v_row.brand;
    IF p ? 'brand' THEN
      v_brand := CASE WHEN jsonb_typeof(p -> 'brand') = 'string'
        THEN regexp_replace(p ->> 'brand', '^\s+|\s+$', '', 'g') END;
      IF v_brand IS NULL OR v_brand = '' OR char_length(v_brand) > 255 THEN
        v_fields := v_fields || jsonb_build_object('field', 'brand', 'message', 'Brand is required (max 255 characters)');
      END IF;
    END IF;
    v_model := v_row.model;
    IF p ? 'model' THEN
      v_model := CASE WHEN jsonb_typeof(p -> 'model') = 'string'
        THEN regexp_replace(p ->> 'model', '^\s+|\s+$', '', 'g') END;
      IF v_model IS NULL OR v_model = '' OR char_length(v_model) > 255 THEN
        v_fields := v_fields || jsonb_build_object('field', 'model', 'message', 'Model is required (max 255 characters)');
      END IF;
    END IF;

    v_serial := v_row.serial_number;
    IF p ? 'serial_number' THEN
      IF jsonb_typeof(p -> 'serial_number') = 'string' THEN
        v_serial := nullif(regexp_replace(p ->> 'serial_number', '^\s+|\s+$', '', 'g'), '');
        IF char_length(v_serial) > 255 THEN
          v_fields := v_fields || jsonb_build_object('field', 'serial_number', 'message', 'Serial number is too long (max 255 characters)');
        END IF;
      ELSIF jsonb_typeof(p -> 'serial_number') = 'null' THEN
        v_serial := NULL;
      ELSE
        v_fields := v_fields || jsonb_build_object('field', 'serial_number', 'message', 'Serial number must be text');
      END IF;
    END IF;
    v_store := v_row.store_name;
    IF p ? 'store_name' THEN
      IF jsonb_typeof(p -> 'store_name') = 'string' THEN
        v_store := nullif(regexp_replace(p ->> 'store_name', '^\s+|\s+$', '', 'g'), '');
        IF char_length(v_store) > 255 THEN
          v_fields := v_fields || jsonb_build_object('field', 'store_name', 'message', 'Store name is too long (max 255 characters)');
        END IF;
      ELSIF jsonb_typeof(p -> 'store_name') = 'null' THEN
        v_store := NULL;
      ELSE
        v_fields := v_fields || jsonb_build_object('field', 'store_name', 'message', 'Store name must be text');
      END IF;
    END IF;

    v_date := v_row.purchase_date;
    IF p ? 'purchase_date' THEN
      v_date := NULL;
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
    END IF;

    v_period_given := p ? 'commercial_period_months' AND jsonb_typeof(p -> 'commercial_period_months') <> 'null';
    v_terms_given := p ? 'commercial_terms';
    IF v_period_given THEN
      IF jsonb_typeof(p -> 'commercial_period_months') = 'number' THEN
        v_period := (p ->> 'commercial_period_months')::numeric;
      END IF;
      IF v_period IS NULL OR v_period <> trunc(v_period) OR v_period < 1 OR v_period > 120 THEN
        v_fields := v_fields || jsonb_build_object('field', 'commercial_period_months', 'message', 'Commercial warranty period must be a whole number of months (1-120)');
        v_period := NULL;
      END IF;
    END IF;
    IF p ? 'commercial_terms' AND jsonb_typeof(p -> 'commercial_terms') <> 'null' THEN
      IF jsonb_typeof(p -> 'commercial_terms') <> 'string' THEN
        v_fields := v_fields || jsonb_build_object('field', 'commercial_terms', 'message', 'Commercial terms must be text');
      ELSE
        v_terms := nullif(regexp_replace(p ->> 'commercial_terms', '^\s+|\s+$', '', 'g'), '');
        IF char_length(v_terms) > 2000 THEN
          v_fields := v_fields || jsonb_build_object('field', 'commercial_terms', 'message', 'Commercial terms are too long (max 2000 characters)');
        ELSIF v_terms IS NOT NULL AND NOT (
                CASE WHEN p ? 'commercial_period_months' THEN v_period_given ELSE v_comm_found END) THEN
          v_fields := v_fields || jsonb_build_object('field', 'commercial_terms', 'message', 'Commercial terms require a commercial warranty period');
        END IF;
      END IF;
    END IF;

    IF jsonb_array_length(v_fields) > 0 THEN
      PERFORM public.log_error('FLOW_7', 'VALIDATION_ERROR', 'update_product validation failed',
        jsonb_build_object('fields', v_fields));
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
    END IF;

    IF v_stat.warranty_id IS NULL THEN
      PERFORM public.log_error('FLOW_7', 'WARRANTY_NOT_FOUND', 'update_product: statutory warranty not found',
        jsonb_build_object('product_id', p_product_id));
      RETURN jsonb_build_object('ok', false, 'code', 'WARRANTY_NOT_FOUND');
    END IF;

    UPDATE public.products
    SET brand = v_brand, model = v_model, serial_number = v_serial,
        store_name = v_store, purchase_date = v_date
    WHERE product_id = p_product_id
    RETURNING * INTO v_row;

    UPDATE public.warranty_records
    SET expiry_date = public.add_months_clamped(v_row.purchase_date, period_months)
    WHERE product_id = p_product_id
      AND expiry_date <> public.add_months_clamped(v_row.purchase_date, period_months);

    IF p ? 'commercial_period_months' AND NOT v_period_given THEN
      DELETE FROM public.warranty_records WHERE product_id = p_product_id AND type = 'commercial';
    ELSE
      IF NOT v_terms_given THEN
        v_terms := v_comm.terms;
      END IF;
      IF v_period_given THEN
        v_merged_period := v_period::int;
        INSERT INTO public.warranty_records (product_id, type, period_months, expiry_date, terms)
        VALUES (p_product_id, 'commercial', v_merged_period,
                public.add_months_clamped(v_row.purchase_date, v_merged_period), v_terms)
        ON CONFLICT (product_id, type) DO UPDATE
        SET period_months = EXCLUDED.period_months, expiry_date = EXCLUDED.expiry_date, terms = EXCLUDED.terms;
      ELSIF v_comm_found AND v_terms_given THEN
        UPDATE public.warranty_records SET terms = v_terms
        WHERE product_id = p_product_id AND type = 'commercial';
      END IF;
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object('type', w.type, 'period_months', w.period_months,
                                                 'expiry_date', to_char(w.expiry_date, 'YYYY-MM-DD'),
                                                 'terms', w.terms) ORDER BY w.type), '[]'::jsonb)
    INTO v_warranties
    FROM public.warranty_records w WHERE w.product_id = p_product_id;

    RETURN jsonb_build_object('ok', true, 'product', jsonb_build_object(
      'product_id', v_row.product_id,
      'brand', v_row.brand,
      'model', v_row.model,
      'serial_number', v_row.serial_number,
      'store_name', v_row.store_name,
      'purchase_date', to_char(v_row.purchase_date, 'YYYY-MM-DD'),
      'created_at', to_char(v_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'receipt_path', v_row.receipt_path
    ), 'warranties', v_warranties);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err = 'PRODUCT_NOT_FOUND' THEN
      PERFORM public.log_error('FLOW_7', 'PRODUCT_NOT_FOUND', 'update_product: product not found',
        jsonb_build_object('product_id', p_product_id));
      RETURN jsonb_build_object('ok', false, 'code', 'PRODUCT_NOT_FOUND');
    END IF;
    PERFORM public.log_error('FLOW_7', 'TRANSACTION_FAILED', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'TRANSACTION_FAILED');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.update_product(bigint, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_product(bigint, jsonb, timestamptz) TO anon, authenticated;

CREATE TABLE IF NOT EXISTS public.products (
  product_id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  brand         varchar(255) NOT NULL,
  model         varchar(255) NOT NULL,
  serial_number varchar(255) NULL,
  store_name    varchar(255) NULL,
  purchase_date date NOT NULL,
  receipt_path  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS products_user_id_idx ON public.products (user_id);

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS products_select_own ON public.products;
CREATE POLICY products_select_own ON public.products FOR SELECT TO authenticated
  USING (user_id = auth.uid());
DROP POLICY IF EXISTS products_insert_own ON public.products;
CREATE POLICY products_insert_own ON public.products FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS products_update_own ON public.products;
CREATE POLICY products_update_own ON public.products FOR UPDATE TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS products_delete_own ON public.products;
CREATE POLICY products_delete_own ON public.products FOR DELETE TO authenticated
  USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.lock_product(p_product_id bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_id bigint;
BEGIN
  SELECT p.product_id INTO v_id
  FROM public.products p
  WHERE p.product_id = p_product_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.lock_product(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lock_product(bigint) TO authenticated, service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('receipts', 'receipts', false, 2097152, ARRAY['image/jpeg', 'image/png'])
ON CONFLICT DO NOTHING;

DROP POLICY IF EXISTS receipts_select_own ON storage.objects;
CREATE POLICY receipts_select_own ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'receipts' AND (storage.foldername(name))[1] = auth.uid()::text);
DROP POLICY IF EXISTS receipts_insert_own ON storage.objects;
CREATE POLICY receipts_insert_own ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'receipts' AND (storage.foldername(name))[1] = auth.uid()::text);
DROP POLICY IF EXISTS receipts_delete_own ON storage.objects;
CREATE POLICY receipts_delete_own ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'receipts' AND (storage.foldername(name))[1] = auth.uid()::text);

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

    RETURN jsonb_build_object('ok', true, 'product_id', v_product_id);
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

    RETURN jsonb_build_object('ok', true, 'product', jsonb_build_object(
      'product_id', v_row.product_id,
      'brand', v_row.brand,
      'model', v_row.model,
      'serial_number', v_row.serial_number,
      'store_name', v_row.store_name,
      'purchase_date', to_char(v_row.purchase_date, 'YYYY-MM-DD'),
      'created_at', to_char(v_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'receipt_path', v_row.receipt_path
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
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'product_id', p.product_id,
      'brand', p.brand,
      'model', p.model,
      'purchase_date', to_char(p.purchase_date, 'YYYY-MM-DD')
    ) ORDER BY p.purchase_date DESC, p.product_id DESC), '[]'::jsonb)
    INTO v_items
    FROM public.products p
    WHERE p.user_id = v_uid;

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
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    PERFORM public.lock_product(p_product_id);
    SELECT * INTO v_row FROM public.products x WHERE x.product_id = p_product_id;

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

    IF p ? 'commercial_period_months' AND jsonb_typeof(p -> 'commercial_period_months') <> 'null' THEN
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
        ELSIF v_terms IS NOT NULL AND v_period IS NULL
              AND NOT (p ? 'commercial_period_months' AND jsonb_typeof(p -> 'commercial_period_months') <> 'null') THEN
          v_fields := v_fields || jsonb_build_object('field', 'commercial_terms', 'message', 'Commercial terms require a commercial warranty period');
        END IF;
      END IF;
    END IF;

    IF jsonb_array_length(v_fields) > 0 THEN
      PERFORM public.log_error('FLOW_7', 'VALIDATION_ERROR', 'update_product validation failed',
        jsonb_build_object('fields', v_fields));
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
    END IF;

    UPDATE public.products
    SET brand = v_brand, model = v_model, serial_number = v_serial,
        store_name = v_store, purchase_date = v_date
    WHERE product_id = p_product_id
    RETURNING * INTO v_row;

    RETURN jsonb_build_object('ok', true, 'product', jsonb_build_object(
      'product_id', v_row.product_id,
      'brand', v_row.brand,
      'model', v_row.model,
      'serial_number', v_row.serial_number,
      'store_name', v_row.store_name,
      'purchase_date', to_char(v_row.purchase_date, 'YYYY-MM-DD'),
      'created_at', to_char(v_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'receipt_path', v_row.receipt_path
    ), 'warranties', '[]'::jsonb);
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

CREATE OR REPLACE FUNCTION public.delete_product(p_product_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_path text;
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    PERFORM public.lock_product(p_product_id);
    DELETE FROM public.products WHERE product_id = p_product_id AND user_id = v_uid
    RETURNING receipt_path INTO v_path;
    RETURN jsonb_build_object('ok', true, 'receipt_path', v_path);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err = 'PRODUCT_NOT_FOUND' THEN
      PERFORM public.log_error('FLOW_8', 'PRODUCT_NOT_FOUND', 'delete_product: product not found',
        jsonb_build_object('product_id', p_product_id));
      RETURN jsonb_build_object('ok', false, 'code', 'PRODUCT_NOT_FOUND');
    END IF;
    PERFORM public.log_error('FLOW_8', 'TRANSACTION_FAILED', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'TRANSACTION_FAILED');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_product(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_product(bigint) TO anon, authenticated;

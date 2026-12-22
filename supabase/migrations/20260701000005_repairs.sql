CREATE TABLE IF NOT EXISTS public.repair_history (
  repair_id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id     bigint NOT NULL REFERENCES public.products (product_id) ON DELETE CASCADE,
  repair_date    date NOT NULL,
  description    text NULL,
  cost           numeric(10,2) NULL CHECK (cost >= 0),
  service_center varchar(255) NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS repair_history_product_date_idx ON public.repair_history (product_id, repair_date);

ALTER TABLE public.repair_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS repair_history_select_own ON public.repair_history;
CREATE POLICY repair_history_select_own ON public.repair_history FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = repair_history.product_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS repair_history_insert_own ON public.repair_history;
CREATE POLICY repair_history_insert_own ON public.repair_history FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = repair_history.product_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS repair_history_update_own ON public.repair_history;
CREATE POLICY repair_history_update_own ON public.repair_history FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = repair_history.product_id AND p.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = repair_history.product_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS repair_history_delete_own ON public.repair_history;
CREATE POLICY repair_history_delete_own ON public.repair_history FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.products p WHERE p.product_id = repair_history.product_id AND p.user_id = auth.uid()));

CREATE OR REPLACE FUNCTION public.add_repair(p_product_id bigint, p jsonb, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_fields jsonb := '[]'::jsonb;
  v_today date;
  v_purchase date;
  v_date_text text;
  v_date date;
  v_cost numeric;
  v_desc text;
  v_center text;
  v_repair_id bigint;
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

    PERFORM public.lock_product(p_product_id);
    SELECT pr.purchase_date INTO v_purchase FROM public.products pr
    WHERE pr.product_id = p_product_id AND pr.user_id = v_uid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
    END IF;

    IF jsonb_typeof(p -> 'repair_date') = 'string' THEN
      v_date_text := p ->> 'repair_date';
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
      v_fields := v_fields || jsonb_build_object('field', 'repair_date', 'message', 'Repair date must be a valid date (YYYY-MM-DD)');
    ELSIF v_date > v_today + 1 THEN
      v_fields := v_fields || jsonb_build_object('field', 'repair_date', 'message', 'Repair date cannot be in the future');
    ELSIF v_date < v_purchase THEN
      v_fields := v_fields || jsonb_build_object('field', 'repair_date', 'message', 'Repair date cannot be before the purchase date');
    END IF;

    IF p ? 'cost' AND jsonb_typeof(p -> 'cost') <> 'null' THEN
      IF jsonb_typeof(p -> 'cost') = 'number' THEN
        v_cost := (p ->> 'cost')::numeric;
        IF v_cost < 0 OR v_cost > 9999999.99 OR v_cost <> trunc(v_cost, 2) THEN
          v_cost := NULL;
          v_fields := v_fields || jsonb_build_object('field', 'cost', 'message', 'Cost must be between 0 and 9999999.99 with at most 2 decimal places');
        END IF;
      ELSE
        v_fields := v_fields || jsonb_build_object('field', 'cost', 'message', 'Cost must be a number');
      END IF;
    END IF;

    IF p ? 'description' AND jsonb_typeof(p -> 'description') <> 'null' THEN
      IF jsonb_typeof(p -> 'description') = 'string' THEN
        v_desc := nullif(regexp_replace(p ->> 'description', '^\s+|\s+$', '', 'g'), '');
        IF char_length(v_desc) > 2000 THEN
          v_fields := v_fields || jsonb_build_object('field', 'description', 'message', 'Description is too long (max 2000 characters)');
        END IF;
      ELSE
        v_fields := v_fields || jsonb_build_object('field', 'description', 'message', 'Description must be text');
      END IF;
    END IF;

    IF p ? 'service_center' AND jsonb_typeof(p -> 'service_center') <> 'null' THEN
      IF jsonb_typeof(p -> 'service_center') = 'string' THEN
        v_center := nullif(regexp_replace(p ->> 'service_center', '^\s+|\s+$', '', 'g'), '');
        IF char_length(v_center) > 255 THEN
          v_fields := v_fields || jsonb_build_object('field', 'service_center', 'message', 'Service center is too long (max 255 characters)');
        END IF;
      ELSE
        v_fields := v_fields || jsonb_build_object('field', 'service_center', 'message', 'Service center must be text');
      END IF;
    END IF;

    IF jsonb_array_length(v_fields) > 0 THEN
      PERFORM public.log_error('FLOW_5', 'VALIDATION_ERROR', 'add_repair validation failed',
        jsonb_build_object('fields', v_fields));
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
    END IF;

    INSERT INTO public.repair_history (product_id, repair_date, description, cost, service_center)
    VALUES (p_product_id, v_date, v_desc, v_cost, v_center)
    RETURNING repair_id INTO v_repair_id;

    RETURN jsonb_build_object('ok', true, 'repair_id', v_repair_id);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err = 'PRODUCT_NOT_FOUND' THEN
      PERFORM public.log_error('FLOW_5', 'PRODUCT_NOT_FOUND', 'add_repair: product not found',
        jsonb_build_object('product_id', p_product_id));
      RETURN jsonb_build_object('ok', false, 'code', 'PRODUCT_NOT_FOUND');
    END IF;
    PERFORM public.log_error('FLOW_5', 'DB_ERROR', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'DB_ERROR');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.add_repair(bigint, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.add_repair(bigint, jsonb, timestamptz) TO anon, authenticated;
CREATE OR REPLACE FUNCTION public.get_product(p_product_id bigint, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_row public.products%ROWTYPE;
  v_warranties jsonb;
  v_last date;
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

    SELECT max(r.repair_date) INTO v_last FROM public.repair_history r WHERE r.product_id = v_row.product_id;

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
      'last_service_date', to_char(v_last, 'YYYY-MM-DD'),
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
  v_first_repair date;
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
      ELSE
        SELECT min(r.repair_date) INTO v_first_repair FROM public.repair_history r WHERE r.product_id = p_product_id;
        IF v_first_repair IS NOT NULL AND v_date > v_first_repair THEN
          v_fields := v_fields || jsonb_build_object('field', 'purchase_date', 'message', 'Purchase date cannot be after the earliest repair date');
        END IF;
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

CREATE OR REPLACE FUNCTION public.list_repairs(p_product_id bigint)
RETURNS jsonb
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
    IF NOT EXISTS (SELECT 1 FROM public.products pr WHERE pr.product_id = p_product_id AND pr.user_id = v_uid) THEN
      PERFORM public.log_error('FLOW_5', 'PRODUCT_NOT_FOUND', 'list_repairs: product not found',
        jsonb_build_object('product_id', p_product_id));
      RETURN jsonb_build_object('ok', false, 'code', 'PRODUCT_NOT_FOUND');
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'repair_id', r.repair_id,
      'repair_date', to_char(r.repair_date, 'YYYY-MM-DD'),
      'description', r.description,
      'cost', r.cost,
      'service_center', r.service_center,
      'created_at', to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ) ORDER BY r.repair_date DESC, r.repair_id DESC), '[]'::jsonb)
    INTO v_items
    FROM public.repair_history r WHERE r.product_id = p_product_id;

    RETURN jsonb_build_object('ok', true, 'items', v_items);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_5', 'DB_ERROR', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'DB_ERROR');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.list_repairs(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_repairs(bigint) TO anon, authenticated;

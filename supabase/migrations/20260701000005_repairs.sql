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

CREATE TABLE IF NOT EXISTS public.devices (
  device_id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  push_token varchar(500) NOT NULL UNIQUE CHECK (char_length(push_token) BETWEEN 1 AND 500),
  platform   varchar(10) NOT NULL CHECK (platform IN ('ios', 'android')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS devices_user_id_idx ON public.devices (user_id);

ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS devices_select_own ON public.devices;
CREATE POLICY devices_select_own ON public.devices FOR SELECT TO authenticated
  USING (user_id = auth.uid());
DROP POLICY IF EXISTS devices_insert_own ON public.devices;
CREATE POLICY devices_insert_own ON public.devices FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS devices_delete_own ON public.devices;
CREATE POLICY devices_delete_own ON public.devices FOR DELETE TO authenticated
  USING (user_id = auth.uid());

CREATE TABLE IF NOT EXISTS public.notification_logs (
  notification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  warranty_id     bigint NOT NULL REFERENCES public.warranty_records (warranty_id) ON DELETE CASCADE,
  threshold_days  int NOT NULL CHECK (threshold_days IN (30, 7, 1)),
  status          varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  sent_at         timestamptz NULL,
  retry_count     int NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_retry_at   timestamptz NULL,
  last_error      text NULL,
  UNIQUE (warranty_id, threshold_days)
);

CREATE INDEX IF NOT EXISTS notification_logs_status_retry_idx ON public.notification_logs (status, next_retry_at);

ALTER TABLE public.notification_logs ENABLE ROW LEVEL SECURITY;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.notification_logs FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS notification_logs_select_own ON public.notification_logs;
CREATE POLICY notification_logs_select_own ON public.notification_logs FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.warranty_records w
    JOIN public.products p ON p.product_id = w.product_id
    WHERE w.warranty_id = notification_logs.warranty_id AND p.user_id = auth.uid()
  ));

CREATE OR REPLACE FUNCTION public.register_device(p_push_token text, p_platform text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_fields jsonb := '[]'::jsonb;
  v_device_id bigint;
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    IF p_push_token IS NULL OR char_length(p_push_token) = 0 THEN
      v_fields := v_fields || jsonb_build_object('field', 'push_token', 'message', 'Push token is required');
    ELSIF char_length(p_push_token) > 500 THEN
      v_fields := v_fields || jsonb_build_object('field', 'push_token', 'message', 'Push token must be at most 500 characters');
    END IF;
    IF p_platform IS NULL OR p_platform NOT IN ('ios', 'android') THEN
      v_fields := v_fields || jsonb_build_object('field', 'platform', 'message', 'Platform must be ios or android');
    END IF;

    IF jsonb_array_length(v_fields) > 0 THEN
      PERFORM public.log_error('FLOW_4', 'VALIDATION_ERROR', 'register_device validation failed',
        jsonb_build_object('fields', v_fields));
      RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
    END IF;

    INSERT INTO public.devices (user_id, push_token, platform)
    VALUES (v_uid, p_push_token, p_platform)
    ON CONFLICT (push_token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform
    RETURNING device_id INTO v_device_id;

    RETURN jsonb_build_object('ok', true, 'device_id', v_device_id);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_4', 'INTERNAL_ERROR', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'INTERNAL_ERROR');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.register_device(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_device(text, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.unregister_device(p_push_token text)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_err text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED');
  END IF;

  BEGIN
    DELETE FROM public.devices WHERE push_token = p_push_token AND user_id = v_uid;
    RETURN jsonb_build_object('ok', true);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_4', 'INTERNAL_ERROR', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'INTERNAL_ERROR');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.unregister_device(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.unregister_device(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.claim_due_reminders(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_today date := (p_now AT TIME ZONE 'UTC')::date;
  r record;
  v_expiry date;
  v_days int;
  v_threshold int;
  v_err text;
  v_result jsonb;
BEGIN
  FOR r IN
    SELECT w.warranty_id, w.product_id
    FROM public.warranty_records w
    WHERE w.expiry_date BETWEEN v_today AND v_today + 30
    ORDER BY w.warranty_id
  LOOP
    BEGIN
      PERFORM public.lock_product(r.product_id);

      SELECT w.expiry_date INTO v_expiry
      FROM public.warranty_records w
      WHERE w.warranty_id = r.warranty_id;
      CONTINUE WHEN v_expiry IS NULL;

      v_days := v_expiry - v_today;
      v_threshold := CASE
        WHEN v_days < 0 OR v_days > 30 THEN NULL
        WHEN v_days <= 1 THEN 1
        WHEN v_days <= 7 THEN 7
        ELSE 30
      END;
      CONTINUE WHEN v_threshold IS NULL;

      INSERT INTO public.notification_logs (warranty_id, threshold_days, status)
      VALUES (r.warranty_id, v_threshold, 'pending')
      ON CONFLICT (warranty_id, threshold_days) DO NOTHING;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      PERFORM public.log_error('FLOW_4', 'INTERNAL_ERROR', v_err,
        jsonb_build_object('warranty_id', r.warranty_id));
    END;
  END LOOP;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'log_id', l.notification_id,
      'product_id', p.product_id,
      'brand', p.brand,
      'model', p.model,
      'warranty_type', w.type,
      'days_remaining', w.expiry_date - v_today,
      'tokens', COALESCE((
        SELECT jsonb_agg(d.push_token ORDER BY d.device_id)
        FROM public.devices d WHERE d.user_id = p.user_id
      ), '[]'::jsonb)
    ) ORDER BY l.notification_id), '[]'::jsonb)
  INTO v_result
  FROM public.notification_logs l
  JOIN public.warranty_records w ON w.warranty_id = l.warranty_id
  JOIN public.products p ON p.product_id = w.product_id
  WHERE l.status = 'pending'
    AND (l.next_retry_at IS NULL OR l.next_retry_at <= p_now)
    AND w.expiry_date >= v_today;

  RETURN v_result;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.claim_due_reminders(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_reminders(timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.record_push_result(p_log_id bigint, p_ok boolean, p_error text, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_product_id bigint;
  v_retry int;
  v_status text;
  v_err text;
BEGIN
  BEGIN
    SELECT w.product_id INTO v_product_id
    FROM public.notification_logs l
    JOIN public.warranty_records w ON w.warranty_id = l.warranty_id
    WHERE l.notification_id = p_log_id;
    IF v_product_id IS NULL THEN
      RETURN jsonb_build_object('ok', true);
    END IF;

    PERFORM public.lock_product(v_product_id);

    SELECT l.retry_count, l.status INTO v_retry, v_status
    FROM public.notification_logs l
    WHERE l.notification_id = p_log_id;
    IF v_status IS NULL OR v_status <> 'pending' THEN
      RETURN jsonb_build_object('ok', true);
    END IF;

    IF p_ok THEN
      UPDATE public.notification_logs
      SET status = 'sent', sent_at = p_now, next_retry_at = NULL
      WHERE notification_id = p_log_id;
    ELSIF p_error = 'NO_DEVICE' THEN
      UPDATE public.notification_logs
      SET status = 'failed', last_error = 'NO_DEVICE', next_retry_at = NULL
      WHERE notification_id = p_log_id;
    ELSIF v_retry < 3 THEN
      UPDATE public.notification_logs
      SET retry_count = v_retry + 1,
          next_retry_at = p_now + (CASE v_retry WHEN 0 THEN 1 WHEN 1 THEN 5 ELSE 15 END) * interval '1 minute',
          last_error = p_error
      WHERE notification_id = p_log_id;
    ELSE
      UPDATE public.notification_logs
      SET status = 'failed', last_error = p_error, next_retry_at = NULL
      WHERE notification_id = p_log_id;
      PERFORM public.log_error('FLOW_4', 'PUSH_FAILED', COALESCE(p_error, 'push failed'),
        jsonb_build_object('log_id', p_log_id));
    END IF;
    RETURN jsonb_build_object('ok', true);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_4', 'INTERNAL_ERROR', v_err, jsonb_build_object('log_id', p_log_id));
    RETURN jsonb_build_object('ok', false, 'code', 'INTERNAL_ERROR');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.record_push_result(bigint, boolean, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_push_result(bigint, boolean, text, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_invalid_token(p_push_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_err text;
BEGIN
  BEGIN
    DELETE FROM public.devices WHERE push_token = p_push_token;
    RETURN jsonb_build_object('ok', true);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_4', 'INTERNAL_ERROR', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'INTERNAL_ERROR');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_invalid_token(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_invalid_token(text) TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
    CREATE EXTENSION IF NOT EXISTS pg_cron;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_net') THEN
    CREATE EXTENSION IF NOT EXISTS pg_net;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.trg_reset_reminder_logs()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  DELETE FROM public.notification_logs WHERE warranty_id = NEW.warranty_id;
  RETURN NULL;
END;
$fn$;

REVOKE EXECUTE ON FUNCTION public.trg_reset_reminder_logs() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS reset_reminder_logs ON public.warranty_records;
CREATE TRIGGER reset_reminder_logs
AFTER UPDATE OF expiry_date ON public.warranty_records
FOR EACH ROW
WHEN (OLD.expiry_date IS DISTINCT FROM NEW.expiry_date)
EXECUTE FUNCTION public.trg_reset_reminder_logs();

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

CREATE OR REPLACE FUNCTION public.invoke_edge_function(p_name text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_url text;
  v_secret text;
BEGIN
  SELECT s.decrypted_secret INTO v_url FROM vault.decrypted_secrets s WHERE s.name = 'project_url';
  SELECT s.decrypted_secret INTO v_secret FROM vault.decrypted_secrets s WHERE s.name = 'cron_secret';
  RETURN net.http_post(
    url := v_url || '/functions/v1/' || p_name,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret)
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.invoke_edge_function(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invoke_edge_function(text) TO service_role;

CREATE OR REPLACE FUNCTION public.has_due_reminder_retries(p_now timestamptz DEFAULT now())
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.notification_logs l
    WHERE l.status = 'pending' AND l.next_retry_at IS NOT NULL AND l.next_retry_at <= p_now
  );
$$;

REVOKE EXECUTE ON FUNCTION public.has_due_reminder_retries(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.has_due_reminder_retries(timestamptz) TO service_role;

SELECT cron.schedule('send-reminders-daily', '0 9 * * *', $cmd$SELECT public.invoke_edge_function('send-reminders')$cmd$);
SELECT cron.schedule('send-reminders-retry', '* * * * *',
  $cmd$SELECT public.invoke_edge_function('send-reminders') WHERE public.has_due_reminder_retries()$cmd$);

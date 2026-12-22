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

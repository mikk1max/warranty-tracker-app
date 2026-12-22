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

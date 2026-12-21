CREATE TABLE IF NOT EXISTS public.error_logs (
  error_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NULL REFERENCES auth.users (id) ON DELETE SET NULL,
  flow       text NOT NULL CHECK (char_length(flow) BETWEEN 1 AND 50),
  error_code text NOT NULL CHECK (char_length(error_code) BETWEEN 1 AND 50),
  message    text NULL,
  context    jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.error_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.error_logs FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.log_error(
  p_flow text,
  p_error_code text,
  p_message text DEFAULT NULL,
  p_context jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_fields jsonb := '[]'::jsonb;
BEGIN
  IF p_flow IS NULL OR char_length(p_flow) < 1 OR char_length(p_flow) > 50 THEN
    v_fields := v_fields || jsonb_build_array(jsonb_build_object('field', 'flow', 'message', 'Flow must be 1-50 characters'));
  END IF;
  IF p_error_code IS NULL OR char_length(p_error_code) < 1 OR char_length(p_error_code) > 50 THEN
    v_fields := v_fields || jsonb_build_array(jsonb_build_object('field', 'error_code', 'message', 'Error code must be 1-50 characters'));
  END IF;
  IF jsonb_array_length(v_fields) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR', 'fields', v_fields);
  END IF;

  INSERT INTO public.error_logs (user_id, flow, error_code, message, context)
  VALUES (
    auth.uid(),
    p_flow,
    p_error_code,
    left(p_message, 1000),
    CASE WHEN p_context IS NOT NULL AND char_length(p_context::text) > 4096 THEN NULL ELSE p_context END
  );
  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.log_error(text, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.log_error(text, text, text, jsonb) TO authenticated, service_role;

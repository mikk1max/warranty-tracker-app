CREATE TABLE IF NOT EXISTS public.ocr_drafts (
  draft_id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id        uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  product_id     bigint NULL UNIQUE REFERENCES public.products (product_id) ON DELETE CASCADE,
  raw_image_path text NOT NULL,
  extracted_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'discarded')),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ocr_drafts_user_status_idx ON public.ocr_drafts (user_id, status);

ALTER TABLE public.ocr_drafts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ocr_drafts_select_own ON public.ocr_drafts;
CREATE POLICY ocr_drafts_select_own ON public.ocr_drafts FOR SELECT TO authenticated
  USING (user_id = auth.uid());
DROP POLICY IF EXISTS ocr_drafts_insert_own ON public.ocr_drafts;
CREATE POLICY ocr_drafts_insert_own ON public.ocr_drafts FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS ocr_drafts_update_own ON public.ocr_drafts;
CREATE POLICY ocr_drafts_update_own ON public.ocr_drafts FOR UPDATE TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS ocr_drafts_delete_own ON public.ocr_drafts;
CREATE POLICY ocr_drafts_delete_own ON public.ocr_drafts FOR DELETE TO authenticated
  USING (user_id = auth.uid());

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
    IF p_raw_image_path IS NULL OR left(p_raw_image_path, length(v_uid::text) + 1) <> v_uid::text || '/'
       OR length(p_raw_image_path) = length(v_uid::text) + 1 THEN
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

REVOKE EXECUTE ON FUNCTION public.create_ocr_draft(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_ocr_draft(text, jsonb) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.discard_ocr_draft(p_draft_id bigint)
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
    UPDATE public.ocr_drafts d SET status = 'discarded'
    WHERE d.draft_id = p_draft_id AND d.user_id = v_uid AND d.status = 'pending'
    RETURNING d.draft_id INTO v_id;
    IF v_id IS NULL THEN
      PERFORM public.log_error('FLOW_2', 'DRAFT_NOT_FOUND', 'discard_ocr_draft: draft not found',
        jsonb_build_object('draft_id', p_draft_id));
      RETURN jsonb_build_object('ok', false, 'code', 'DRAFT_NOT_FOUND');
    END IF;
    RETURN jsonb_build_object('ok', true);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    PERFORM public.log_error('FLOW_2', 'DB_ERROR', v_err, NULL);
    RETURN jsonb_build_object('ok', false, 'code', 'DB_ERROR');
  END;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.discard_ocr_draft(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.discard_ocr_draft(bigint) TO anon, authenticated;

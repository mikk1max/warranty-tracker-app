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

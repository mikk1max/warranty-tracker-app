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

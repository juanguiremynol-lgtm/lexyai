BEGIN;
SET LOCAL lock_timeout = '3s';

-- Legacy descriptions can be shortened for display even when raw_data
-- contains the exact official annotation of the already identified act.
DO $migration$
DECLARE
  routine oid := 'public.read_samai_stored_act_documents(uuid,uuid,text,date,text,text,text,jsonb)'::regprocedure;
  baseline constant text := 'f64e49ea2be78c8b53bbfbf1c5dab98e';
  target constant text := '00a4deb87d29bd15198835ab988e3ca2';
  body_hash text;
  definition text;
BEGIN
  SELECT md5(prosrc), pg_get_functiondef(oid) INTO body_hash, definition
    FROM pg_proc WHERE oid = routine;
  IF body_hash = target THEN RETURN; END IF;
  IF body_hash IS DISTINCT FROM baseline THEN
    RAISE EXCEPTION 'Unexpected stored SAMAI document reader definition';
  END IF;

  -- The common description guard already accepts a verified ellipsis.
  -- Keep the raw annotation, source date, registration date and zero-document
  -- evidence required for rows with no stable request identifier.
  definition := replace(definition,
    $old$              AND a.description=concat_ws(' - ',incoming->>'actuacion',incoming->>'anotacion')
$old$, '');
  definition := replace(definition,
    $old$          AND (a.description=concat_ws(' - ',incoming->>'actuacion',incoming->>'anotacion')
$old$,
    $new$          AND (a.description=concat_ws(' - ',incoming->>'actuacion',incoming->>'anotacion')
            OR (a.description=incoming->>'actuacion'
              AND a.raw_data->>'origen_solicitud' ~ '^[0-9]{4,}$'
              AND substring(incoming->>'anotacion' FROM '(?i)solicitud\s+No\.?\s*([0-9]{4,})')=a.raw_data->>'origen_solicitud')
$new$);

  EXECUTE definition;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = routine) IS DISTINCT FROM target THEN
    RAISE EXCEPTION 'Unexpected stored SAMAI document reader result';
  END IF;
END;
$migration$;
COMMIT;

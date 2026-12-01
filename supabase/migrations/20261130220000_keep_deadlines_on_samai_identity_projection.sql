BEGIN;
SET LOCAL lock_timeout = '3s';
-- The previous definition already excludes attachment-only updates.
DO $version$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc
      WHERE oid = 'public.trg_compute_deadline_on_act()'::regprocedure)
      NOT IN ('e9187b8f8a26bcaf45a5a745d9072ce7', 'dc1175b1bca8aa461a7c6f6026f3a56f') THEN
    RAISE EXCEPTION 'Unexpected deadline trigger version';
  END IF;
END $version$;

CREATE OR REPLACE FUNCTION public.trg_compute_deadline_on_act()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  attachment_fields CONSTANT text[] := ARRAY[
    'documentos', 'documentos_observados_en', 'anexos', 'anexos_inventario',
    'anexos_observacion', 'anexos_observacion_historial'
  ];
BEGIN
  IF COALESCE(NEW.is_archived, false) THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(OLD.description, OLD.act_date, OLD.act_type, OLD.is_archived, OLD.work_item_id)
       IS NOT DISTINCT FROM
       ROW(NEW.description, NEW.act_date, NEW.act_type, NEW.is_archived, NEW.work_item_id)
       AND jsonb_typeof(OLD.raw_data) = 'object' AND jsonb_typeof(NEW.raw_data) = 'object'
       THEN
      IF (OLD.raw_data - attachment_fields) IS NOT DISTINCT FROM (NEW.raw_data - attachment_fields) THEN
        RETURN NEW;
      END IF;
      -- A first official index plus a non-annulling workflow label identifies an
      -- existing SAMAI row. Every other raw field must be byte-for-byte equal.
      IF OLD.source = 'samai' AND NEW.source = 'samai'
         AND OLD.raw_data->>'origen_indice' IS NULL AND OLD.raw_data->>'indice' IS NULL
         AND OLD.raw_data->>'estado' IS NULL
         AND jsonb_typeof(NEW.raw_data->'origen_indice') = 'string'
         AND NEW.raw_data->>'origen_indice' ~ '^[1-9][0-9]{0,7}$'
         AND NEW.raw_data->>'estado' IN ('REGISTRADA', 'MODIFICADA', 'CLASIFICADA')
         AND (OLD.raw_data - ARRAY['origen_indice', 'estado']) =
             (NEW.raw_data - ARRAY['origen_indice', 'estado']) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  PERFORM public.compute_deadline_for_actuacion(NEW.id);
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING '[TRIGGER_SAFE] trg_compute_deadline_on_act failed: % (SQLSTATE: %)', SQLERRM, SQLSTATE;
  RETURN NEW;
END;
$function$;
COMMIT;

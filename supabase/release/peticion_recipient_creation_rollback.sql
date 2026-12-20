-- Close the new entry point without removing any classification already recorded.
REVOKE EXECUTE ON FUNCTION public.mcp_create_peticion_v3(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid,text)
  FROM authenticated;
DROP TRIGGER IF EXISTS trg_peticion_classify_on_insert ON public.work_items;
NOTIFY pgrst, 'reload schema';

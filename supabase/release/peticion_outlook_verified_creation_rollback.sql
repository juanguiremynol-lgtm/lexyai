-- Disable new writes while preserving observed evidence, matters and receipts.
REVOKE EXECUTE ON FUNCTION public.mcp_create_peticion_v2(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid)
  FROM authenticated;
NOTIFY pgrst, 'reload schema';

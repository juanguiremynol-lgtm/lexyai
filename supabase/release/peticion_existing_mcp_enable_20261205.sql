-- Apply only after the root reviews 0113 and its authentication/idempotency tests.
GRANT EXECUTE ON FUNCTION public.mcp_register_peticion_presentation(uuid,uuid,date,text,text,text[],uuid,text,uuid,text)
  TO authenticated;

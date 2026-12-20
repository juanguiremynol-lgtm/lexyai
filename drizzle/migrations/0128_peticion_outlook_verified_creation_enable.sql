-- Apply only after the migration, Outlook verifier and MCP bundle pass review.
GRANT EXECUTE ON FUNCTION public.mcp_create_peticion_v2(text,uuid,text,text,text,boolean,date,text,text,text,text[],text,uuid)
  TO authenticated;
NOTIFY pgrst, 'reload schema';

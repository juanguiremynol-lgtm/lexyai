-- Execute separately after validation of the exact migration and MCP bundle.
GRANT EXECUTE ON FUNCTION public.mcp_record_formal_followup(uuid,text,text,jsonb,text) TO authenticated;

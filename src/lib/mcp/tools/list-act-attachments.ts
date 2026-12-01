import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { errorResult, requireAuth, resolveWorkItem, sbForUser, textResult } from "../shared";
import { getActAttachments } from "../act-attachments-core";

export default defineTool({
  name: "list_act_attachments",
  title: "Anexos de una actuación",
  description:
    "Attachment inventory for a caller-owned act. For SAMAI, anexos_con_copia_legible_registrada counts native attachments with stored all-page PDF verification. anexos_sin_copia_legible_registrada is its complement only for a fully identified announced inventory, otherwise null. Live requests check headers only. verificados, faltantes and recuperacion_completa refer to full recovery with content attribution, distinct from an archived reading or a reachable link. Act and matter use caller RLS. Read-only; no court fetch.",
  inputSchema: {
    act_id: z.string().uuid().describe("UUID de la actuación."),
    work_item_id: z.string().uuid().optional().describe("Opcional: UUID del asunto; debe ser el de la actuación."),
    radicado: z.string().trim().optional().describe("Opcional: radicado del asunto; debe ser el de la actuación."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ act_id, work_item_id, radicado }, ctx) => {
    const unauth = requireAuth(ctx);
    if (unauth) return errorResult(unauth);
    const r = await getActAttachments({
      sb: sbForUser(ctx),
      resolveWorkItem,
      fetchImpl: fetch,
      act_id,
      work_item_id,
      radicado,
    });
    if (r.ok === false) return errorResult(r.error);
    return textResult(`Anexos: ${r.data.estado} — ${r.data.causa}`, r.data);
  },
});

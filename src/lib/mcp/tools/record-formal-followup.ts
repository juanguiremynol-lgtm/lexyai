import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { MANAGE_ANNOTATIONS } from "../manage-helpers";
import { errorResult, IDEMPOTENCY_KEY_DESCRIPTION, requireWriteScope, rpcErrorText, sbForUser, textResult } from "../shared";

export default defineTool({
  name: "record_formal_followup",
  title: "Registrar el seguimiento de una actuación formal acreditada",
  description: "Records an evidence-backed formal event and an internal follow-up task on the exact active matter. Use the same tracking key for sending, receipt, assignment, bounce, transfer and response. Retries preserve identity. Does not send messages, create matters, assign a radicado or calculate deadlines.",
  inputSchema: {
    work_item_id: z.string().uuid(),
    tracking_key: z.string().regex(/^sgc-[0-9a-f]{64}$/),
    authority: z.string().trim().min(1).max(320),
    event: z.object({
      clase: z.enum(["ENVIO", "PRESENTACION", "ACUSE", "REPARTO", "REBOTE", "TRASLADO", "RESPUESTA"]),
      origen_id: z.string().min(1).max(1024),
      fecha: z.string().datetime({ offset: true }),
      evidence_ref: z.string().min(1).max(4096),
      id_canal: z.string().max(1024).optional(),
      documento: z.record(z.unknown()).nullable().optional(),
      adjuntos: z.array(z.record(z.unknown())).optional(),
      sha256_eml: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
      referencia: z.string().max(200).nullable().optional(),
    }),
    idempotency_key: z.string().min(8).max(200).describe(IDEMPOTENCY_KEY_DESCRIPTION),
  },
  annotations: { ...MANAGE_ANNOTATIONS },
  handler: async (args, ctx) => {
    const denied = await requireWriteScope(ctx);
    if (denied) return errorResult(denied);
    const { data, error } = await sbForUser(ctx).rpc("mcp_record_formal_followup", {
      p_work_item_id: args.work_item_id,
      p_tracking_key: args.tracking_key,
      p_authority: args.authority,
      p_event: args.event,
      p_idempotency_key: args.idempotency_key,
    } as never);
    if (error) return errorResult(rpcErrorText(error));
    return textResult("Evento y tarea preventiva registrados en la ficha exacta.", data as Record<string, unknown>);
  },
});

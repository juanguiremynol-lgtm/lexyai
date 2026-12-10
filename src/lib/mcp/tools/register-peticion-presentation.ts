import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { MANAGE_ANNOTATIONS } from "../manage-helpers";
import { errorResult, IDEMPOTENCY_KEY_DESCRIPTION, requireWriteScope, rpcErrorText, sbForUser, textResult } from "../shared";
import { PETICION_COMPONENTS } from "./create-peticion";

export default defineTool({
  name: "register_peticion_presentation",
  title: "Registrar la presentación documentada de una petición existente",
  description: "Registers an initial presentation on an existing, owned, active PETICION and computes authority terms using Andromeda's native calendar. Requires a verified exact original, its date and each applicable component plus the user's instruction and manage grant. No new matter is opened. An existing different anchor requires review in the app.",
  inputSchema: {
    work_item_id: z.string().uuid(),
    expected_client_id: z.string().uuid(),
    fecha_presentacion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    fuente: z.enum(["PLATAFORMA", "OUTLOOK", "USUARIO_DECLARADO"]),
    soporte: z.string().trim().min(1).max(820),
    componentes: z.array(z.enum(PETICION_COMPONENTS)).min(1).max(4),
    evidence_id: z.string().uuid(),
    evidence_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
    email_link_id: z.string().uuid().optional(),
    idempotency_key: z.string().min(8).max(200).describe(IDEMPOTENCY_KEY_DESCRIPTION),
  },
  annotations: { ...MANAGE_ANNOTATIONS },
  handler: async (args, ctx) => {
    const denied = await requireWriteScope(ctx);
    if (denied) return errorResult(denied);
    if ((args.fuente === "OUTLOOK") !== Boolean(args.email_link_id)) {
      return errorResult("Outlook requiere el identificador de correo confirmado de la misma petición.");
    }
    const { data, error } = await sbForUser(ctx).rpc("mcp_register_peticion_presentation", {
      p_work_item_id: args.work_item_id,
      p_expected_client_id: args.expected_client_id,
      p_presented_on: args.fecha_presentacion,
      p_source: args.fuente,
      p_support: args.soporte,
      p_components: args.componentes,
      p_evidence_id: args.evidence_id,
      p_evidence_sha256: args.evidence_sha256,
      p_email_link_id: args.email_link_id ?? null,
      p_idempotency_key: args.idempotency_key,
    } as never);
    if (error) return errorResult(rpcErrorText(error));
    return textResult("Presentación y términos cotejados en la petición existente.", data as Record<string, unknown>);
  },
});

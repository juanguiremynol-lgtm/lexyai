import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { MANAGE_ANNOTATIONS } from "../manage-helpers";
import { bogotaToday, IDEMPOTENCY_KEY_DESCRIPTION, textResult } from "../shared";
import { petitionDateRule, petitionOperation } from "../petition-operation";
import { PETICION_COMPONENTS } from "./create-peticion";

export default defineTool({
  name: "register_peticion_presentation",
  title: "Registrar la presentación documentada de una petición existente",
  description: "Registers an initial presentation on an existing, owned, active PETICION and computes authority terms using Andromeda's native calendar. Requires a verified exact original, its date and each applicable component plus the user's instruction and manage grant. No new matter is opened. An existing different anchor requires review in the app.",
  inputSchema: {
    work_item_id: z.string().uuid(),
    expected_client_id: z.string().uuid(),
    fecha_presentacion: z.string().describe("Fecha real de presentación YYYY-MM-DD en Bogotá."),
    fuente: z.enum(["PLATAFORMA", "OUTLOOK", "USUARIO_DECLARADO"]),
    soporte: z.string().trim().describe("Referencia al original cotejado, hasta 820 caracteres."),
    componentes: z.array(z.enum(PETICION_COMPONENTS)).min(1).max(4),
    evidence_id: z.string().uuid(),
    evidence_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
    email_link_id: z.string().uuid().optional().describe("Obligatorio con OUTLOOK: vínculo confirmado del original a este asunto."),
    idempotency_key: z.string().min(8).max(200).describe(IDEMPOTENCY_KEY_DESCRIPTION),
  },
  annotations: { ...MANAGE_ANNOTATIONS },
  handler: async (args, ctx) => {
    const op = petitionOperation("register_peticion_presentation");
    try {
      const auth = await op.authorize(ctx);
      if (auth.error) return auth.error;
      const dateRule = petitionDateRule(args.fecha_presentacion, bogotaToday());
      if (dateRule) return op.invalid(dateRule, "string");
      if (!args.soporte || args.soporte.length > 820) return op.fail("DOMAIN_VALIDATION", {
        error_code: "INVALID_ARGUMENT", field: "soporte", rule: "SOPORTE_1_A_820",
        received_type: "string", expected_type: "texto verificable de 1 a 820 caracteres",
        message: "Indica una referencia breve al original cotejado.",
        required_action: "USAR_REFERENCIA_VERIFICABLE_DEL_ORIGINAL", retryable: true, safe_to_retry: true,
      });
      if ((args.fuente === "OUTLOOK") !== Boolean(args.email_link_id)) return op.fail("DOMAIN_VALIDATION", {
        error_code: args.fuente === "OUTLOOK" ? "PENDING_EVIDENCE" : "INVALID_ARGUMENT",
        rule: "OUTLOOK_EMAIL_LINK_MATCHES_SOURCE", field: "email_link_id",
        received_type: args.email_link_id ? "string" : "undefined",
        expected_type: "UUID del vínculo confirmado de Outlook, omitido para otras fuentes",
        message: "El vínculo confirmado debe corresponder al original de Outlook y al asunto exacto.",
        required_action: "COTEJAR_FUENTE_Y_VINCULO_CON_LIST_EMAIL_LINKS", retryable: true, safe_to_retry: true,
      });
      op.at("DATABASE");
      const { data, error, status } = await auth.sb.rpc("mcp_register_peticion_presentation", {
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
      if (error) return op.failure("DATABASE", error, status);
      const r = data as Record<string, unknown> | null;
      if (r?.ok !== true || typeof r.work_item_id !== "string") return op.failure("DATABASE", null);
      const outcome = r.replayed ? "RECONCILED" : r.presentation_registered ? "UPDATED" : "ALREADY_EXISTS";
      return textResult("Presentación y términos cotejados en la petición existente.", { ...r, outcome });
    } catch (error) {
      return op.unexpected(error);
    }
  },
});

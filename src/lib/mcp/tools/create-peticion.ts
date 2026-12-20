import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { bogotaToday, IDEMPOTENCY_KEY_DESCRIPTION, supabaseProjectUrl, supabasePublishableKey, textResult } from "../shared";
import { MANAGE_ANNOTATIONS } from "../manage-helpers";
import { petitionDateRule, petitionOperation } from "../petition-operation";
import { PETICION_RECIPIENT_TYPES } from "../../peticion-admin";

export const PETICION_COMPONENTS = ["DOCUMENTOS_INFORMACION", "GENERAL_INTERVENCION", "CONSULTA", "ESPECIAL"] as const;

/** Resolves the presentation date: explicit date, or today only when the agent confirms it explicitly. Never created_at. */
export function resolvePresentationDate(args: {
  presented?: boolean;
  fecha_presentacion?: string;
  presentado_hoy_confirmado?: boolean;
}, today: string): { date: string | null; error?: string } {
  if (!args.presented) {
    if (args.fecha_presentacion || args.presentado_hoy_confirmado) {
      return { date: null, error: "Indica presented=true si la petición ya fue presentada." };
    }
    return { date: null };
  }
  if (args.fecha_presentacion) return { date: args.fecha_presentacion };
  if (args.presentado_hoy_confirmado) return { date: today };
  return { date: null, error: "FECHA_PRESENTACION_REQUERIDA: indica fecha_presentacion (YYYY-MM-DD) o confirma explícitamente que fue hoy. Nunca se usa la fecha de creación de la ficha." };
}

export default defineTool({
  name: "create_peticion",
  title: "Crear petición (con presentación)",
  description:
    "Creates a PETICION for a public or private recipient. Use recipient_type=ENTIDAD_PRIVADA for a confirmed private recipient or AUTORIDAD_ADMINISTRATIVA for a confirmed administrative authority. Omit it only when the type is unconfirmed. A documented presentation and its provisional response terms are registered in the same transaction. Search first for the exact matter including archived and trashed matters. For an Outlook presentation supply the exact Sent Items reference and document version from the authorized record as outlook; the server verifies the message before creating the matter. Preserve the historical date in Bogota. A sent copy does not establish receipt or an official reference. Use an existing matter for reiterations and replies. With presented=false, creates a pending presentation without calculating terms. Requires the user's explicit instruction and manage access. Re-read with get_work_item.",
  inputSchema: {
    title: z.string().trim().max(300).optional(),
    client_id: z.string().uuid().optional().describe("Cliente propio del usuario."),
    peticionario: z.string().trim().max(1000).optional().describe("Quien presenta la petición."),
    authority_name: z.string().trim().max(300).optional().describe("Nombre exacto del destinatario público o privado."),
    recipient_type: z.enum(PETICION_RECIPIENT_TYPES).optional().describe("Tipo confirmado del destinatario. Para una entidad privada usa ENTIDAD_PRIVADA. Omite el campo si aún no está confirmado."),
    referencia_autoridad: z.string().trim().max(120).optional().describe("Radicado o referencia administrativa tal como la dio la entidad (no es un radicado judicial; no se rellena con ceros)."),
    presented: z.boolean().describe("true solo si la petición YA fue presentada por un canal válido."),
    fecha_presentacion: z.string().optional().describe("Fecha de presentación YYYY-MM-DD en Bogotá. Admite fechas históricas."),
    presentado_hoy_confirmado: z.boolean().optional().describe("Usar solo si el usuario confirmó expresamente que se presentó hoy."),
    canal: z.enum(["EMAIL_OFICIAL", "PLATAFORMA", "OTRO"]).optional(),
    fuente: z.enum(["USUARIO_DECLARADO", "OUTLOOK", "PLATAFORMA"]).optional().describe("De dónde sale la fecha."),
    soporte: z.string().trim().optional().describe("Referencia verificable del soporte, hasta 900 caracteres. Usa la referencia estable del original si el enlace es extenso."),
    componentes: z.array(z.enum(PETICION_COMPONENTS)).max(4).optional().describe("Partes de la petición: documentos/información (10), general/intervención (15), consulta (30), especial (revisión manual)."),
    outlook: z.object({
      message_id: z.string().min(1).max(1024).optional().describe("ID exacto del mensaje en Microsoft Graph."),
      internet_message_id: z.string().min(1).max(1024).optional().describe("Message-ID exacto del correo original, si se obtuvo del envío."),
      recipient_email: z.string().trim().email().max(320),
      document_ref: z.string().regex(/^LEX-DOC-\d{6}$/i).optional(),
      document_version: z.string().regex(/^V\d{3}$/i).optional(),
      windows_evidence_id: z.string().uuid().optional().describe("Recibo institucional del EML, cuando esté disponible."),
      evidence_sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional().describe("Huella del EML institucional cotejado, si existe."),
    }).optional().describe("Obligatorio para OUTLOOK: toma los datos del original en Enviados o del recibo institucional exacto. Usa message_id o internet_message_id. Si existe LEX-DOC, incluye su número y versión juntos."),
    idempotency_key: z.string().min(8).max(200).describe(IDEMPOTENCY_KEY_DESCRIPTION),
  },
  annotations: { ...MANAGE_ANNOTATIONS },
  handler: async (args, ctx) => {
    const op = petitionOperation("create_peticion");
    try {
      const auth = await op.authorize(ctx);
      if (auth.error) return auth.error;
      if (args.recipient_type && !args.authority_name) return op.fail("DOMAIN_VALIDATION", {
        error_code: "INVALID_ARGUMENT", rule: "DESTINATARIO_REQUERIDO",
        field: "authority_name", message: "Identifica el destinatario cuyo tipo confirmaste.",
        required_action: "COTEJAR_DESTINATARIO",
        retryable: true, safe_to_retry: true,
      });
      const today = bogotaToday();
      const resolved = resolvePresentationDate(args, today);
      if (resolved.error) return op.invalid(args.presented ? "FECHA_PRESENTACION_REQUERIDA" : "PRESENTACION_NO_CONFIRMADA");
      const dateRule = resolved.date && petitionDateRule(resolved.date, today);
      if (dateRule) return op.invalid(dateRule, "string");
      if (args.soporte && args.soporte.length > 900) return op.fail("DOMAIN_VALIDATION", {
        error_code: "INVALID_ARGUMENT", field: "soporte", rule: "SOPORTE_MAX_900",
        received_type: "string", expected_type: "texto de hasta 900 caracteres",
        message: "El soporte supera 900 caracteres. Conserva el original y usa su referencia estable.",
        required_action: "USAR_REFERENCIA_VERIFICABLE_DEL_ORIGINAL", retryable: true, safe_to_retry: true,
      });
      if (args.presented) {
        if (!args.canal) return op.invalid("CANAL_INVALIDO");
        if (!args.fuente) return op.invalid("ORIGEN_INVALIDO");
        if (!args.soporte) return op.invalid("SOPORTE_REQUERIDO");
        if (!args.componentes?.length) return op.invalid("COMPONENTES_REQUERIDOS");
      }
      const isOutlook = args.presented && args.fuente === "OUTLOOK";
      if (!isOutlook && args.outlook) return op.fail("DOMAIN_VALIDATION", {
        error_code: "INVALID_ARGUMENT", rule: "OUTLOOK_PRESENTATION_ONLY", field: "outlook",
        received_type: "object", expected_type: "omitido si no hay presentación por Outlook",
        message: "La referencia de Enviados corresponde a una presentación documentada por Outlook.",
        required_action: "COTEJAR_FUENTE_Y_PRESENTACION", retryable: true, safe_to_retry: true,
      });
      let outlookEvidenceId: string | null = null;
      if (isOutlook) {
        if (args.canal !== "EMAIL_OFICIAL") return op.invalid("CANAL_INVALIDO", "string");
        if (!args.client_id || !args.authority_name) return op.fail("DOMAIN_VALIDATION", {
          error_code: "INVALID_ARGUMENT", rule: "OUTLOOK_IDENTITY_REQUIRED",
          field: !args.client_id ? "client_id" : "authority_name",
          received_type: "undefined", expected_type: !args.client_id ? "UUID del cliente cotejado" : "nombre exacto del destinatario",
          message: "Identifica el cliente canónico y el destinatario del envío.",
          required_action: "COTEJAR_CLIENTE_Y_DESTINATARIO", retryable: true, safe_to_retry: true,
        });
        if (!args.outlook || !(args.outlook.message_id || args.outlook.internet_message_id)) {
          return op.fail("OUTLOOK_EVIDENCE", {
            error_code: "PENDING_EVIDENCE", rule: "OUTLOOK_EVIDENCE_REQUIRED",
            field: "outlook", received_type: args.outlook ? "object" : "undefined",
            expected_type: "original exacto de Enviados y destinatario",
            message: "La presentación por Outlook requiere verificar el mensaje original de Enviados.",
            required_action: "RESOLVER_ORIGINAL_EN_OUTLOOK_O_RECIBO_WINDOWS", retryable: true, safe_to_retry: true,
          });
        }
        op.at("OUTLOOK_EVIDENCE");
        const verification = await fetch(new URL("/functions/v1/outlook-message-link", supabaseProjectUrl()), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ctx.getToken()}`, apikey: supabasePublishableKey(),
            "Content-Type": "application/json", "X-Correlation-Id": op.correlationId,
          },
          body: JSON.stringify({
            action: "verify_peticion", ...args.outlook, fecha_presentacion: resolved.date,
            document_ref: args.outlook.document_ref?.toUpperCase(),
            document_version: args.outlook.document_version === undefined ? undefined : Number(args.outlook.document_version.slice(1)),
            expected_client_id: args.client_id, authority_name: args.authority_name,
          }),
        });
        op.retryAfter(verification.headers.get("Retry-After"));
        if (!verification.ok) {
          const reason = await verification.json().catch(() => null) as {
            error_code?: string; rule?: string; field?: string; correlation_id?: string; retryable?: boolean;
          } | null;
          if (reason?.error_code === "SCHEMA_STALE") return op.failure("OUTLOOK_EVIDENCE", { code: "PGRST202" }, verification.status);
          if (reason?.error_code === "PENDING_VERIFICATION") return op.fail("OUTLOOK_EVIDENCE", {
            error_code: "PENDING_VERIFICATION", rule: "OUTLOOK_EVIDENCE_WRITE_UNCERTAIN",
            message: "La verificación del original pudo haberse guardado.",
            required_action: "CONCILIAR_Y_REINTENTAR_MISMA_CLAVE", partial_effects: "UNKNOWN", retryable: true, safe_to_retry: true,
          });
          if ([400, 409, 413].includes(verification.status) || reason?.error_code === "ACCESS_DENIED") {
            const code = reason?.error_code ?? "";
            const error_code = ["IDENTITY_CONFLICT", "DUPLICATE", "INVALID_ARGUMENT", "PENDING_EVIDENCE", "ACCESS_DENIED"].includes(code)
              ? code : "INVALID_ARGUMENT";
            const field = reason?.field ?? "";
            const allowedFields = ["message_id", "internet_message_id", "message_id|internet_message_id", "recipient_email", "expected_client_id", "fecha_presentacion",
              "authority_name", "document_ref", "document_version", "document_ref|document_version", "windows_evidence_id", "evidence_sha256"];
            const upstreamId = z.string().uuid().safeParse(reason?.correlation_id);
            return op.fail("OUTLOOK_EVIDENCE", {
              error_code, rule: /^[A-Z_]{5,64}$/.test(reason?.rule ?? "") ? reason!.rule! : "OUTLOOK_REFERENCE_REJECTED",
              field: allowedFields.includes(field) ? field : "outlook",
              expected_type: "original en Enviados que coincida con cliente, destinatario, fecha y documento",
              message: "El verificador de Outlook rechazó la referencia o el acceso al original.",
              required_action: error_code === "ACCESS_DENIED" ? "COTEJAR_ACCESO_AL_BUZON_Y_CLIENTE" : "COTEJAR_ORIGINAL_EN_ENVIADOS",
              retryable: reason?.retryable === true, safe_to_retry: true,
              upstream_correlation_id: upstreamId.success ? upstreamId.data : undefined,
            });
          }
          return op.failure("OUTLOOK_EVIDENCE", null, verification.status);
        }
        const proof = await verification.json().catch(() => null) as { ok?: boolean; outlook_evidence_id?: unknown } | null;
        const proofId = z.string().uuid().safeParse(proof?.outlook_evidence_id);
        if (!proof?.ok || !proofId.success) return op.failure("OUTLOOK_EVIDENCE", null, 502);
        outlookEvidenceId = proofId.data;
        op.evidenceVerified();
      }
      const rpcArgs = {
        p_title: args.title ?? null,
        p_client_id: args.client_id ?? null,
        p_peticionario: args.peticionario ?? null,
        p_authority_name: args.authority_name ?? null,
        p_authority_reference: args.referencia_autoridad ?? null,
        p_presented: args.presented,
        p_presented_on: resolved.date,
        p_channel: args.canal ?? null,
        p_source: args.fuente ?? null,
        p_support: args.soporte ?? null,
        p_components: args.componentes ?? null,
        p_idempotency_key: args.idempotency_key,
      };
      op.at("DATABASE");
      const { data, error, status } = args.recipient_type
        ? await auth.sb.rpc("mcp_create_peticion_v3", {
          ...rpcArgs, p_outlook_evidence_id: outlookEvidenceId, p_recipient_type: args.recipient_type,
        } as never)
        : outlookEvidenceId
        ? await auth.sb.rpc("mcp_create_peticion_v2", { ...rpcArgs, p_outlook_evidence_id: outlookEvidenceId } as never)
        : await auth.sb.rpc("mcp_create_peticion", rpcArgs as never);
      if (error) return op.failure("DATABASE", error, status);
      const r = data as Record<string, unknown> | null;
      if (r?.ok !== true || typeof r.work_item_id !== "string") return op.failure("DATABASE", null);
      const outcome = r.replayed ? "RECONCILED" : r.outcome ?? "CREATED";
      const msg = r.status === "FECHA_PRESENTACION_PENDIENTE"
        ? "Ficha pendiente de presentación. Los términos se calcularán al registrar la fecha acreditada."
        : `Presentación documentada (${String(r.presented_on)}). Cómputo preventivo mientras se verifica la recepción.`;
      return textResult(msg, { ...r, outcome });
    } catch (error) {
      return op.unexpected(error);
    }
  },
});

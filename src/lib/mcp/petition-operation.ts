import type { ToolContext } from "@lovable.dev/mcp-js";
import { classifyBackendFailure } from "./backend-failure";
import { MANAGE_REQUIRED, sbForUser, textResult } from "./shared";

type Operation = "create_peticion" | "register_peticion_presentation";
type Stage = "DOMAIN_VALIDATION" | "AUTHORIZATION" | "OUTLOOK_EVIDENCE" | "DATABASE";
type Diagnostic = {
  error_code: string;
  rule: string;
  message: string;
  required_action: string;
  field?: string;
  received_type?: string;
  expected_type?: string;
  retryable?: boolean;
  safe_to_retry?: boolean;
  partial_effects?: false | "UNKNOWN";
  retry_after_seconds?: number;
  signal?: string;
  upstream_correlation_id?: string;
};

const REQUEST_RULES = {
  FECHA_PRESENTACION_REQUERIDA: ["fecha_presentacion", "fecha YYYY-MM-DD o confirmación explícita de hoy", "Indica la fecha real de la presentación."],
  PRESENTACION_NO_CONFIRMADA: ["presented", "true con fecha o false sin fecha", "Confirma que la petición se presentó."],
  FECHA_PRESENTACION_FUTURA: ["fecha_presentacion", "fecha en America/Bogota hasta hoy", "La fecha de presentación es futura en Colombia."],
  FECHA_PRESENTACION_INVALIDA: ["fecha_presentacion", "fecha válida entre 2000-01-01 y hoy en America/Bogota", "La fecha de presentación está fuera del intervalo admitido."],
  CANAL_INVALIDO: ["canal", "EMAIL_OFICIAL | PLATAFORMA | OTRO", "Indica el canal que acredita el soporte."],
  ORIGEN_INVALIDO: ["fuente", "OUTLOOK | PLATAFORMA | USUARIO_DECLARADO", "Indica la fuente de la fecha."],
  SOPORTE_REQUERIDO: ["soporte", "referencia breve y verificable del original", "Indica un soporte de la presentación."],
  COMPONENTES_REQUERIDOS: ["componentes", "uno o más componentes del catálogo", "Indica los componentes de la petición."],
  COMPONENTES_INVALIDOS: ["componentes", "DOCUMENTOS_INFORMACION | GENERAL_INTERVENCION | CONSULTA | ESPECIAL", "Revisa los componentes de la petición."],
  REFERENCIA_DEMASIADO_LARGA: ["referencia_autoridad", "texto de hasta 120 caracteres", "Conserva la referencia entregada por el destinatario."],
} as const;

const EVIDENCE_RULES = new Set([
  "OUTLOOK_REQUIERE_CORREO_VINCULADO", "CORREO_NO_VINCULADO_AL_ASUNTO", "OUTLOOK_EVIDENCE_REQUIRED",
  "OUTLOOK_EVIDENCE_NOT_FOUND", "OUTLOOK_REQUIERE_EVIDENCIA_VERIFICADA", "EVIDENCIA_OUTLOOK_NO_DISPONIBLE",
]);
const IDENTITY_RULES = new Set([
  "PETICION_EXISTENTE_NO_COTEJADA", "PRESENTACION_YA_REGISTRADA_REQUIERE_REVISION",
  "EVIDENCIA_OUTLOOK_FECHA_INCOMPATIBLE", "EVIDENCIA_OUTLOOK_IDENTIDAD_INCOMPATIBLE",
  "EVIDENCIA_OUTLOOK_MULTIPLES_ASUNTOS", "PETICION_EXISTENTE_NO_ACTIVA",
]);

export function retryAfterSeconds(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const parsed = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isSafeInteger(parsed) ? Math.max(0, parsed) : undefined;
}

export function petitionDateRule(value: string, today: string) {
  const time = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(time.valueOf())
    || time.toISOString().slice(0, 10) !== value || value < "2000-01-01") {
    return "FECHA_PRESENTACION_INVALIDA";
  }
  return value > today ? "FECHA_PRESENTACION_FUTURA" : null;
}

export function petitionOperation(operation: Operation) {
  const correlationId = crypto.randomUUID();
  let retryAfter: number | undefined;
  let stage: Stage = "AUTHORIZATION";
  let evidenceVerified = false;

  function fail(at: Stage, diagnostic: Diagnostic) {
    const result = {
      ok: false,
      operation,
      stage: at,
      retryable: false,
      safe_to_retry: false,
      partial_effects: false,
      ...diagnostic,
      evidence_verified: evidenceVerified,
      correlation_id: correlationId,
    };
    // Do not log user-supplied values, raw database messages, or HTTP bodies.
    console.warn("[mcp:petition]", JSON.stringify({
      correlation_id: correlationId, operation, stage: at, rule: result.rule,
      error_code: result.error_code, signal: result.signal, upstream_correlation_id: result.upstream_correlation_id,
    }));
    // These are typed application results. Keep the diagnostic available to
    // clients that normalize MCP tool errors and discard their text.
    return textResult(result.message, result);
  }

  function invalid(rule: keyof typeof REQUEST_RULES, receivedType = "undefined") {
    const [field, expected_type, message] = REQUEST_RULES[rule];
    return fail("DOMAIN_VALIDATION", {
      error_code: "INVALID_ARGUMENT", rule, field, received_type: receivedType, expected_type, message,
      required_action: "CORREGIR_ARGUMENTOS", retryable: true, safe_to_retry: true,
    });
  }

  function failure(at: Stage, error: unknown, status?: number) {
    const record = error && typeof error === "object" ? error as { code?: unknown; message?: unknown } : {};
    const backend = classifyBackendFailure(error, status);
    const sqlstate = backend.signal;
    const code = typeof record.code === "string" ? record.code : null;
    const rule = typeof record.message === "string" ? record.message.split(":", 1)[0] : "";
    const mutationUncertain = at === "DATABASE";
    const retry = {
      retryable: true, safe_to_retry: true,
      partial_effects: mutationUncertain ? "UNKNOWN" as const : false as const,
      ...(retryAfter === undefined ? {} : { retry_after_seconds: retryAfter }),
    };
    if (status === 429) return fail(at, {
      ...retry, error_code: "RATE_LIMITED", rule: "HTTP_429", signal: "HTTP_429",
      message: "El proveedor limitó temporalmente las solicitudes.",
      required_action: "ESPERAR_RETRY_AFTER_Y_REINTENTAR_MISMA_CLAVE",
    });
    if (code === "MCP01" || code === "42501" || status === 403) return fail("AUTHORIZATION", {
      error_code: "PERMISSION_DENIED", rule: "MANAGEMENT_OR_OWNERSHIP_REQUIRED", signal: sqlstate,
      message: "La conexión carece de permiso efectivo para esta operación.",
      required_action: "COMPROBAR_PERMISO_Y_TITULARIDAD",
    });
    if (status === 401 || backend.kind === "AUTH_REQUIRED") return fail("AUTHORIZATION", {
      error_code: "AUTH_REQUIRED", rule: "SESSION_NOT_VERIFIED", signal: sqlstate,
      message: "La conexión no pudo acreditar la sesión de Andrómeda.", required_action: "RESTABLECER_SESION",
    });
    if (["PGRST202", "PGRST203", "42883"].includes(sqlstate)) return fail(at, {
      error_code: "SCHEMA_UNAVAILABLE", rule: "RPC_CONTRACT_UNAVAILABLE", signal: sqlstate,
      message: "La función de datos publicada no coincide con el contrato de esta operación.",
      required_action: "COTEJAR_VERSION_FIRMA_Y_CACHE_POSTGREST",
    });
    if ((at === "OUTLOOK_EVIDENCE" && status === 404) || EVIDENCE_RULES.has(rule)) return fail(at, {
      error_code: "PENDING_EVIDENCE", rule: EVIDENCE_RULES.has(rule) ? rule : "OUTLOOK_EVIDENCE_NOT_FOUND",
      field: operation === "create_peticion" ? "outlook" : "email_link_id", expected_type: "correo enviado y vinculado a la petición exacta",
      message: "No se encontró un correo verificable para esta presentación.",
      required_action: "COTEJAR_ORIGINAL_DE_ENVIADOS_Y_REINTENTAR", retryable: true, safe_to_retry: true,
      signal: status === 404 ? "HTTP_404" : sqlstate,
    });
    if (backend.kind === "BACKEND_UNAVAILABLE" || status === 0 || status === 404) return fail(at, {
      ...retry, error_code: "PROVIDER_UNAVAILABLE", rule: "PROVIDER_REQUEST_UNCERTAIN", signal: sqlstate,
      message: "El proveedor no confirmó el resultado de la operación.",
      required_action: "CONCILIAR_Y_REINTENTAR_MISMA_CLAVE",
    });
    if (code === "MCP04" || code === "P0002") return fail(at, {
      error_code: "NOT_FOUND_OR_NO_ACCESS", rule: "RECORD_NOT_VISIBLE", signal: sqlstate,
      message: "El registro no está disponible para esta conexión.", required_action: "COTEJAR_CLIENTE_Y_ASUNTO",
    });
    if (IDENTITY_RULES.has(rule)) return fail(at, {
      error_code: "IDENTITY_CONFLICT", rule, signal: sqlstate,
      field: operation === "create_peticion" ? "outlook" : "work_item_id",
      message: "La identidad o la presentación registrada difiere de esta solicitud.",
      required_action: "RELEER_ASUNTO_Y_REVISAR_ANTES_DE_MODIFICAR",
    });
    if (code === "MCP09" || code === "23505" || code === "40001") return fail(at, {
      error_code: code === "23505" || rule.startsWith("DUPLICATE") ? "DUPLICATE" : "CONFLICT",
      rule: "RECONCILIATION_REQUIRED", signal: sqlstate,
      message: "Hay un registro o intento previo que requiere cotejo.",
      required_action: "CONCILIAR_IDENTIDAD_Y_CLAVE_ANTES_DE_REPETIR",
    });
    if (Object.prototype.hasOwnProperty.call(REQUEST_RULES, rule)) return invalid(rule as keyof typeof REQUEST_RULES, "string");
    if (code === "22007" || code === "22008") return invalid("FECHA_PRESENTACION_INVALIDA", "string");
    if (code === "MCP22" || code === "22023") return fail(at, {
      error_code: "INVALID_ARGUMENT", rule: "DATABASE_DOMAIN_VALIDATION", signal: sqlstate,
      message: "La base de datos rechazó la combinación de datos de la petición.",
      required_action: "COTEJAR_IDENTIDAD_FECHA_Y_SOPORTE", safe_to_retry: true,
    });
    return fail(at, {
      error_code: "INTERNAL_ERROR", rule: "UNCLASSIFIED_FAILURE", signal: sqlstate,
      partial_effects: mutationUncertain && !code ? "UNKNOWN" : false,
      message: "No se confirmó el resultado de la operación.",
      required_action: "CONCILIAR_Y_CONSULTAR_REGISTROS_CON_CORRELATION_ID",
    });
  }

  async function authorize(ctx: ToolContext) {
    stage = "AUTHORIZATION";
    if (!ctx.isAuthenticated()) return { error: failure(stage, null, 401) };
    const sb = sbForUser(ctx, async (input, init) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set("X-Correlation-Id", correlationId);
      const result = await fetch(input, { ...init, headers });
      retryAfter = retryAfterSeconds(result.headers.get("Retry-After"));
      return result;
    });
    const response = await sb.rpc("mcp_access_level");
    if (response.error) return { error: failure(stage, response.error, response.status) };
    if (response.data !== "manage" && response.data !== "first_party") return {
      error: fail(stage, {
        error_code: "PERMISSION_DENIED", rule: "MANAGEMENT_REQUIRED", message: MANAGE_REQUIRED,
        required_action: "COMPROBAR_PERMISO_DE_GESTION",
      }),
    };
    return { sb };
  }

  return {
    correlationId, fail, invalid, failure, authorize,
    at: (next: Stage) => { stage = next; },
    evidenceVerified: () => { evidenceVerified = true; },
    retryAfter: (header: string | null) => { retryAfter = retryAfterSeconds(header); },
    unexpected: (error: unknown) => failure(stage, error),
  };
}

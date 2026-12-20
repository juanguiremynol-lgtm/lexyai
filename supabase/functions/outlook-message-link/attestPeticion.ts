import { createClient } from "npm:@supabase/supabase-js@2";
import { ConnectionRevokedError, corsHeaders, ensureAccessToken } from "../_shared/outlookGraph.ts";
import { EvidenceError, evidenceConflict, sameEvidence, validateEvidenceInput, verifyGraphEvidence } from "./verifyPeticion.ts";
import type { EvidenceRow } from "./verifyPeticion.ts";
import { resolveSupabasePublicKey } from "../_shared/supabasePublicKey.ts";

const CONNECTION_SELECT = "id,user_id,ms_account_email,access_token_cipher,access_token_nonce,refresh_token_cipher,refresh_token_nonce,token_expires_at,scopes,refresh_failure_count";
const ATTESTATION_SELECT = "id,user_id,connection_id,client_id,message_id,internet_message_id,sent_at,recipient_email,authority_name,document_ref,document_version,windows_evidence_id,windows_evidence_sha256,sha256";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

function evidenceStorageError(error: { code?: string } | null, mayHaveWritten = false): EvidenceError {
  if (["PGRST202", "PGRST204", "PGRST205", "42P01", "42703"].includes(error?.code ?? "")) {
    return new EvidenceError(503, "SCHEMA_STALE", "OUTLOOK_EVIDENCE_SCHEMA_UNAVAILABLE", "El esquema de evidencias de Outlook no está disponible.",
      null, null, "SYNC_DATABASE_SCHEMA", true);
  }
  if (error?.code === "42501") {
    return new EvidenceError(403, "ACCESS_DENIED", "OUTLOOK_EVIDENCE_DB_DENIED", "La operación no tiene permiso sobre el registro de evidencias.",
      null, null, "REVIEW_PERMISSIONS");
  }
  const unknownWrite = mayHaveWritten && !error?.code;
  return new EvidenceError(503, unknownWrite ? "PENDING_VERIFICATION" : "INTERNAL_ERROR",
    unknownWrite ? "OUTLOOK_EVIDENCE_WRITE_UNCERTAIN" : "OUTLOOK_EVIDENCE_STORAGE", "No se pudo confirmar el registro de evidencia de Outlook.",
    null, null, "RECONCILE_OUTLOOK_EVIDENCE", true, undefined, unknownWrite);
}

export async function attestPeticion(
  req: Request,
  body: Record<string, unknown>,
  runtime = { env: (name: string) => Deno.env.get(name), fetch },
): Promise<Response> {
  const correlationId = crypto.randomUUID();
  const upstream = req.headers.get("X-Correlation-Id") ?? "";
  const relatedId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(upstream) ? upstream : null;
  try {
    const bearer = req.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!bearer) throw new EvidenceError(401, "AUTHORIZATION_REQUIRED", "SESSION_REQUIRED", "Se requiere una conexión autenticada.",
      null, null, "RECONNECT_ANDROMEDA");
    const input = validateEvidenceInput(body);
    const url = runtime.env("SUPABASE_URL")!;
    const publicKey = resolveSupabasePublicKey(runtime.env);
    if (!publicKey) throw new EvidenceError(503, "PROVIDER_UNAVAILABLE", "OUTLOOK_PUBLIC_TRANSPORT_UNAVAILABLE",
      "La conexión de Andrómeda para el cotejo no está disponible.", null, null, "REVIEW_CORRELATION_ID", true);
    const userClient = createClient(url, publicKey, {
      global: { headers: { Authorization: `Bearer ${bearer}` }, fetch: runtime.fetch },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: live, error: liveError } = await userClient.auth.getUser(bearer);
    if (liveError || !live?.user) throw new EvidenceError(401, "AUTHORIZATION_REQUIRED", "SESSION_INVALID", "La sesión de Andrómeda no es válida.",
      null, null, "RECONNECT_ANDROMEDA");
    const userId = live.user.id;
    const { data: level, error: levelError } = await userClient.rpc("mcp_access_level");
    if (levelError) throw evidenceStorageError(levelError);
    if (level !== "manage" && level !== "first_party") throw new EvidenceError(403, "ACCESS_DENIED", "MCP_MANAGE_REQUIRED",
      "La conexión de Andrómeda requiere permiso de gestión.", null, "manage", "REVIEW_PERMISSIONS");

    const { data: client, error: clientError } = await userClient.from("clients").select("id")
      .eq("id", input.clientId).eq("owner_id", userId).is("deleted_at", null).maybeSingle();
    if (clientError) throw evidenceStorageError(clientError);
    if (!client) throw new EvidenceError(404, "ACCESS_DENIED", "CLIENT_NOT_ACCESSIBLE", "El cliente no está disponible para esta conexión.",
      "expected_client_id", "cliente activo del titular", "RESOLVE_CLIENT");

    const admin = createClient(url, runtime.env("SUPABASE_SERVICE_ROLE_KEY")!, {
      global: { fetch: runtime.fetch }, auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: connection, error: connectionError } = await admin.from("user_email_connections").select(CONNECTION_SELECT)
      .eq("provider", "outlook").eq("user_id", userId).eq("status", "CONNECTED").maybeSingle();
    if (connectionError) throw evidenceStorageError(connectionError);
    if (!connection?.ms_account_email) throw new EvidenceError(403, "ACCESS_DENIED", "OUTLOOK_CONNECTION_REQUIRED",
      "La cuenta no tiene un buzón Outlook propio conectado.", null, null, "REVIEW_OUTLOOK_CONNECTION");

    const sameOriginal = async (field: "message_id" | "internet_message_id", id: string) => {
      const { data, error } = await admin.from("peticion_outlook_evidence").select(ATTESTATION_SELECT).eq("user_id", userId).eq(field, id).maybeSingle();
      if (error) throw evidenceStorageError(error);
      return data as (EvidenceRow & { id: string }) | null;
    };
    const receipt = (id: string, sha256: string, reused: boolean) => {
      console.info("[outlook-message-link] verify_peticion", correlationId, relatedId, reused ? "REPLAYED" : "VERIFIED");
      return json({ ok: true, outlook_evidence_id: id, evidence_sha256: sha256, evidence_sha256_source: "OUTLOOK_GRAPH_MIME",
        reused, correlation_id: correlationId });
    };
    const prior = input.internetMessageId ? await sameOriginal("internet_message_id", input.internetMessageId)
      : await sameOriginal("message_id", input.messageId!);
    if (prior) {
      if (!sameEvidence(prior, input, userId, connection.id)) {
        throw evidenceConflict("outlook", "OUTLOOK_EVIDENCE_ALREADY_ATTESTED", "El correo ya tiene una atestación con otros datos de identidad.");
      }
      return receipt(prior.id, prior.sha256, true);
    }

    let token: string;
    try {
      token = await ensureAccessToken(admin, connection);
    } catch (error) {
      const retryable = !(error instanceof ConnectionRevokedError) || ["PROVIDER_UNAVAILABLE", "UNKNOWN"].includes(error.code);
      throw new EvidenceError(retryable ? 503 : 403, retryable ? "PROVIDER_UNAVAILABLE" : "ACCESS_DENIED", "OUTLOOK_TOKEN_UNAVAILABLE",
        "No se pudo recuperar el acceso a Outlook.", null, null, "REVIEW_OUTLOOK_CONNECTION", retryable);
    }
    const row = await verifyGraphEvidence(input, userId, connection, token, runtime.fetch);
    const { data: inserted, error: insertError } = await admin.from("peticion_outlook_evidence").insert(row).select("id").single();
    if (insertError?.code === "23505" || (!insertError?.code && !inserted)) {
      // A concurrent attempt, or an interrupted reply, may have already stored the original.
      const existing = await sameOriginal("internet_message_id", row.internet_message_id);
      if (existing) {
        const canonical = { ...input, messageId: row.message_id, internetMessageId: row.internet_message_id };
        if (!sameEvidence(existing, canonical, userId, connection.id)) {
          throw evidenceConflict("outlook", "OUTLOOK_EVIDENCE_ALREADY_ATTESTED", "El correo ya tiene una atestación con otros datos de identidad.");
        }
        return receipt(existing.id, existing.sha256, true);
      }
      if (!insertError?.code) throw evidenceStorageError(null, true);
      throw new EvidenceError(409, "DUPLICATE", "OUTLOOK_DOCUMENT_OR_RECEIPT_ALREADY_ATTESTED",
        "Ese documento y versión o el recibo de Windows ya se vincularon a otra copia de correo.",
        "outlook", "identificadores de la primera actuación", "RECONCILE_OUTLOOK_EVIDENCE");
    }
    if (insertError || !inserted) throw evidenceStorageError(insertError);
    return receipt(inserted.id, row.sha256, false);
  } catch (error) {
    const failure = error instanceof EvidenceError ? error : new EvidenceError(500, "INTERNAL_ERROR", "UNEXPECTED_ERROR",
      "No se pudo cotejar la evidencia de Outlook.", null, null, "REVIEW_CORRELATION_ID");
    console.warn("[outlook-message-link] verify_peticion", correlationId, relatedId, failure.code, failure.rule);
    const result = json({
      ok: false, error_code: failure.code, operation: "verify_peticion", stage: "OUTLOOK_EVIDENCE",
      field: failure.field, expected_type: failure.expected, rule: failure.rule, message: failure.message,
      required_action: failure.action, retryable: failure.retryable, safe_to_retry: failure.retryable,
      partial_effects: failure.partialEffects, correlation_id: correlationId, retry_after_seconds: failure.retryAfter,
    }, failure.status);
    if (failure.retryAfter !== undefined) result.headers.set("Retry-After", String(failure.retryAfter));
    return result;
  }
}

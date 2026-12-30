/**
 * sync-publicaciones-by-work-item Edge Function
 * 
 * Syncs court publications (estados electrónicos, edictos, PDFs) for registered work items.
 * 
 * ============================================================
 * v3 SYNCHRONOUS API — NO JOB QUEUES, NO POLLING
 * ============================================================
 * The publicaciones API (pp-scraper v3.1.0) is synchronous:
 *   GET  /historico/{radicado}     → returns actuaciones/publicaciones directly
 *   POST /procesar-radicado        → full processing fallback
 * 
 * Features:
 * - Multi-tenant safe: validates user is member of work_item's organization
 * - Only for work items with a valid 23-digit radicado
 * - Fetches from PUBLICACIONES_BASE_URL using EXTERNAL_X_API_KEY
 * - Stores metadata + PDF URLs + DEADLINE FIELDS in work_item_publicaciones table
 * - Idempotent: uses hash_fingerprint to prevent duplicates
 * - Creates alert_instances for new estados with deadline tracking
 * 
 * Input: { work_item_id: string }
 * Output: { ok, inserted_count, skipped_count, newest_publication_date, warnings, errors }
 */

import { admitDailyUpdate, dailyDuplicateBody, rememberAdmission } from '../_shared/dailyUpdateGate.ts';
import { createClient } from "npm:@supabase/supabase-js@2";
import { publicSnapshotIncomplete, publicSnapshotCompleted } from "../_shared/publicSnapshotFreshness.ts";
import { durableVerdict, matchingCompletedHistory, completedDailyReference, partialDailyReference, dailyPublicRunFromHistory, mayReadPartialHistory, matchingPartialHistory, terminalDurableRun, storedArchivePartial } from "../_shared/ppDurableContract.ts";
import { PP_FOLLOWUP_MAX_MS } from "../_shared/retryOutcome.ts";
/** Poll budget per admitted run (hourly drains over the 72h window). */
const PP_MAX_POLLS_PER_RUN = 96;
const PP_MIN_POLL_INTERVAL_S = 600; // never polls faster than cron99 already does
/** Scalar top-level fields of a /runs body (≤200 chars each, ≤30 keys). */
export function sanitizeRunBody(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>).slice(0, 30)) {
    if (/key|token|secret|password/i.test(k)) continue;
    if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 200);
    else if (typeof v === 'object') out[k] = JSON.stringify(v).slice(0, 200);
  }
  return out;
}
import { samaiEnrollmentDecision } from "../_shared/retryEligibility.ts";
import { completedSamaiRead, mayReadStoredSamai } from "../_shared/completedPublicRead.ts";
import { redundantSamaiPublicationRoute } from "../_shared/storedSamaiRead.ts";
import { certifiedStoredPPHistory, mayReadStoredPP, ppPlanCompletion, ppPlanReason, scopeStoredPPWindow, storedReadEvidence } from '../_shared/storedPublicationRead.ts';
import { certifiedHistoricalRows, parseHistoricalWindow, type HistoricalWindow } from '../_shared/ppHistoricalReplay.ts';
import { deliverPPDelta,monitorDelta } from '../_shared/ppDeltaDelivery.ts';
import { emptySamaiBuckets, samaiAccountingComplete, type SamaiPersistBucket } from '../_shared/samaiPublicationAccounting.ts';
import { withSyncTimeline } from "../_shared/syncTimeline.ts";
import { attributeAttemptedProviders } from "../_shared/syncTimelineVerdict.ts";
import { persistedProviderOutcome } from "../_shared/providerOutcome.ts";
import { isCronCaller } from "../_shared/cronAuth.ts";
// ITERATION 22 — the ONE canonical provider→row transformation. This function
// no longer owns a parallel mapper; explosion, field derivation and identity
// all come from the shared module so the bridge, the cron, the retry queue and
// the adapters cannot diverge again.
import {
  explodeProviderPublicaciones,
  toCanonicalPubRow,
  legacyPPStateRoleCollision,
  type ProviderPubUnit,
  plausibleCivilDate,
} from "../_shared/canonicalPublicacionMapper.ts";
import {
  fetchFromSamaiEstados,
  formatRadicadoForSamai,
} from "../_shared/providerAdapters/samaiEstadosAdapter.ts";
import { publicationDownloadUrls, samaiEstadosToProviderUnits } from "../_shared/samaiEstadosIngestion.ts";
import { withRetainedOfficialPublicationUrls } from "../_shared/publicationRecoveryUrls.ts";
import { ppExplicitPublicationDates, hasExplicitPPDates, ppPublicationAttributionConflict, conflictingPPNativeRows, officialStateReplay, officialAttachmentMatches } from '../_shared/ppExplicitPublicationDates.ts';
import {
  isOnlineSyncEligible,
  SYNC_COOLDOWN_MS,
} from "../_shared/onlineSyncEligibility.ts";
import { resolveProviders } from "../_shared/providerRouting.ts";
import { canonicalizeAttemptsForPersist } from "../_shared/syncVocabulary.ts";
import { reconcileSyncRunPersistence } from "../_shared/syncOrchestrator.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// ============= TYPES =============

type SyncRequest = {
  work_item_id: string;
  _scheduled?: boolean;
  _historical_pp_replay?: unknown;
  _samai_stored_only?: boolean;
  _monitor_channel?: unknown;
  _pp_stored_receipt_id?: unknown;
  _pp_reconcile_day?: unknown;
  _pp_changes?: true|string[];
};

type InsertedPublication = {
  id: string;
  title: string;
  pdf_url: string | null;
  entry_url: string | null;
  fecha_fijacion: string | null;
  fecha_desfijacion: string | null;
  tipo_publicacion: string | null;
  terminos_inician: string | null;
};

type SyncResult = {
  ok: boolean;
  work_item_id: string;
  inserted_count: number;
  skipped_count: number;
  alerts_created: number;
  attachment_enqueued?: number;
  attachment_enqueue_failed?: number;
  newest_publication_date: string | null;
  warnings: string[];
  errors: string[];
  // Reuse contract shared with SAMAI; consumed by estadosMonitor.ts so a
  // monitor reingestion never stamps a fresh source attempt.
  reused_completed_read?: boolean;
  source_query_attempted?: boolean;
  inserted: InsertedPublication[];
  status?: 'SUCCESS' | 'EMPTY' | 'NO_DATA' | 'ERROR' | 'PENDING_UPSTREAM';
  // New canonical taxonomy — replaces the ambiguous SUCCESS + 0/0 outcome
  // that hid the SAMAI Estados contract mismatch for ~3 months.
  result_code?:
    | 'SUCCESS_WITH_DATA'
    | 'SUCCESS_EMPTY'
    | 'PENDING_UPSTREAM'
    | 'CONTRACT_MISMATCH'
    | 'PROVIDER_NO_DOCUMENT'
    | 'ERROR';
  provider_latency_ms?: number;
  daily_trace_id?: string;
  source_observed_at?: string;
  source_complete?: boolean;
  persistencia_completa?: boolean;
  source_only?: 'samai_estados';
  aggregate_scope_complete?: false;
  pp_window?: {
    outcome: 'SUCCESS_EMPTY' | 'SUCCESS_WITH_DATA';
    from: string;
    to: string;
    daily_plan_complete: boolean | null;
    daily_plan_reason?: string | null;
    documents_complete: boolean | null;
  };
  error_code?: string;
  provider_used?: string;
  samai_estados_summary?: {
    called: boolean;
    status?: string;
    http_status?: number;
    duration_ms?: number;
    raw_count?: number;
    merged_new?: number;
    contract_mismatch?: boolean;
    error?: string;
    parsed_count?: number;
    accounted_count?: number;
    source_observed_at?: string;
    source_query_complete?: boolean;
    buckets?: Record<SamaiPersistBucket, number>;
    examples?: Partial<Record<SamaiPersistBucket, SamaiBucketExample[]>>;
  };
};

type SamaiBucketExample = { radicado: string; title: string; reason: string };

function recordSamaiOutcome(
  summary: NonNullable<SyncResult['samai_estados_summary']>,
  radicado: string,
  bucket: SamaiPersistBucket,
  title: string,
  reason: string,
): void {
  summary.buckets ??= emptySamaiBuckets();
  summary.examples ??= {};
  summary.buckets[bucket] += 1;
  if (bucket !== 'INSERTED') {
    const examples = summary.examples[bucket] ?? [];
    if (examples.length < 3) examples.push({ radicado, title, reason });
    summary.examples[bucket] = examples;
    console.log(`[sync-pub][samai_estados][${bucket}] radicado=${radicado} title="${title.slice(0, 120)}" reason="${reason.slice(0, 300)}"`);
  }
}

type PublicacionV3 = {
  key: string;
  tipo: string;
  asset_id?: string;
  url?: string;
  titulo?: string;
  fecha_publicacion?: string | null;
  fecha_hora_inicio?: string | null;
  tipo_evento?: string | null;
  pdf_url?: string;
  // /historico aditivo (2026-07-08): estado.fecha_publicacion → fecha_fijacion;
  // fecha del auto extraída de texto_auto/documentos_pdf → fecha_providencia.
  fecha_estado_raw?: string | null;
  fecha_auto_raw?: string | null;
  clasificacion?: {
    categoria?: string;
    descripcion?: string;
    prioridad?: number;
    es_descargable?: boolean;
  };
};

/**
 * JN4 — the /procesar-radicado acknowledgement, kept verbatim. The verdict is
 * STORED, never interpreted: `run_status` and `enumeracion[]` travel as
 * first-class fields so a later reader does not have to dig through a blob.
 */
export type ProcesarAck = {
  endpoint: string;
  url: string;
  radicado: string;
  http_status: number | null;
  latency_ms: number;
  run_status: string | null;
  enumeracion: unknown[] | null;
  body: Record<string, unknown> | null;
  body_bytes: number;
  parse_error: string | null;
  transport_error: string | null;
};

type FetchResultV3 = {
  readIncomplete?: boolean;
  durableCompleted?: boolean;
  nativeDailyRunId?: string;
  persistedPartial?: { backendRunId: string; accepted: number; rejected: number[]; sourceObservedAt: string };
  /** JN4 — present whenever /procesar-radicado was reached, empty ack included. */
  procesarAck?: ProcesarAck;
  /** KJ3 — the literal /historico read of THIS pass, always captured. */
  historicoRead?: HistoricoRead;
  /** Live GET /runs/{id} read of THIS pass (follow-up of an admitted run). */
  runStatusRead?: { run_id: string; http_status: number | null; body: unknown; polled_at: string; error: string | null };

  ok: boolean;
  publicaciones: PublicacionV3[];
  error?: string;
  latencyMs: number;
  httpStatus?: number;
  found?: boolean;
  resultCode?: 'NO_DATA' | 'SUCCESS' | 'ERROR' | 'PROVIDER_NO_DOCUMENT';
  /**
   * Iteration 33 — a redacted shape-only sample of the provider body we got
   * when the estados side answered with nothing. Silence from PP is not
   * evidence that no estado exists, so we keep the raw shape to hand to the
   * provider team (empty set vs. unreadable planilla vs. error).
   */
  rawSample?: Record<string, unknown>;
  /**
   * Iteration 34 — PROVIDER_NO_DOCUMENT: the court registered the estado but
   * never uploaded the planilla. Legally distinct from a coverage gap: the
   * estado EXISTS and the term runs from it.
   */
  noDocumentEstados?: NoDocumentEstado[];
};

export type NoDocumentEstado = {
  /** ISO date of the fijación, or null when the provider value did not parse. */
  fecha: string | null;
  /** KN1 — the literal provider value, kept verbatim, never truncated. */
  fechaRaw: string | null;
  /** Which branch of the cascade matched, null when nothing did. */
  fechaFormat: 'ISO' | 'ISO_DATETIME' | 'DD/MM/YYYY' | 'D-MES-YYYY' | null;
  /** KN1(c) — a row is never dropped; when it cannot be dated it says why. */
  discardReason: 'FECHA_AUSENTE' | 'FECHA_NO_PARSEABLE' | null;
  estadoNumero?: string | null;
  articleId?: string | null;
  httpStatus?: number | null;
  bodyBytes?: number | null;
};

// KN1 parser table. Distinct from the legacy title-extraction `SPANISH_MONTHS`
// (uppercase → zero-padded string) declared further down: two const bindings
// with the same name in one module is a boot-time SyntaxError, which is what
// took both estados channels to zero on 4-sep.
const SPANISH_MONTH_NUM: Record<string, number> = {
  ene: 1, enero: 1, feb: 2, febrero: 2, mar: 3, marzo: 3, abr: 4, abril: 4,
  may: 5, mayo: 5, jun: 6, junio: 6, jul: 7, julio: 7, ago: 8, agosto: 8,
  sep: 9, sept: 9, septiembre: 9, set: 9, setiembre: 9, oct: 10, octubre: 10,
  nov: 11, noviembre: 11, dic: 12, diciembre: 12,
};

const stripAccents = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const isoOrNull = (y: number, m: number, d: number): string | null => {
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  // Reject impossible calendar days (31-feb) that Date would roll forward.
  if (parsed.getUTCDate() !== d || parsed.getUTCMonth() + 1 !== m) return null;
  return iso;
};

/**
 * KN1 — parse a provider-native fecha. Modelled on GCP's `_clave_fecha`:
 * ISO, ISO datetime, DD/MM/YYYY (and DD-MM-YYYY), and D-mes-YYYY with Spanish
 * month names, accented or not. Parsing happens BEFORE any slice — the old
 * `.slice(0,10)` ran first and guaranteed a provider-native value could never
 * pass the ISO gate. Returns a sink value (iso null + reason) when nothing
 * parses; the caller must still emit the row.
 */
export function parseProviderFecha(raw: unknown): {
  iso: string | null;
  format: NoDocumentEstado['fechaFormat'];
  reason: NoDocumentEstado['discardReason'];
} {
  if (raw == null || (typeof raw !== 'string' && typeof raw !== 'number')) {
    return { iso: null, format: null, reason: 'FECHA_AUSENTE' };
  }
  const s = String(raw).trim();
  if (!s) return { iso: null, format: null, reason: 'FECHA_AUSENTE' };

  // 1) ISO datetime — parse first, slice after.
  const isoDt = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ]\d{2}:\d{2}/);
  if (isoDt) {
    const iso = isoOrNull(+isoDt[1], +isoDt[2], +isoDt[3]);
    if (iso) return { iso, format: 'ISO_DATETIME', reason: null };
  }

  // 2) Plain ISO.
  const isoD = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoD) {
    const iso = isoOrNull(+isoD[1], +isoD[2], +isoD[3]);
    if (iso) return { iso, format: 'ISO', reason: null };
  }

  // 3) DD/MM/YYYY and DD-MM-YYYY (and 2-digit day/month).
  const dmy = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (dmy) {
    const iso = isoOrNull(+dmy[3], +dmy[2], +dmy[1]);
    if (iso) return { iso, format: 'DD/MM/YYYY', reason: null };
  }

  // 4) D-mes-YYYY / "3 de septiembre de 2026".
  const norm = stripAccents(s.toLowerCase()).replace(/\s+de\s+/g, ' ').replace(/[\/\-.]/g, ' ');
  const dmesy = norm.match(/^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/);
  if (dmesy) {
    const month = SPANISH_MONTH_NUM[dmesy[2]];
    if (month) {
      const iso = isoOrNull(+dmesy[3], month, +dmesy[1]);
      if (iso) return { iso, format: 'D-MES-YYYY', reason: null };
    }
  }

  return { iso: null, format: null, reason: 'FECHA_NO_PARSEABLE' };
}

/**
 * Iteration 34 — read GCP's PROVIDER_NO_DOCUMENT signal off the provider body.
 * Accepts both the dedicated array and a top-level result-code marker.
 * KN1 — no row leaves this function silently: an undatable row is emitted with
 * `fecha: null` and a discardReason, never `continue`d away.
 */
function extractNoDocumentEstados(data: any): NoDocumentEstado[] {
  if (!data || typeof data !== 'object') return [];
  const rows: any[] = Array.isArray(data.estados_sin_documento)
    ? data.estados_sin_documento
    : Array.isArray(data.provider_no_document)
      ? data.provider_no_document
      : (String(data.result_code ?? data.resultado ?? '').toUpperCase() === 'PROVIDER_NO_DOCUMENT'
          ? [data]
          : []);
  const out: NoDocumentEstado[] = [];
  for (const r of rows) {
    // KN3 — `fecha_iso` is the field GCP is adding; preferred when present.
    const fechaRaw = r?.fecha_iso ?? r?.fecha_publicacion ?? r?.fecha_fijacion ?? r?.fecha ?? null;
    const parsed = parseProviderFecha(fechaRaw);
    out.push({
      fecha: parsed.iso,
      fechaRaw: fechaRaw == null ? null : String(fechaRaw),
      fechaFormat: parsed.format,
      discardReason: parsed.reason,
      estadoNumero: r?.estado != null ? String(r.estado) : (r?.estado_numero != null ? String(r.estado_numero) : null),
      articleId: r?.articleId != null ? String(r.articleId) : (r?.article_id != null ? String(r.article_id) : null),
      httpStatus: typeof r?.http_status === 'number' ? r.http_status : null,
      bodyBytes: typeof r?.bytes === 'number' ? r.bytes : (typeof r?.body_bytes === 'number' ? r.body_bytes : null),
    });
  }
  return out;
}

// ── Fix B (Paso 3) — Re-scrape gate types ──
type RescrapeDecision = {
  triggered: boolean;
  reason:
    | 'gate_suppressed'
    | 'trigger_accepted'
    | 'trigger_error'
    | 'not_evaluated'
    | 'routing_skip_non_pp_category'
    | 'stored_channel_only'
    | 'follow_admitted_run'
    | 'read_native_daily_plan'
    | 'consume_certified_stored_read' | 'consume_persisted_partial_read';
  httpStatus?: number;
  error?: string;
  backendRunId?: string | null;
  traceId?: string | null;
};

const RESCRAPE_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours per work_item

/**
 * Check whether we may fire POST /procesar-radicado for this work_item.
 * Uses `cron_state` as a per-work-item cooldown ledger — SUPPRESS if the
 * last trigger was < RESCRAPE_COOLDOWN_MS ago. Best-effort: on read error
 * we default to ALLOW so a transient DB glitch cannot freeze re-scrapes.
 */
async function checkRescrapeGate(
  supabase: any,
  workItemId: string,
): Promise<{ allow: boolean; lastTriggeredAt: string | null; hoursSince: number | null; backendRunId?: string | null; backendAdmittedAt?: string | null; followupClosed?: boolean; pollCount?: number; readFailed?: boolean }> {
  const key = `pub_rescrape:${workItemId}`;
  try {
    const { data, error } = await supabase
      .from('cron_state')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    // Fail closed: an unreadable ledger may hide an open backend run, so it
    // must never be read as "no run" (which would allow a new POST).
    if (error) return { allow: false, lastTriggeredAt: null, hoursSince: null, readFailed: true };
    const lastIso = data?.value?.last_triggered_at as string | undefined;
    if (!lastIso) return { allow: true, lastTriggeredAt: null, hoursSince: null };
    const lastMs = Date.parse(lastIso);
    if (!Number.isFinite(lastMs)) return { allow: true, lastTriggeredAt: null, hoursSince: null };
    const deltaMs = Date.now() - lastMs;
    const hours = deltaMs / 3_600_000;
    return {
      allow: deltaMs >= RESCRAPE_COOLDOWN_MS,
      lastTriggeredAt: lastIso,
      hoursSince: Number(hours.toFixed(2)),
      backendRunId: typeof data?.value?.backend_run_id === 'string' ? data.value.backend_run_id : null,
      backendAdmittedAt: typeof data?.value?.backend_admitted_at === 'string' ? data.value.backend_admitted_at : null,
      followupClosed: data?.value?.followup_closed === true,
      pollCount: Number(data?.value?.poll_count ?? 0) || 0,
    };
  } catch (_e) {
    return { allow: false, lastTriggeredAt: null, hoursSince: null, readFailed: true };
  }
}

/**
 * Persist the gate ledger (best-effort). Called ONLY when we actually
 * fired the /procesar-radicado trigger, so the cooldown reflects real
 * upstream calls — not suppressed decisions.
 */
async function recordRescrapeTrigger(
  supabase: any,
  workItemId: string,
  radicado: string,
  decision: RescrapeDecision,
): Promise<void> {
  const key = `pub_rescrape:${workItemId}`;
  try {
    // Read current attempts counter for observability
    const { data: existing } = await supabase
      .from('cron_state')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    const attempts = ((existing?.value?.attempts as number | undefined) ?? 0) + 1;
    const admittedAt = decision.backendRunId && existing?.value?.backend_run_id === decision.backendRunId
      ? existing?.value?.backend_admitted_at ?? existing?.value?.last_triggered_at ?? new Date().toISOString()
      : decision.backendRunId ? new Date().toISOString() : null;
    const { error: ledgerError } = await supabase
      .from('cron_state')
      .upsert(
        {
          key,
          value: {
            last_triggered_at: new Date().toISOString(),
            radicado,
            attempts,
            last_decision: decision.reason,
            last_http_status: decision.httpStatus ?? null,
            last_error: decision.error ?? null,
            backend_run_id: decision.backendRunId ?? null,
            backend_admitted_at: admittedAt,
            trazabilidad_id: decision.traceId ?? null,
          },
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' } as any,
      );
    if (ledgerError) throw ledgerError;
  } catch (e: any) {
    console.warn(`[sync-pub] Failed to persist rescrape gate: ${e?.message}`);
  }
}

// ============= HELPERS =============

// P0-B.3 refusal counters (in-isolate, no telemetry rows).
const refusalCounters = { WORK_ITEM_DELETED: 0, MONITORING_DISABLED: 0 };

function jsonResponse(data: object, status: number = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/**
 * Best-effort attempt-row writer. ALWAYS write an external_sync_runs row for
 * publicaciones so CGP/eligible work items are never silently omitted from
 * observability — even on early empty/error returns. Never throws.
 */
async function writePublicacionesAttemptRow(
  supabase: any,
  workItem: any,
  workItemId: string,
  result: any,
  scheduled: boolean | undefined,
  isServiceRole: boolean,
  outcome: 'success' | 'empty' | 'error' | 'pending_upstream',
): Promise<void> {
  try {
    const invokedBy = (scheduled || isServiceRole) ? 'CRON' : 'MANUAL';
    const ppAttempted = result?.source_only !== 'samai_estados' && resolveProviders(workItem?.workflow_type).estados.includes('PP');
    const status =
      outcome === 'error' ? 'FAILED'
      : outcome === 'pending_upstream' ? 'PENDING_UPSTREAM'
      : result?.source_only === 'samai_estados' ? 'PARTIAL'
      : outcome === 'empty' ? 'SUCCESS'
      : 'SUCCESS';
    await supabase.from('external_sync_runs').insert({
      work_item_id: workItemId,
      organization_id: workItem?.organization_id,
      invoked_by: invokedBy,
      trigger_source: 'sync-publicaciones-by-work-item',
      started_at: new Date(Date.now() - (result?.provider_latency_ms || 0)).toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: result?.provider_latency_ms || 0,
      status,
      // chk_failed_run_declares_reason — a FAILED run must always name a cause,
      // otherwise the insert is rejected and the failure vanishes from history.
      error_code: status === 'FAILED'
        ? (result?.error_code || result?.result_code || 'UNSPECIFIED_ERROR')
        : (outcome === 'pending_upstream' ? (result?.error_code || 'PENDING_UPSTREAM') : null),
      provider_attempts: canonicalizeAttemptsForPersist([
        {
          provider: 'publicaciones',
          data_kind: 'ESTADOS',
          // BB2 — PP is NOT in the CPACA estados chain. Recording a
          // 'publicaciones' attempt as success/empty for CPACA mislabels the
          // provenance of a read that never happened; declare the skip.
          status: ppAttempted
            ? outcome
            : 'skipped',
          // A routing skip is NOT a failed read.
          outcome: ppAttempted
            ? persistedProviderOutcome({ status: outcome, resultCode: result?.result_code, insertedCount: result?.inserted_count })
            : (result?.source_only === 'samai_estados' ? 'SKIPPED_CHANNEL_NOT_REQUESTED' : 'ROUTING_SKIP_PP_NOT_IN_CHAIN'),

          result_code: ppAttempted
            ? result?.result_code
            : (result?.source_only === 'samai_estados' ? 'SKIPPED_CHANNEL_NOT_REQUESTED' : 'ROUTING_SKIP_PP_NOT_IN_CHAIN'),
          latency_ms: ppAttempted ? (result?.provider_latency_ms || 0) : 0,
          inserted_count: ppAttempted ? (result?.inserted_count || 0) : 0,
          skipped_count: ppAttempted ? (result?.skipped_count || 0) : 0,
          backend_trace: ppAttempted ? (result?.backend_trace ?? null) : null,
          pp_window: ppAttempted ? (result?.pp_window ?? null) : null,
        },

        // TUTELA UNION / CPACA: include SAMAI_ESTADOS attempt when present so
        // every early-return path (empty / error) still records per-provider
        // trace evidence for audit ("cuántos trajo cada proveedor").
        ...(result?.samai_estados_summary?.called
          ? [{
              provider: 'samai_estados',
              data_kind: 'ESTADOS',
              status: result.samai_estados_summary.status || 'unknown',
              outcome: persistedProviderOutcome({
                status: result.samai_estados_summary.status,
                resultCode: result.samai_estados_summary.contract_mismatch ? 'PENDING_UPSTREAM' : result?.result_code,
                insertedCount: result.samai_estados_summary.merged_new,
              }),
              http_status: result.samai_estados_summary.http_status,
              latency_ms: result.samai_estados_summary.duration_ms || 0,
              raw_count: result.samai_estados_summary.raw_count,
              merged_new: result.samai_estados_summary.merged_new,
              contract_mismatch: result.samai_estados_summary.contract_mismatch || false,
              error: result.samai_estados_summary.error,
            }]
          : []),
      ]),
      total_inserted_pubs: result?.inserted_count || 0,
      total_skipped_pubs: result?.skipped_count || 0,
      error_message: result?.errors?.length ? result.errors.join('; ').slice(0, 500) : null,
      details: result?.samai_estados_summary
        ? { samai_estados: result.samai_estados_summary, daily_trace_id: result.daily_trace_id,
            ...(result.source_only ? {source_only:result.source_only, aggregate_scope_complete:false} : {}) }
        : {},
    });
  } catch (_e) { /* best-effort */ }
}

/**
 * Iteration 62 / LR1 — schedule the estados re-check.
 *
 * `pendingUpstream=true` means the provider accepted the radicado and has not
 * delivered yet. That justifies fast re-query ONLY inside the first hour
 * (+10min, +30min); afterwards the provider's own cycle is daily, so the queue
 * worker falls back to 24h. The attempt ceiling is 4 and is NEVER raised here:
 * a ceiling that the condition it bounds can lift is not a ceiling (LR1(b)).
 */
async function schedulePubRecheck(
  supabase: any,
  workItemId: string,
  workItem: any,
  radicado: string,
  result: any,
  pendingUpstream: boolean,
): Promise<void> {
  try {
    const retryDelayMs = pendingUpstream ? 10 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const maxAttempts = pendingUpstream ? 4 : 2;
    const nextRunAt = new Date(Date.now() + retryDelayMs).toISOString();
    const { data: existingRetry } = await (supabase.from('sync_retry_queue') as any)
      .select('id, attempt, max_attempts')
      .eq('work_item_id', workItemId)
      .eq('kind', 'PUB_RETRY')
      .maybeSingle();

    if (!existingRetry) {
      await (supabase.from('sync_retry_queue') as any).insert({
        work_item_id: workItemId,
        organization_id: workItem?.organization_id,
        radicado,
        kind: 'PUB_RETRY',
        provider: 'publicaciones',
        attempt: 1,
        max_attempts: maxAttempts,
        next_run_at: nextRunAt,
        last_error_code: pendingUpstream ? 'PENDING_UPSTREAM' : (result?.result_code || 'SUCCESS_EMPTY'),
        last_error_message: pendingUpstream
          ? 'Auto-scheduled 10min re-check: upstream was still processing the radicado'
          : 'Auto-scheduled 24h re-check after empty estados response',
      });
      console.log(`[sync-pub] Enqueued PUB_RETRY for ${workItemId} → next_run_at=${nextRunAt}`);
    } else if (pendingUpstream) {
      // Pull an existing (slow) re-check forward — the provider is warm now.
      // max_attempts is deliberately NOT touched: the existing ceiling stands,
      // so repeated PENDING_UPSTREAM can never extend the budget it consumes.
      await (supabase.from('sync_retry_queue') as any)
        .update({
          next_run_at: nextRunAt,
          last_error_code: 'PENDING_UPSTREAM',
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingRetry.id)
        .gt('next_run_at', nextRunAt);
    }
  } catch (retryErr: any) {
    console.warn('[sync-pub] Failed to enqueue PUB_RETRY (non-blocking):', retryErr?.message);
  }
}


/**
 * ITERATION 21 — every non-2xx must carry a diagnosable body.
 * Shape: { error, stage, radicado, pg_message } plus legacy code/message.
 */
function errorResponse(
  code: string,
  message: string,
  status: number = 400,
  extra: { stage?: string; radicado?: string | null; pg_message?: string | null } = {},
): Response {
  return jsonResponse({
    ok: false,
    error: code,
    code,
    message,
    stage: extra.stage ?? 'unknown',
    radicado: extra.radicado ?? null,
    pg_message: extra.pg_message ?? null,
    timestamp: new Date().toISOString(),
  }, status);
}

function isValidRadicado(radicado: string): boolean {
  const normalized = normalizeRadicado(radicado);
  return normalized.length === 23;
}

/**
 * Normalize radicado input:
 * - Trims whitespace
 * - If starts with 'T' (tutela code), keeps the 'T' prefix and removes spaces
 * - Otherwise removes all non-digits
 */
function normalizeRadicado(radicado: string): string {
  if (!radicado) return '';
  const trimmed = radicado.trim();
  
  // Tutela codes start with T followed by digits
  if (/^[Tt]\d/.test(trimmed)) {
    return trimmed.toUpperCase().replace(/\s+/g, '');
  }
  
  // Standard radicado: remove all non-digits
  return trimmed.replace(/\D/g, '');
}

function parseDate(dateStr: string | undefined | null): string | null {
  if (!dateStr) return null;
  
  // If already ISO format, return as-is
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    return dateStr.slice(0, 10);
  }
  
  const patterns = [
    /^(\d{2})\/(\d{2})\/(\d{4})$/,
    /^(\d{2})-(\d{2})-(\d{4})$/,
  ];

  for (const pattern of patterns) {
    const match = dateStr.match(pattern);
    if (match) {
      return `${match[3]}-${match[2]}-${match[1]}`;
    }
  }

  // Spanish long form: "3-julio-2026", "18-junio-2026", "3 de julio de 2026"
  const spanishLong = dateStr.match(/^(\d{1,2})[\s-]+(?:de\s+)?([A-Za-zñÑáéíóúÁÉÍÓÚ]+)[\s-]+(?:de\s+)?(\d{4})$/);
  if (spanishLong) {
    const day = spanishLong[1].padStart(2, '0');
    const month = SPANISH_MONTHS[spanishLong[2].toUpperCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')];
    if (month) return `${spanishLong[3]}-${month}-${day}`;
  }

  return null;
}

/**
 * Calculate the next business day after a given date
 * In Colombian legal terms, términos begin the day AFTER fecha_desfijacion
 * Skip weekends (Saturday = 6, Sunday = 0)
 */
function calculateNextBusinessDay(dateStr: string | undefined | null): string | null {
  const parsed = parseDate(dateStr);
  if (!parsed) return null;
  
  const d = new Date(parsed + 'T12:00:00Z');
  d.setDate(d.getDate() + 1);
  
  // Skip weekends (0 = Sunday, 6 = Saturday)
  while (d.getDay() === 0 || d.getDay() === 6) {
    d.setDate(d.getDate() + 1);
  }
  
  return d.toISOString().split('T')[0];
}

// Spanish month names for date extraction from titles
const SPANISH_MONTHS: Record<string, string> = {
  'ENERO': '01', 'FEBRERO': '02', 'MARZO': '03', 'ABRIL': '04',
  'MAYO': '05', 'JUNIO': '06', 'JULIO': '07', 'AGOSTO': '08',
  'SEPTIEMBRE': '09', 'OCTUBRE': '10', 'NOVIEMBRE': '11', 'DICIEMBRE': '12'
};

/**
 * Extract date from title - handles multiple formats:
 * - "003Estados20260122.pdf" → 2026-01-22 (YYYYMMDD in filename)
 * - "REGISTRO 1 DE JULIO DE 2024.pdf" → 2024-07-01 (Spanish format)
 * - "22/01/2026" → 2026-01-22 (DD/MM/YYYY)
 */
function extractDateFromTitle(title: string): string | undefined {
  if (!title) return undefined;

  // Pattern 1: "XXXEstadosYYYYMMDD.pdf" (e.g., "003Estados20260122.pdf")
  const yyyymmddMatch = title.match(/(?<!\d)(20[2-3]\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\.pdf/i);
  if (yyyymmddMatch) {
    const year = parseInt(yyyymmddMatch[1]);
    const month = parseInt(yyyymmddMatch[2]);
    const day = parseInt(yyyymmddMatch[3]);
    if (year >= 2020 && year <= 2030 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${yyyymmddMatch[1]}-${yyyymmddMatch[2]}-${yyyymmddMatch[3]}`;
    }
  }

  // Pattern 2: "YYYYMMDD" anywhere in string
  const yyyymmddAnywhere = title.match(/(?<!\d)(20[2-3]\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/);
  if (yyyymmddAnywhere) {
    return `${yyyymmddAnywhere[1]}-${yyyymmddAnywhere[2]}-${yyyymmddAnywhere[3]}`;
  }

  // Pattern 3: "DD DE MONTH_NAME DE YYYY" (Spanish)
  const spanishMatch = title.match(/(\d{1,2})\s+(?:DE\s+)?(\w+)\s+(?:DE\s+)?(\d{4})/i);
  if (spanishMatch) {
    const day = spanishMatch[1].padStart(2, '0');
    const monthName = spanishMatch[2].toUpperCase();
    const year = spanishMatch[3];
    const month = SPANISH_MONTHS[monthName];
    if (month) return `${year}-${month}-${day}`;
  }

  // Pattern 4: "DD/MM/YYYY" or "DD-MM-YYYY"
  const slashMatch = title.match(/(\d{2})[\/\-](\d{2})[\/\-](\d{4})/);
  if (slashMatch) {
    return `${slashMatch[3]}-${slashMatch[2]}-${slashMatch[1]}`;
  }

  return undefined;
}

/**
 * Extract the "fecha del auto" from a texto_auto blob. The judicial texts
 * typically contain phrases like:
 *   "Pasa a Despacho ... hoy 02 de julio de 2026"
 *   "A despacho hoy 17 de junio de 2026"
 *   "Pereira, ... diecisiete (17) de junio de dos mil veintiséis (2026)"
 * The most reliable signal is the "(DD)" or "DD de mes" near the closing of
 * the header/salutation. We scan for "DD de mes de YYYY" (or bare 4-digit year)
 * and return the LAST match — that's usually the auto's own date, not older
 * dates cited within the ruling body.
 */
function extractAutoDateFromText(texto: unknown): string | null {
  if (!texto || typeof texto !== 'string') return null;
  const src = texto
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const re = /(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\s+de\s+(?:dos\s+mil\s+\w+\s*(?:\((\d{4})\))?|(\d{4}))/g;
  let last: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) last = m;
  if (!last) return null;
  const day = last[1].padStart(2, '0');
  const month = SPANISH_MONTHS[last[2].toUpperCase()];
  const year = last[3] || last[4];
  if (!month || !year) return null;
  return `${year}-${month}-${day}`;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function isProxyPdfUrl(url: string | null | undefined): boolean {
  return !!url && /https:\/\/publicaciones-procesales-api-[^/]+\/pdf\//i.test(url);
}

function isLegacyPortalUrl(url: string | null | undefined): boolean {
  return !!url && /ramajudicial\.gov\.co/i.test(url);
}

function normalizeLooseTitle(title: string | null | undefined): string {
  return (title || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\.pdf$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function dateOnly(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 10) return null;
  return value.slice(0, 10);
}

function findDocumentByType(raw: any, type: string): any | null {
  if (!Array.isArray(raw?.documentos_pdf)) return null;
  const expected = type.toLowerCase();
  return raw.documentos_pdf.find((doc: any) => {
    const docType = (doc?.tipo || '').toString().toLowerCase();
    const title = (doc?.titulo || '').toString().toLowerCase();
    return docType === expected || title.includes(expected);
  }) || null;
}

// ITERATION 22 — `buildEstadoPublicationFromActuacion` /
// `buildIndividualPublicationFromActuacion` moved verbatim into
// `_shared/canonicalPublicacionMapper.ts` (`explodeProviderPublicaciones`).
// Do NOT reintroduce a local copy: two mappers = two fingerprints = phantom
// bridge gaps (iteration 21/22 root cause).

async function refreshLegacyPdfRowsForProxy(
  supabase: any,
  workItemId: string,
  organizationId: string,
  fingerprint: string,
  pub: PublicacionV3,
  parsedFecha: string | null,
): Promise<string[]> {
  if (!isProxyPdfUrl(pub.pdf_url)) return [];

  const incomingTitle = normalizeLooseTitle(pub.titulo);
  const incomingDate = parsedFecha || parseDate(pub.fecha_estado_raw) || extractDateFromTitle(pub.titulo || '') || null;

  const { data: candidates, error } = await supabase
    .from('work_item_publicaciones')
    .select('id,title,fecha_fijacion,pdf_url,hash_fingerprint')
    .eq('work_item_id', workItemId)
    .eq('is_archived', false)
    .limit(100);

  if (error || !Array.isArray(candidates)) {
    if (error) console.warn(`[sync-pub] legacy pdf refresh lookup failed: ${error.message}`);
    return [];
  }

  const matched = candidates.filter((row: any) => {
    if (!isLegacyPortalUrl(row?.pdf_url)) return false;
    const existingTitle = normalizeLooseTitle(row?.title);
    const existingDate = dateOnly(row?.fecha_fijacion) || extractDateFromTitle(row?.title || '');
    return row?.hash_fingerprint === fingerprint ||
      (!!incomingTitle && existingTitle === incomingTitle) ||
      (!!incomingDate && existingDate === incomingDate && (
        !incomingTitle || !existingTitle || incomingTitle.includes(existingTitle) || existingTitle.includes(incomingTitle)
      ));
  });

  const refreshedIds: string[] = [];
  for (const row of matched) {
    const { error: updateError } = await supabase
      .from('work_item_publicaciones')
      .update({
        pdf_url: pub.pdf_url,
        pdf_available: true,
        last_seen_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id);

    if (updateError) {
      console.warn(`[sync-pub] legacy pdf refresh update failed for ${row.id}: ${updateError.message}`);
      continue;
    }

    refreshedIds.push(row.id);

    try {
      const filename = (pub.pdf_url!.split('/').pop() || pub.titulo || 'attachment.pdf').slice(0, 255);
      // LS1(a) — a URL refresh may only touch a row that has NOT concluded.
      // 'failed' and 'skipped' are terminal: their budget was spent, and a
      // re-sync is not a decision to spend more.
      await supabase
        .from('estado_attachment_queue')
        .update({
          remote_url: pub.pdf_url,
          next_retry_at: new Date().toISOString(),
        })
        .eq('publicacion_id', row.id)
        .neq('remote_url', pub.pdf_url)
        .eq('status', 'pending');

      // LS1(a)/(c) — insert-if-absent ONLY. On conflict the existing row keeps
      // its status and its attempt_count: an exhausted or SOURCE_RETENTION_EXPIRED
      // row is never revived by a routine sync.
      await supabase
        .from('estado_attachment_queue')
        .upsert({
          work_item_id: workItemId,
          publicacion_id: row.id,
          organization_id: organizationId,
          remote_url: pub.pdf_url,
          filename,
          status: 'pending',
          attempt_count: 0,
          max_attempts: 5,
          next_retry_at: new Date().toISOString(),
        }, { onConflict: 'publicacion_id,remote_url', ignoreDuplicates: true } as any);
    } catch (queueErr: any) {
      console.warn(`[sync-pub] legacy pdf refresh queue update failed for ${row.id}: ${queueErr?.message}`);
    }
  }

  if (refreshedIds.length > 0) {
    console.log(`[sync-pub] 🔁 Refreshed ${refreshedIds.length} legacy portal pdf_url row(s) to proxy for ${pub.titulo}`);
  }
  return refreshedIds;
}

/**
 * Try POST /procesar-radicado as final fallback for the pp-scraper v3.1.0 API.
 */
export async function tryProcesarFallback(
  baseUrl: string,
  radicado: string,
  headers: Record<string, string>
): Promise<FetchResultV3 | null> {
  const startTime = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60_000);
  baseUrl = baseUrl.replace(/\/+$/, '');
  const procesarUrl = `${baseUrl}/procesar-radicado`;

  // JN4 — the ack is KEPT, always, including the empty one. We store the
  // verdict verbatim (run_status, enumeracion[]) and do not interpret it.
  const ack = (over: Partial<ProcesarAck>): ProcesarAck => ({
    endpoint: '/procesar-radicado',
    url: procesarUrl,
    radicado,
    http_status: null,
    latency_ms: Date.now() - startTime,
    run_status: null,
    enumeracion: null,
    body: null,
    body_bytes: 0,
    parse_error: null,
    transport_error: null,
    ...over,
  });

  try {
    console.log(`[sync-pub] Trying POST /procesar-radicado`);

    const procesarResponse = await fetch(procesarUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ radicado }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    // Read the body ONCE, as text, before any branch can discard it.
    let rawText = '';
    try {
      rawText = await procesarResponse.text();
    } catch (readErr: any) {
      rawText = '';
      console.warn(`[sync-pub] /procesar-radicado body unreadable: ${readErr?.message}`);
    }
    let procesarData: any = null;
    let parseError: string | null = null;
    if (rawText.length > 0) {
      try {
        procesarData = JSON.parse(rawText);
      } catch (jsonErr: any) {
        parseError = jsonErr?.message ?? 'JSON parse failed';
      }
    }
    const procesarAck = ack({
      http_status: procesarResponse.status,
      run_status: typeof procesarData?.run_status === 'string' ? procesarData.run_status : null,
      enumeracion: Array.isArray(procesarData?.enumeracion) ? procesarData.enumeracion : null,
      body: procesarData ?? (rawText ? { _raw: rawText.slice(0, 20000) } : {}),
      body_bytes: rawText.length,
      parse_error: parseError,
    });
    console.log(
      `[sync-pub][jn4] procesar ack radicado=${radicado} http=${procesarResponse.status} ` +
        `run_status=${procesarAck.run_status ?? 'null'} enumeracion=${procesarAck.enumeracion?.length ?? 'null'} bytes=${rawText.length}`,
    );

    if (!procesarResponse.ok) {
      const detail = typeof procesarData?.detail === 'string' ? `: ${procesarData.detail.slice(0, 200)}` : '';
      return { ok: false, publicaciones: [], error: `HTTP ${procesarResponse.status}${detail}`,
        latencyMs: Date.now() - startTime, httpStatus: procesarResponse.status,
        found: false, resultCode: 'ERROR', procesarAck };
    }

    if (procesarResponse.status === 202) {
      const admission = durableVerdict(202, procesarData);
      const runId = admission.runId;
      const wrongCase = procesarData?.radicado != null && procesarData.radicado !== radicado;
      if (!runId || wrongCase || (admission.kind === 'error' && !terminalDurableRun(procesarData, radicado, runId))) {
        return { ok: false, publicaciones: [], found: false, resultCode: 'ERROR',
          error: admission.kind === 'error' ? admission.reason : 'PP_RUN_ID_INVALID_OR_MISMATCH',
          latencyMs: Date.now() - startTime, httpStatus: 202, procesarAck };
      }
      // Poll exactly once. The immediate and scheduled callers consume the same
      // observation; the admission receipt remains separate from the stored read.
      const result = await followAdmittedRun(radicado, baseUrl, headers, runId);
      return { ...result, latencyMs: Date.now() - startTime, httpStatus: 202, procesarAck };
    }

    const extracted = extractPublicacionesFromResponse(procesarData, Date.now() - startTime);
    if (extracted.publicaciones.length === 0 && extracted.resultCode !== 'SUCCESS') {
      return {
        ok: true,
        publicaciones: [],
        error: 'PP_RESPONSE_NOT_CERTIFIED',
        latencyMs: Date.now() - startTime,
        httpStatus: procesarResponse.status,
        found: false,
        resultCode: 'NO_DATA',
        readIncomplete: true,
        procesarAck,
      };
    }

    return { ...extracted, readIncomplete: procesarData?.consulta_completa !== true || procesarData?.persistencia_completa !== true, procesarAck };

    
  } catch (err: any) {
    clearTimeout(timeoutId);
    const latencyMs = Date.now() - startTime;
    const message = err?.message || String(err);
    // JN4 — a transport failure is also an ack we keep: no body, but the
    // endpoint, the latency and the failure mode are recorded.
    const procesarAck = ack({ latency_ms: latencyMs, transport_error: message });
    if (err?.name === 'AbortError') {
      return { ok: false, publicaciones: [], error: 'PP_ADMISSION_TIMEOUT: durable acceptance not confirmed',
        latencyMs, found: false, resultCode: 'ERROR', procesarAck };
    }

    if (message.toLowerCase().includes('connection refused')) {
        return {
          ok: false,
          publicaciones: [],
          error: `Connection refused: ${message}`,
          latencyMs,
          httpStatus: 503,
          found: false,
          resultCode: 'ERROR',
          procesarAck,
        };
      }

    console.warn(`[sync-pub] /procesar-radicado fallback error:`, err);
    return {
      ok: false,
      publicaciones: [],
      error: message,
      latencyMs,
      found: false,
      resultCode: 'ERROR',
      procesarAck,
    };
  }
}

// ============= v3 SYNCHRONOUS API FETCH =============

/**
 * Fetch publications using v3 synchronous API
 * 
 * Strategy: Call /historico/{radicado} directly (synchronous scraping)
 * This may take 10-90 seconds as it scrapes Rama Judicial live.
 * If that route is not available, try POST /procesar-radicado.
 */
/**
 * Fetch a single endpoint with timeout and retry
 */
async function fetchWithTimeoutAndRetry(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number = 45000,
  maxAttempts: number = 2,
): Promise<{ ok: boolean; response?: Response; error?: string; latencyMs: number; httpStatus?: number }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const startMs = Date.now();

    try {
      console.log(`[sync-pub] Attempt ${attempt}/${maxAttempts}: ${url}`);
      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const latencyMs = Date.now() - startMs;

      if (response.ok) {
        return { ok: true, response, latencyMs, httpStatus: response.status };
      }

      if (response.status === 404) {
        console.log(`[sync-pub] 404 from ${url}`);
        return { ok: false, error: `HTTP 404`, latencyMs, httpStatus: 404 };
      }

      // Server error — retry after delay
      if (response.status >= 500 && attempt < maxAttempts) {
        console.log(`[sync-pub] ${response.status} from ${url}, retrying in 3s...`);
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }

      return { ok: false, error: `HTTP ${response.status}`, latencyMs, httpStatus: response.status };
    } catch (error: any) {
      clearTimeout(timeoutId);
      const latencyMs = Date.now() - startMs;
      if (error.name === 'AbortError') {
        console.error(`[sync-pub] Timeout on ${url} attempt ${attempt} after ${timeoutMs}ms`);
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        return { ok: false, error: `TIMEOUT after ${timeoutMs}ms`, latencyMs };
      }
      return { ok: false, error: error.message || 'Network error', latencyMs };
    }
  }
  return { ok: false, error: 'All attempts exhausted', latencyMs: 0 };
}

/**
 * KJ3 — the literal /historico read, kept on EVERY pass.
 * Persistence used to run only when a /procesar-radicado ack existed, and the
 * nightly never calls that route: the table held 5 rows while we believed we
 * were storing bodies. The read is now captured unconditionally.
 */
export type HistoricoRead = {
  endpoint: string;
  url: string;
  radicado: string;
  http_status: number | null;
  latency_ms: number;
  body: unknown;
  body_bytes: number;
  payload_count: number;
  parse_error: string | null;
  transport_error: string | null;
};

/**
 * Follow-up of an already admitted durable run: one bounded GET /runs/{id}
 * (plus the certified /historico read when it reports completion). Never
 * POSTs a new extraction — the stored run is the only work being tracked.
 */
export async function followAdmittedRun(
  radicado: string, baseUrl: string, credentials: string | Record<string, string>, runId: string,
): Promise<FetchResultV3> {
  const startTime = Date.now();
  const headers = typeof credentials === 'string'
    ? { 'x-api-key': credentials, 'Content-Type': 'application/json' }
    : credentials;
  const polledAt = new Date().toISOString();
  const status = await fetchWithTimeoutAndRetry(`${baseUrl}/runs/${runId}`, headers, 5000, 1);
  let body: unknown = null;
  if (status.ok && status.response) { try { body = await status.response.json(); } catch { body = null; } }
  const runStatusRead = { run_id: runId, http_status: status.httpStatus ?? null, body, polled_at: polledAt,
    error: status.ok ? (body === null ? 'PP_RUN_STATUS_INVALID_JSON' : null) : (status.error ?? 'unavailable') };
  const base = { publicaciones: [] as PublicacionV3[], latencyMs: 0, found: false, runStatusRead };
  const pending = (reason: string): FetchResultV3 => ({ ...base, ok: true, error: reason, latencyMs: Date.now() - startTime,
    httpStatus: status.httpStatus ?? undefined, resultCode: 'NO_DATA', readIncomplete: true });
  const failed = (reason: string): FetchResultV3 => ({ ...base, ok: false, error: reason, latencyMs: Date.now() - startTime,
    httpStatus: status.httpStatus ?? undefined, resultCode: 'ERROR' });
  if (!status.ok || !status.response) {
    // 4xx (unknown run, unauthorized) is explicit failure; transport is pending.
    if (status.httpStatus && status.httpStatus >= 400 && status.httpStatus < 500) return failed(`PP_RUN_STATUS_HTTP ${status.httpStatus}`);
    return pending(`PP_RUN_STATUS_PENDING: ${status.error ?? 'unavailable'}`);
  }
  if (body === null) return failed('PP_RUN_STATUS_INVALID_JSON');
  const parent = body as Record<string, unknown>;
  if (parent.backend_run_id !== runId || (parent.radicado != null && parent.radicado !== radicado)) {
    return failed('PP_RUN_ID_INVALID_OR_MISMATCH');
  }
  const parentVerdict = durableVerdict(status.httpStatus ?? 200, parent, runId);
  if (parentVerdict.kind === 'error' && !(parent.estado === 'PARCIAL' && terminalDurableRun(parent, radicado, runId))) {
    return failed(parentVerdict.reason);
  }
  const daily = completedDailyReference(parent, radicado);
  const parentPartial = mayReadPartialHistory(parent, radicado, runId);
  const partialDaily = !daily && !parentPartial && parent.estado === 'PARCIAL'
    ? partialDailyReference(parent, radicado) : null;
  const readRunId = String(daily?.backend_run_id ?? partialDaily?.backend_run_id ?? runId);
  const verdict = daily ? durableVerdict(200, daily, readRunId) : parentVerdict;
  const partial = !daily && (parentPartial || !!partialDaily);
  if (!partial && verdict.kind === 'error') return failed(verdict.reason);
  if (!partial && verdict.kind === 'pending') return pending(verdict.reason);
  const url = `${baseUrl}/historico/${radicado}?backend_run_id=${readRunId}`;
  const history = await fetchWithTimeoutAndRetry(url, headers, 5000, 1);
  if (!history.ok || !history.response) return pending(`PP_HISTORY_PENDING: ${history.error ?? 'unavailable'}`);
  let historyData: unknown;
  try { historyData = await history.response.json(); } catch { return pending('PP_HISTORY_INVALID_JSON'); }
  const persistedPartial = partial ? matchingPartialHistory(historyData, radicado, readRunId, partialDaily) : null;
  if (partialDaily && persistedPartial?.accepted === 0 && parentVerdict.kind === 'error') return failed(parentVerdict.reason);
  if (partial ? !persistedPartial : (!matchingCompletedHistory(readRunId, historyData, radicado) || !publicSnapshotCompleted(historyData)))
    return pending('PP_HISTORY_NOT_CERTIFIED_OR_RUN_MISMATCH');
  const extracted = extractPublicacionesFromResponse(persistedPartial?.body ?? historyData, Date.now() - startTime);
  const historicoRead: HistoricoRead = { endpoint: 'GET /historico/{radicado}', url, radicado,
    http_status: history.httpStatus ?? 200, latency_ms: Date.now() - startTime, body: historyData,
    body_bytes: JSON.stringify(historyData).length, payload_count: extracted.publicaciones.length,
    parse_error: null, transport_error: null };
  return persistedPartial
    ? { ...extracted, readIncomplete: true, durableCompleted: false, historicoRead, runStatusRead,
        error: 'PP_PERSISTED_POSITIVES_WITH_INCOMPLETE_COVERAGE',
        persistedPartial: { backendRunId: readRunId, accepted: persistedPartial.accepted, rejected: persistedPartial.rejected, sourceObservedAt: persistedPartial.sourceObservedAt } }
    : { ...extracted, durableCompleted: true, historicoRead, runStatusRead };
}

/** Trusted, explicit replay of an already completed historical window.
 * Two GETs only; this path never calls the provider's extraction endpoint. */
export async function readStoredHistoricalRun(radicado: string, baseUrl: string, apiKey: string, window: HistoricalWindow) {
  const started = Date.now();
  const headers = { 'x-api-key':apiKey, 'Content-Type':'application/json' };
  const status = await fetchWithTimeoutAndRetry(`${baseUrl}/runs/${window.backend_run_id}`, headers, 5000, 1);
  if (!status.ok || !status.response) throw new Error('PP_HISTORICAL_RUN_UNAVAILABLE');
  const run = await status.response.json().catch(() => null);
  if (run?.radicado !== radicado || durableVerdict(status.httpStatus ?? 200,run,window.backend_run_id).kind !== 'complete' ||
      run.persistencia_completa !== true || run.alcance_efectivo_acreditado !== true ||
      run.checkpoint?.desde !== window.desde || run.checkpoint?.hasta !== window.hasta) {
    throw new Error('PP_HISTORICAL_RUN_UNCERTIFIED');
  }
  const url = `${baseUrl}/historico/${radicado}?live=false&backend_run_id=${window.backend_run_id}`;
  const response = await fetchWithTimeoutAndRetry(url,headers,5000,1);
  if (!response.ok || !response.response) throw new Error('PP_HISTORICAL_READ_UNAVAILABLE');
  const body = await response.response.json().catch(() => null);
  const certified = certifiedHistoricalRows(run,body,radicado,window);
  if (!certified) throw new Error('PP_HISTORICAL_READ_UNCERTIFIED_OR_UNATTRIBUTED');
  const extracted = extractPublicacionesFromResponse(certified.body,Date.now()-started);
  const historicoRead: HistoricoRead = { endpoint:'GET /historico/{radicado}',url,radicado,
    http_status:response.httpStatus ?? 200,latency_ms:Date.now()-started,body:certified.body,
    body_bytes:JSON.stringify(certified.body).length,payload_count:extracted.publicaciones.length,
    parse_error:null,transport_error:null };
  return { fetchResult:{ ...extracted, historicoRead } as FetchResultV3,
    accepted:certified.accepted,outside:certified.outside,sourceObservedAt:certified.sourceObservedAt };
}

export async function fetchPublicaciones(
  radicado: string,
  baseUrl: string,
  apiKey: string,
  rescrapeGate?: { allow: boolean; onDecision?: (decision: RescrapeDecision) => void },
): Promise<FetchResultV3> {
  const capture: { read: HistoricoRead | null } = { read: null };
  let res = await fetchPublicacionesInner(radicado, baseUrl, apiKey, rescrapeGate, capture);
  const observedBody = res.procesarAck?.body ?? capture.read?.body;
  // The stored feed is data, not proof that today's source read completed.
  // The durable reader binds its completion certificate to a run and radicado.
  if (res.ok && !res.durableCompleted && !res.procesarAck && capture.read?.body) {
    const stored = capture.read.body as Record<string, unknown>;
    const runId = typeof stored.backend_run_id === 'string' ? stored.backend_run_id : '';
    if (!runId || !matchingCompletedHistory(runId, stored, radicado)) res.readIncomplete = true;
  }
  if (res.ok && !res.durableCompleted && (res.readIncomplete || publicSnapshotIncomplete(observedBody))) {
    if (rescrapeGate?.allow && !res.procesarAck && !res.nativeDailyRunId) {
      const refreshed = await tryProcesarFallback(baseUrl, radicado, { 'x-api-key': apiKey, 'Content-Type': 'application/json' });
      if (refreshed) res = { ...refreshed, publicaciones: refreshed.publicaciones.length ? refreshed.publicaciones : res.publicaciones };
      rescrapeGate.onDecision?.({ triggered: true, reason: refreshed?.ok ? 'trigger_accepted' : 'trigger_error', httpStatus: refreshed?.httpStatus, error: refreshed?.error, backendRunId: String(refreshed?.procesarAck?.body?.backend_run_id ?? '') || null, traceId: String(refreshed?.procesarAck?.body?.trazabilidad_id ?? '') || null });
    }
    if (!res.durableCompleted) res.readIncomplete = !!res.readIncomplete || publicSnapshotIncomplete(res.procesarAck?.body ?? observedBody);
  }
  return res.historicoRead ? res : capture.read ? { ...res, historicoRead: capture.read } : res;
}

/** A closed app ticket may refer to an older window. Prefer the provider's
 * native run for today, retaining the closed ticket as a legacy fallback. */
export async function readStoredDailyPublicaciones(
  radicado: string, baseUrl: string, apiKey: string, day: string | undefined, closedRunId?: string | null,
): Promise<FetchResultV3> {
  const stored = await fetchPublicaciones(radicado, baseUrl, apiKey, { allow: false });
  if (stored.nativeDailyRunId || stored.persistedPartial || certifiedStoredPPHistory(stored, radicado, day)) return stored;

  const history = stored.historicoRead?.body as { plan_diario?: { publica?: unknown } } | undefined;
  const daily = completedDailyReference({ radicado, consulta_diaria: history?.plan_diario?.publica }, radicado);
  const runId = daily ? String(daily.backend_run_id) : closedRunId;
  return runId ? followAdmittedRun(radicado, baseUrl, apiKey, runId) : stored;
}

async function fetchPublicacionesInner(
  radicado: string,
  baseUrl: string,
  apiKey: string,
  rescrapeGate: { allow: boolean; onDecision?: (decision: RescrapeDecision) => void } | undefined,
  capture: { read: HistoricoRead | null },
): Promise<FetchResultV3> {

  const startTime = Date.now();
  const headers: Record<string, string> = {
    'x-api-key': apiKey,
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };

  // Clean base URL
  const cleanBaseUrl = baseUrl.replace(/\/+$/, '');

  // pp-scraper v3.1.0 route contract (verified by OpenAPI):
  //   GET /historico/{radicado}
  // Legacy /snapshot, /search and /buscar routes return 404 on this service.
  const endpoints = [
    `${cleanBaseUrl}/historico/${radicado}`,
  ];

  const endpointStatuses: Array<number | null> = [];

  // Track the last successful /historico empty response so we can decide
  // whether to fire the /procesar-radicado deep-scrape trigger below.
  // Historically the code only triggered when /historico returned 404 or
  // all endpoints failed — but PP frequently answers 200 with an EMPTY
  // publicaciones list when it has never scraped the radicado. In that
  // case the estados feed stayed empty forever because no deep-scrape
  // was ever kicked off. Doctor's rule: on 200-empty from /historico we
  // also fall through to /procesar-radicado (gated), and if that too is
  // empty we return NO_DATA cleanly. The NEXT scheduled sync picks up
  // whatever the trigger produced.
  let historicoEmptyResult: FetchResultV3 | null = null;

  for (const url of endpoints) {
    const result = await fetchWithTimeoutAndRetry(url, headers, 30000, 1);
    endpointStatuses.push(result.httpStatus ?? null);

    if (result.ok && result.response) {
      const bodyText = await result.response.text();
      let data: any = null;
      let parseError: string | null = null;
      try {
        data = JSON.parse(bodyText);
      } catch (jsonErr) {
        parseError = (jsonErr as Error).message;
      }
      const rowsInBody = Array.isArray(data?.actuaciones)
        ? data.actuaciones.length
        : Array.isArray(data?.publicaciones)
          ? data.publicaciones.length
          : Array.isArray(data)
            ? data.length
            : 0;
      capture.read = {
        endpoint: 'GET /historico/{radicado}',
        url,
        radicado,
        http_status: result.httpStatus ?? 200,
        latency_ms: Date.now() - startTime,
        body: data ?? bodyText,
        body_bytes: bodyText.length,
        payload_count: rowsInBody,
        parse_error: parseError,
        transport_error: null,
      };
      if (parseError) {
        console.warn(`[sync-pub] Invalid JSON from ${url}: ${parseError}`);
        continue;
      }
      const latencyMs = Date.now() - startTime;
      console.log(`[sync-pub] Success from ${url}: total_actuaciones=${data.total_actuaciones_encontradas}, totalResultados=${data.totalResultados}`);
      const extracted = extractPublicacionesFromResponse(data, latencyMs);
      const dailyRunId = dailyPublicRunFromHistory(data, radicado);
      const archive = storedArchivePartial(data, radicado);
      const recoveredArchive = (): FetchResultV3 | null => archive ? {
        ...extractPublicacionesFromResponse(archive.body, latencyMs),
        readIncomplete: true,
        error: 'PP_PERSISTED_POSITIVES_WITH_INCOMPLETE_COVERAGE',
        persistedPartial: { backendRunId: archive.runId, accepted: archive.accepted,
          rejected: archive.rejected, sourceObservedAt: archive.sourceObservedAt },
        historicoRead: capture.read!,
      } : null;
      if (dailyRunId) {
        rescrapeGate?.onDecision?.({ triggered: false, reason: 'read_native_daily_plan', backendRunId: dailyRunId });
        if (matchingCompletedHistory(dailyRunId, data, radicado) && data.persistencia_completa === true) {
          return { ...extracted, durableCompleted: true, nativeDailyRunId: dailyRunId };
        }
        const fromPlan = await followAdmittedRun(radicado, cleanBaseUrl, apiKey, dailyRunId);
        if (archive && archive.runId !== dailyRunId &&
            terminalDurableRun(fromPlan.runStatusRead?.body, radicado, dailyRunId) &&
            !fromPlan.publicaciones.length) {
          return { ...recoveredArchive()!, runStatusRead: fromPlan.runStatusRead, nativeDailyRunId: dailyRunId };
        }
        return { ...fromPlan, nativeDailyRunId: dailyRunId };
      }
      const recovered = recoveredArchive();
      if (recovered) return recovered;
      if (extracted.publicaciones.length > 0 || extracted.resultCode === 'SUCCESS') {
        return extracted;
      }
      // 200 + empty → keep looking, and if nothing else works fall through
      // to /procesar-radicado so PP is told to actually scrape.
      historicoEmptyResult = extracted;
      break;
    }

    capture.read = {
      endpoint: 'GET /historico/{radicado}',
      url,
      radicado,
      http_status: result.httpStatus ?? null,
      latency_ms: Date.now() - startTime,
      body: null,
      body_bytes: 0,
      payload_count: 0,
      parse_error: null,
      transport_error: result.error ?? 'unknown transport failure',
    };


    // 404 means try next endpoint; timeout/5xx already retried
    if (result.error?.startsWith('HTTP 404')) {
      console.log(`[sync-pub] ${url} returned 404, trying next endpoint`);
      continue;
    }

    // Timeout or server error after retries — try next endpoint
    console.log(`[sync-pub] ${url} failed: ${result.error}, trying next endpoint`);
  }

  // All primary endpoints exhausted — try POST /procesar-radicado as last resort.
  //
  // Fix B (Paso 3) — RE-SCRAPE GUARDRAIL: only fire this trigger when the
  // caller says the gate allows it. The gate is time-boxed (see cron_state
  // `pub_rescrape:<work_item_id>`) so we cannot hammer the upstream. When
  // suppressed we return NO_DATA cleanly — the NEXT scheduled sync will
  // re-read /historico and pick up whatever the trigger produced. There is
  // NO in-run re-fetch, so this cannot loop.
  if (rescrapeGate && !rescrapeGate.allow) {
    const decision: RescrapeDecision = {
      triggered: false,
      reason: 'gate_suppressed',
    };
    rescrapeGate.onDecision?.(decision);
    console.log(`[sync-pub] Re-scrape gate SUPPRESSED for ${radicado} (cooldown active)`);
    const totalLatency = Date.now() - startTime;
    return historicoEmptyResult ?? {
      ok: true,
      publicaciones: [],
      error: 'NO_DATA: /historico cold; re-scrape suppressed by gate (cooldown active)',
      latencyMs: totalLatency,
      httpStatus: 200,
      found: false,
      resultCode: 'NO_DATA',
    };
  }

  console.log(`[sync-pub] /historico ${historicoEmptyResult ? 'returned 200 EMPTY' : 'exhausted'}, trying /procesar-radicado fallback (gate=${rescrapeGate ? 'allowed' : 'ungated'})`);
  const procesarResult = await tryProcesarFallback(cleanBaseUrl, radicado, headers);
  if (procesarResult) {
    const decision: RescrapeDecision = {
      triggered: true,
      reason: procesarResult.ok ? 'trigger_accepted' : 'trigger_error',
      httpStatus: procesarResult.httpStatus,
      error: procesarResult.error,
      backendRunId: String(procesarResult.procesarAck?.body?.backend_run_id ?? '') || null,
      traceId: String(procesarResult.procesarAck?.body?.trazabilidad_id ?? '') || null,
    };
    rescrapeGate?.onDecision?.(decision);
    // If /procesar-radicado also came back empty and /historico had already
    // answered 200-empty, prefer the earlier empty (has the correct 200 status)
    // so downstream logs reflect that PP itself has no data — not an error.
    // The admission result takes precedence over the older stored snapshot:
    // it can be pending or rejected, and the ACK and IDs must survive.
    if (procesarResult.publicaciones.length === 0 && historicoEmptyResult &&
        !procesarResult.procesarAck) return historicoEmptyResult;
    return procesarResult;
  }

  if (historicoEmptyResult) {
    return historicoEmptyResult;
  }

  const totalLatency = Date.now() - startTime;
  const only404 = endpointStatuses.length > 0 && endpointStatuses.every(status => status === 404);
  if (only404) {
    console.log(`[sync-pub] All endpoints returned 404 for radicado ${radicado}; treating as NO_DATA (${totalLatency}ms)`);
    return {
      ok: true,
      publicaciones: [],
      error: 'NO_DATA: all endpoints returned 404',
      latencyMs: totalLatency,
      httpStatus: 404,
      found: false,
      resultCode: 'NO_DATA',
    };
  }

  console.error(`[sync-pub] ALL endpoints exhausted for radicado ${radicado} (${totalLatency}ms)`);
  return {
    ok: false,
    publicaciones: [],
    error: `All endpoints exhausted (tried /historico, /procesar-radicado) after ${totalLatency}ms`,
    latencyMs: totalLatency,
    resultCode: 'ERROR',
  };
}

/**
 * Extract publications from v3 API response
 */
/**
 * Iteration 33 — shape-only redaction of a provider body. No party names, no
 * free text beyond provider-level status strings: enough for the provider team
 * to tell an empty set apart from an unreadable planilla or an upstream error.
 */
function sampleProviderResponse(data: any): Record<string, unknown> {
  if (data === null || data === undefined) return { body: 'null' };
  if (Array.isArray(data)) return { body: 'array', length: data.length };
  if (typeof data !== 'object') return { body: typeof data };
  const out: Record<string, unknown> = { keys: Object.keys(data).slice(0, 30) };
  for (const k of ['found', 'totalResultados', 'total_actuaciones_encontradas', 'status',
                   'estado', 'mensaje', 'message', 'error', 'detail', 'ocr', 'ocr_aplicado',
                   'planilla_ilegible', 'despacho', 'fecha_consulta', 'scraped_at']) {
    if (k in data) {
      const v = (data as any)[k];
      out[k] = typeof v === 'string' ? v.slice(0, 200) : (typeof v === 'object' ? '[object]' : v);
    }
  }
  for (const k of ['publicaciones', 'actuaciones', 'estados', 'documentos']) {
    if (Array.isArray((data as any)[k])) out[`${k}_length`] = (data as any)[k].length;
  }
  return out;
}

function extractPublicacionesFromResponse(
  data: any,
  latencyMs: number
): FetchResultV3 {
  // pp-scraper returns { actuaciones: [], total_actuaciones_encontradas }.
  // Older adapters returned { publicaciones: [], found, totalResultados }.
  const rawPublicaciones = Array.isArray(data?.publicaciones)
    ? data.publicaciones
    : Array.isArray(data?.actuaciones)
      ? data.actuaciones
      : Array.isArray(data)
        ? data
        : [];

  if (rawPublicaciones.length === 0) {
    console.log(`[sync-pub] No publications found for this radicado`);
    const noDocument = extractNoDocumentEstados(data);
    if (noDocument.length > 0) {
      console.log(`[sync-pub] PROVIDER_NO_DOCUMENT: ${noDocument.length} estado(s) fixed by the court with no planilla uploaded`);
    }
    return { 
      ok: true, 
      publicaciones: [], 
      latencyMs,
      found: false,
      httpStatus: 200,
      resultCode: noDocument.length > 0 ? 'PROVIDER_NO_DOCUMENT' : publicSnapshotCompleted(data) ? 'SUCCESS' : 'NO_DATA',
      noDocumentEstados: noDocument,
      rawSample: sampleProviderResponse(data),
    };
    // NOTE: ok=true because the API responded correctly, there are just no publications
  }

  // ITERATION 22 — shared mapper. Explosion (estado planilla + individual
  // providencia) and every derived field now come from
  // `_shared/canonicalPublicacionMapper.ts`, byte-identical to what the
  // adapters and the bridge compute.
  const publicaciones = explodeProviderPublicaciones(data) as unknown as PublicacionV3[];

  console.log(`[sync-pub] Found ${publicaciones.length} publications`);
  return { 
    ok: true, 
    publicaciones, 
    latencyMs,
    found: true,
    httpStatus: 200,
    resultCode: 'SUCCESS',
  };
}

// ITERATION 22 — the local fingerprint helper is gone. Identity comes from
// `toCanonicalPubRow(...).hash_fingerprint` only.

// ============= MAIN HANDLER =============

const PP_SYNC_REVISION = 'pp-attachment-roles-20261230-v1';

Deno.serve(withSyncTimeline(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: { ...corsHeaders, 'X-Andromeda-PP-Revision': PP_SYNC_REVISION } });
  }

  // Health check short-circuit
  try {
    const cloned = req.clone();
    let maybeBody: any = null;
    try { maybeBody = await cloned.json(); } catch (_e) { /* not JSON */ }
    if (maybeBody?.health_check) {
      return new Response(JSON.stringify({ status: 'OK', function: 'sync-publicaciones-by-work-item', revision: PP_SYNC_REVISION }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
  } catch (_healthErr) { /* not JSON, proceed normally */ }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    
    if (!supabaseUrl || !supabaseServiceKey) {
      return errorResponse('MISSING_ENV', 'Missing Supabase environment variables', 500, { stage: 'env' });
    }

    // Auth check - user tokens, service role, or the dedicated cron secret
    // (same x-cron-key the scheduled monitors use) for scheduled reads.
    const cronCaller = isCronCaller(req);
    const authHeader = req.headers.get('Authorization');
    if (!authHeader && !cronCaller) {
      return errorResponse('UNAUTHORIZED', 'Missing Authorization header', 401, { stage: 'auth_header' });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const token = (authHeader ?? '').replace('Bearer ', '');
    
    // Check if this is a service role call (scheduled job). Exact match covers
    // the current key; a signature-verified JWT with role=service_role covers
    // internal callers still holding the legacy service-role JWT (no `sub`),
    // which otherwise fell into getUser() and failed with "missing sub claim".
    let tokenRole: string | null = null;
    if (token && token !== supabaseServiceKey && token.split('.').length === 3) {
      try {
        const { data: claimsData } = await supabase.auth.getClaims(token);
        const role = (claimsData?.claims as Record<string, unknown> | undefined)?.role;
        tokenRole = typeof role === 'string' ? role : null;
      } catch (_e) { tokenRole = null; }
    }
    const isServiceRole = cronCaller || (!!token && (token === supabaseServiceKey || tokenRole === 'service_role'));
    
    // Parse request first to check for _scheduled flag
    let payload: SyncRequest;
    try {
      payload = await req.json();
    } catch (_parseErr) {
      return errorResponse('INVALID_JSON', 'Could not parse request body', 400, { stage: 'parse_body' });
    }

    const { work_item_id, _scheduled } = payload;
    const samaiMonitorRequested = Object.prototype.hasOwnProperty.call(payload, '_monitor_channel');
    const samaiMonitorChannel = payload._monitor_channel === 'samai_estados';
    if (samaiMonitorRequested && (!isServiceRole || _scheduled !== true)) {
      return errorResponse('MONITOR_CHANNEL_FORBIDDEN', 'El canal de monitoreo requiere una llamada interna autorizada.', 403);
    }
    if (samaiMonitorRequested && !samaiMonitorChannel) {
      return errorResponse('MONITOR_CHANNEL_INVALID', 'El canal de monitoreo no es válido.', 400);
    }
    let samaiStoredOnly = payload._samai_stored_only === true;
    const ppReceiptRequested = Object.prototype.hasOwnProperty.call(payload, '_pp_stored_receipt_id');
    const ppReceiptId = typeof payload._pp_stored_receipt_id === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload._pp_stored_receipt_id)
      ? payload._pp_stored_receipt_id : null;
    if (samaiStoredOnly && (!isServiceRole || _scheduled !== true)) {
      return errorResponse('SAMAI_STORED_ONLY_FORBIDDEN', 'La reconciliación almacenada requiere una llamada interna autorizada.', 403);
    }
    if (ppReceiptRequested && (!isServiceRole || _scheduled !== true)) {
      return errorResponse('FORBIDDEN', 'El recibo almacenado requiere una llamada interna autorizada.', 403);
    }
    if (ppReceiptRequested && !ppReceiptId) {
      return errorResponse('INVALID_HISTORICAL_WINDOW', 'El identificador del recibo no es válido.', 400);
    }
    const historicalRequested = Object.prototype.hasOwnProperty.call(payload, '_historical_pp_replay');
    const reconcilePP = Object.prototype.hasOwnProperty.call(payload, '_pp_reconcile_day');
    const changes=payload._pp_changes;
    if (changes!==undefined && (!reconcilePP || !(changes===true ||
      (Array.isArray(changes)&&changes.length>0&&changes.length<=12&&changes.every(x=>typeof x==='string'&&/^[1-9][0-9]{0,17}$/.test(x)))))) {
      return errorResponse('DELTA_INVALID_REQUEST','Selección incremental no válida.',400);
    }
    if (reconcilePP && (!isServiceRole || _scheduled !== true)) {
      return errorResponse('PP_RECONCILE_FORBIDDEN', 'La conciliación requiere una llamada interna.', 403);
    }
    if (reconcilePP && (payload._pp_reconcile_day !== new Date(Date.now()-18000000).toISOString().slice(0,10)
      || samaiMonitorRequested || ppReceiptRequested || historicalRequested || samaiStoredOnly || (payload as any)._force)) {
      return errorResponse('PP_RECONCILE_INVALID', 'Fecha de conciliación o modo incompatible.', 400);
    }
    let storedOnly = reconcilePP || samaiStoredOnly || ppReceiptId !== null;
    if ((storedOnly && historicalRequested) || (samaiStoredOnly && ppReceiptId) || (samaiMonitorChannel && (historicalRequested || ppReceiptRequested))) {
      return errorResponse('INCOMPATIBLE_MODES', 'Los modos de lectura no se pueden combinar.', 400);
    }
    if (historicalRequested && (!isServiceRole || _scheduled !== true)) {
      return errorResponse('HISTORICAL_REPLAY_FORBIDDEN', 'La recuperación histórica requiere una llamada interna autorizada.', 403);
    }
    const historical = historicalRequested ? parseHistoricalWindow(payload._historical_pp_replay) : null;
    if (historicalRequested && !historical) {
      return errorResponse('INVALID_HISTORICAL_WINDOW', 'La corrida y la ventana histórica no son válidas.', 400);
    }
    
    if (!work_item_id) {
      return errorResponse('MISSING_WORK_ITEM_ID', 'work_item_id is required', 400, { stage: 'validate_input' });
    }

    // ============= P0-B.3 — HARD GUARD AT THE SYNC BOUNDARY =============
    // FIRST work_item read: before any provider call and before any telemetry
    // write. Refusals are counted in-isolate, never persisted.
    const invokedByBoundary: 'CRON' | 'MANUAL' = (_scheduled || isServiceRole) ? 'CRON' : 'MANUAL';
    const { data: precondition } = await supabase
      .from('work_items')
      .select('id, deleted_at, monitoring_enabled, scraping_enabled')
      .eq('id', work_item_id)
      .maybeSingle();

    if (precondition?.deleted_at) {
      refusalCounters.WORK_ITEM_DELETED++;
      console.log(`[sync-pub] REFUSED WORK_ITEM_DELETED wi=${work_item_id} invoked_by=${invokedByBoundary} count=${refusalCounters.WORK_ITEM_DELETED}`);
      return errorResponse('WORK_ITEM_DELETED', 'Work item is soft-deleted; sync refused.', 409, { stage: 'precondition' });
    }

    if (precondition && precondition.monitoring_enabled === false && invokedByBoundary === 'CRON') {
      refusalCounters.MONITORING_DISABLED++;
      console.log(`[sync-pub] REFUSED MONITORING_DISABLED wi=${work_item_id} invoked_by=CRON count=${refusalCounters.MONITORING_DISABLED}`);
      return errorResponse('MONITORING_DISABLED', 'Monitoring is disabled for this work item; scheduled sync refused.', 409, { stage: 'precondition' });
    }

    if (precondition?.scraping_enabled === false && invokedByBoundary === 'CRON' && !historical && !storedOnly) {
      return jsonResponse({ ok: false, status: 'SKIPPED', result_code: 'ROUTING_SKIP_SCRAPING_DISABLED', work_item_id }, 200);
    }

    let userId: string | null = null;
    
    // For scheduled jobs with service role, skip user auth and membership check
    if (isServiceRole && _scheduled) {
      console.log(`[sync-pub] Scheduled job invocation for work_item_id=${work_item_id}`);
    } else {
      // ITERACIÓN 6 (Parte E) — la validación se hacía con un cliente ANON
      // construido con `SUPABASE_ANON_KEY`, que ya no se inyecta en el runtime:
      // el cliente quedaba con apiKey vacía y TODA llamada interactiva moría en
      // 401 (741 errores en 4 días). Se valida el JWT con el cliente de
      // service-role, que no depende de esa variable.
      if (tokenRole === 'anon') {
        console.warn(`[sync-pub] Rejected anon-key call (no user session) wi=${work_item_id}`);
        return errorResponse('NO_USER_SESSION', 'No signed-in session attached to the request', 401, { stage: 'verify_jwt' });
      }
      const { data: { user: authUser }, error: authError } = await supabase.auth.getUser(token);
      
      if (authError || !authUser?.id) {
        console.error(`[sync-pub] Auth error:`, authError?.message);
        return errorResponse('UNAUTHORIZED', 'Invalid or expired token', 401, { stage: 'verify_jwt', pg_message: authError?.message ?? null });
      }

      userId = authUser.id;
      console.log(`[sync-pub] Starting sync for work_item_id=${work_item_id}, user=${userId}`);
    }

    // Fetch work item
    const { data: workItem, error: workItemError } = await supabase
      .from('work_items')
      .select('id, owner_id, organization_id, workflow_type, radicado, last_synced_at, monitoring_enabled, scraping_enabled, lifecycle_state, deleted_at, demandantes, demandados, authority_name')
      .eq('id', work_item_id)
      .maybeSingle();

    if (workItemError || !workItem) {
      console.log(`[sync-pub] Work item not found: ${work_item_id}`);
      return errorResponse('WORK_ITEM_NOT_FOUND', 'Work item not found or access denied', 404, { stage: 'load_work_item', pg_message: workItemError?.message ?? null });
    }
    if (samaiMonitorChannel && !['CPACA', 'TUTELA'].includes(workItem.workflow_type)) {
      return errorResponse('SAMAI_STORED_ONLY_NOT_APPLICABLE', 'El canal solicitado no está habilitado para este tipo de asunto.', 400);
    }
    // A SAMAI monitor follows only its own stored source for a tutela. CPACA
    // retains its existing exclusive-source admission and processing path.
    if (samaiMonitorChannel && workItem.workflow_type === 'TUTELA') {
      samaiStoredOnly = true;
      storedOnly = true;
    }
    if (samaiStoredOnly && !['CPACA', 'TUTELA'].includes(workItem.workflow_type)) {
      return errorResponse('SAMAI_STORED_ONLY_NOT_APPLICABLE', 'La reconciliación almacenada solo admite fuentes SAMAI Estados inscritas en CPACA o TUTELA.', 400);
    }

    if (samaiStoredOnly && workItem.workflow_type === 'TUTELA' &&
        (workItem.lifecycle_state !== 'ACTIVE' || workItem.monitoring_enabled !== true || workItem.scraping_enabled !== true)) {
      return errorResponse('SAMAI_STORED_ONLY_NOT_ELIGIBLE', 'La vigilancia de esta fuente no está habilitada para el asunto.', 409);
    }

    // ============= BUG 2 fix — PAUSE GATE (monitoring_enabled) =============
    // Symmetric with sync-by-work-item: a paused/deleted WI is not synced for
    // any data kind. No provider call, no persistence, no external_sync_runs
    // row, no false SUCCESS.
    // P0-B.3: deleted items refused with 409 above; MANUAL may sync an INACTIVE case.
    if ((workItem as any).deleted_at || ((workItem as any).monitoring_enabled === false && invokedByBoundary === 'CRON')) {
      const reason = (workItem as any).deleted_at ? 'WORK_ITEM_DELETED' : 'MONITORING_PAUSED';
      console.log(`[sync-pub] SKIP paused/deleted wi=${work_item_id} reason=${reason}`);
      return jsonResponse({
        ok: true,
        status: 'skipped_paused',
        reason,
        work_item_id,
        workflow_type: workItem.workflow_type,
        inserted_count: 0,
        skipped_count: 0,
      });
    }

    // ============= CATEGORY ELIGIBILITY GATE =============
    // GOV_PROCEDURE / PETICION / unknown categories must never be dispatched
    // to Cloud Run. Return ok:true, status:not_applicable — this is a
    // successful coordinator outcome, NOT a failure. Callers must not count it.
    if (!isOnlineSyncEligible(workItem.workflow_type)) {
      console.log(`[sync-pub] Category not eligible: ${workItem.workflow_type} (wi=${work_item_id})`);
      return jsonResponse({
        ok: true,
        status: 'not_applicable',
        reason: 'category_not_online_sync_eligible',
        work_item_id,
        workflow_type: workItem.workflow_type,
        inserted_count: 0,
        skipped_count: 0,
      });
    }

    // ============= MULTI-TENANT SECURITY: Verify user is member of org =============
    // Skip for scheduled jobs (service role)
    if (!isServiceRole || !_scheduled) {
      const { data: membership, error: membershipError } = await supabase
        .from('organization_memberships')
        .select('id, role')
        .eq('organization_id', workItem.organization_id)
        .eq('user_id', userId)
        .maybeSingle();

      if (membershipError || !membership) {
        console.log(`[sync-pub] ACCESS DENIED: User ${userId} is not member of org ${workItem.organization_id}`);
        return errorResponse(
          'ACCESS_DENIED',
          'You do not have permission to sync this work item. You must be a member of the organization.',
          403,
          { stage: 'membership_check', radicado: (workItem as any)?.radicado ?? null, pg_message: membershipError?.message ?? null },
        );
      }

      console.log(`[sync-pub] Access verified: user ${userId} has role ${membership.role}`);
    }

    // ============= COOLDOWN GATE (ITER55 B1) =============
    // A cooldown must suppress the EXPENSIVE operation — the deep-scrape
    // trigger POST /procesar-radicado — never the cheap READ of data the
    // provider already holds. Returning early here converted a rate limit
    // into data loss: radicado ...0016000 had its estado sitting in
    // /historico while every re-check was short-circuited before reading it.
    //
    // So a recent sync now downgrades the run to READ-ONLY instead of
    // skipping it: we still call /historico and persist whatever is there,
    // and only the re-scrape trigger stays suppressed.
    const manualBypass = (payload as any)?._force === true && (!isServiceRole || _scheduled === true);
    let readOnlyDueToCooldown = false;
    if (!manualBypass && workItem.last_synced_at) {
      const ageMs = Date.now() - new Date(workItem.last_synced_at as string).getTime();
      if (ageMs >= 0 && ageMs < SYNC_COOLDOWN_MS) {
        readOnlyDueToCooldown = true;
        console.log(`[sync-pub] Cooldown active (age=${Math.round(ageMs/1000)}s < ${SYNC_COOLDOWN_MS/1000}s) wi=${work_item_id} → READ-ONLY run (trigger suppressed, /historico still read)`);
      }
    }

    // ============= VALIDATE RADICADO =============
    if (!workItem.radicado || !isValidRadicado(workItem.radicado)) {
      return errorResponse(
        'MISSING_RADICADO',
        'Publicaciones sync is only available for registered processes with a valid 23-digit radicado. Please edit the work item to add a radicado.',
        400,
        { stage: 'validate_radicado', radicado: (workItem as any)?.radicado ?? null },
      );
    }

    const normalizedRadicado = normalizeRadicado(workItem.radicado);

    // This endpoint is invoked by both the monitor and users. For CPACA its
    // only publication source is SAMAI Estados; never bypass a disabled or
    // missing per-matter enrolment through a direct invocation.
    if (workItem.workflow_type === 'CPACA' || samaiStoredOnly) {
      const { data: enrollment, error: enrollmentError } = await supabase.from('work_item_provider_enrollment')
        .select('enabled').eq('work_item_id', work_item_id).eq('provider_key', 'samai_estados').eq('scope', 'PUBS').maybeSingle();
      const decision = samaiEnrollmentDecision(enrollmentError, enrollment);
      if (decision === 'UNAVAILABLE') {
        return errorResponse('SOURCE_ENROLLMENT_UNAVAILABLE', 'No se pudo verificar la habilitación de la fuente.', 503,
          { stage: 'source_enrollment', radicado: normalizedRadicado });
      }
      if (decision === 'DISABLED') {
        return jsonResponse({ ok: false, status: 'SKIPPED', result_code: 'ROUTING_SKIP_SOURCE_DISABLED',
          message: 'SAMAI Estados no está habilitado para este asunto.', work_item_id }, 200);
      }
    }

    // ============= DEFENSIVE ROUTING GUARD (Doctor's rule) =============
    // sync-publicaciones-by-work-item is the PP (Publicaciones Procesales)
    // dispatcher. Under the deterministic routing rule, only categories whose
    // estados provider is PP may hit this fetch. CPACA (estados=SAMAI_ESTADOS)
    // must never call PP even if invoked directly.
    //
    // We DO NOT early-return the whole function for CPACA, because the SAMAI
    // Estados enrichment block below is the correct path for CPACA. We only
    // suppress the PP HTTP fetch and synthesize an empty result so the merge
    // pipeline still runs against SAMAI data.
    const routing = resolveProviders(workItem.workflow_type);
    // PP is invoked whenever it appears in the estados cascade (PRIMARY for
    // CGP/LABORAL/PENAL_906, PRIMARY for TUTELA, absent for CPACA).
    const shouldFetchPP = !samaiStoredOnly && routing.estados.includes("PP");
    if (reconcilePP) {
      if (!shouldFetchPP || workItem.lifecycle_state !== 'ACTIVE' || !workItem.monitoring_enabled ||
          !workItem.scraping_enabled || workItem.deleted_at) {
        return errorResponse('PP_RECONCILE_INELIGIBLE','El expediente no está habilitado para Publicaciones.',409);
      }
      const {data: enrolled,error: lookup} = await supabase.from('work_item_provider_enrollment')
        .select('enabled').eq('work_item_id',work_item_id).eq('organization_id',workItem.organization_id)
        .eq('provider_key','publicaciones').eq('scope','PUBS').maybeSingle();
      if (lookup || enrolled?.enabled !== true) return errorResponse('PP_RECONCILE_DISABLED','Fuente no habilitada.',409);
    }
    if ((historical || ppReceiptId) && !shouldFetchPP) {
      return errorResponse('HISTORICAL_PP_NOT_IN_ROUTE', 'Publicaciones Procesales no está habilitado para este tipo de asunto.', 409);
    }
    if (!shouldFetchPP) {
      console.log(
        `[sync-pub] ROUTING_SKIP wt=${workItem.workflow_type} reason=estados_source_is_${routing.estados.join('|') || "NONE"} — skipping PP HTTP fetch`,
      );
    }

    // ============= CHECK API CONFIGURATION =============
    const baseUrl = Deno.env.get('PUBLICACIONES_BASE_URL') || '';
    const apiKey = Deno.env.get('PUBLICACIONES_X_API_KEY') || Deno.env.get('EXTERNAL_X_API_KEY') || '';

    if (shouldFetchPP && !baseUrl) {
      // Never surface 500 for config problems — degrade cleanly.
      return jsonResponse({
        ok: false,
        status: 'configuration_error',
        reason: 'missing_base_url',
        work_item_id,
        workflow_type: workItem.workflow_type,
      }, 200);
    }

    if (shouldFetchPP && !apiKey) {
      return jsonResponse({
        ok: false,
        status: 'auth_error',
        reason: 'missing_api_key',
        work_item_id,
        workflow_type: workItem.workflow_type,
      }, 200);
    }

    // Attempt-based provider attribution: a source is named only when actually contacted.
    const providerAttempts = { publicaciones: false, samai_estados: false };
    const result: SyncResult = {
      ok: false,
      work_item_id,
      inserted_count: 0,
      skipped_count: 0,
      alerts_created: 0,
      attachment_enqueued: 0,
      attachment_enqueue_failed: 0,
      newest_publication_date: null,
      warnings: [],
      errors: [],
      inserted: [],
      ...(samaiStoredOnly && workItem.workflow_type === 'TUTELA' ? {
        source_only:'samai_estados' as const, aggregate_scope_complete:false as const,
        source_query_attempted:false, source_complete:false, persistencia_completa:false,
      } : {}),
    };

    // ── Iteration 13.1: per-row persistence ledger (publicaciones path) ──
    // Same contract as the acts path: every parsed row must land in exactly one
    // bucket, or surface as ERROR with the Postgres message. Nothing vanishes.
    const pubLedger = {
      parsed: 0,
      inserted: 0,
      updated: 0,
      skippedDuplicate: 0,
      skippedStructural: 0,
      rejected: 0,
      errored: 0,
      uniqueViolations: 0,
      outcomes: [] as Array<Record<string, unknown>>,
    };

    // ============= FETCH PUBLICACIONES (v3 SYNCHRONOUS API) =============
    // Safety timeout: abort fetch if we're approaching edge function hard limit (~150s).
    // This prevents the entire function from timing out and producing an unrecoverable error.
    const PUB_SAFETY_TIMEOUT_MS = 110_000; // 110s — leave 40s buffer for DB writes + response
    const functionStartTime = Date.now();

    // ── Fix B (Paso 3): evaluate re-scrape gate BEFORE the fetch, so the
    // decision travels with the request. We capture the decision via callback
    // and log it to provider_sync_traces below.
    const gateStatus = await checkRescrapeGate(supabase, work_item_id);
    // ITER55 B1 — the sync cooldown folds into the TRIGGER gate, not the read.
    const triggerAllowed = !storedOnly && gateStatus.allow && !readOnlyDueToCooldown;
    let rescrapeDecision: RescrapeDecision = { triggered: false, reason: 'not_evaluated' };
    // A stored, still-open durable run is followed with GET /runs only — no
    // new POST while its bounded follow-up window (72h from first app
    // observation) and poll budget last.
    // Opt-in for scheduled monitoring only, per tenant. Fail closed if
    // the policy cannot be read. Explicit historical and receipt recovery
    // routes keep their own authorization and source restrictions.
    let strictDelta = false;
    if (isServiceRole && _scheduled === true && !manualBypass && !historical && !ppReceiptId && !reconcilePP) {
      const {data: policy, error: policyError} = await supabase.from('cron_state').select('value')
        .eq('key', 'stored_monitor_only_v1:'+workItem.organization_id).maybeSingle();
      if (policyError || (policy && (policy.value?.organization_id !== workItem.organization_id ||
          policy.value?.strict !== true))) {
        return errorResponse('DELTA_POLICY_UNAVAILABLE','No se pudo verificar el modo incremental.',503);
      }
      strictDelta = !!policy;
    }
    const admittedMs = Date.parse(gateStatus.backendAdmittedAt ?? '');
    // Any stored run not yet proven terminal is only ever READ (GET /runs):
    // expiry of the app's follow-up budget, a cooldown lapse or a new day
    // never authorizes a new POST while the backend run may still be alive.
    const activeRunId = !historical && shouldFetchPP && gateStatus.backendRunId && !gateStatus.followupClosed ? gateStatus.backendRunId : null;
    let certifiedStoredResult: FetchResultV3 | null = null;
    let historicalRead: { accepted:number; outside:number; sourceObservedAt:string } | null = null;
    const followupExpired = !!activeRunId && (!Number.isFinite(admittedMs) || Date.now() - admittedMs >= PP_FOLLOWUP_MAX_MS ||
      (gateStatus.pollCount ?? 0) >= PP_MAX_POLLS_PER_RUN);
    if (activeRunId) rescrapeDecision = { triggered: false, reason: 'follow_admitted_run', backendRunId: activeRunId };
    // ============= DAILY UPDATE ADMISSION (one per owner+matter per Bogotá day) =============
    // Bounded GET /runs follow-up of an already admitted backend run is the
    // continuation of an earlier update (kept across days), never a new one.
    // Everything else — /historico read, POST trigger, SAMAI Estados — needs
    // the single daily 'pubs' admission shared by every caller, force included.
    if (historical) {
      try {
        const stored = await readStoredHistoricalRun(normalizedRadicado, baseUrl, apiKey, historical);
        certifiedStoredResult = stored.fetchResult;
        historicalRead = { accepted:stored.accepted, outside:stored.outside, sourceObservedAt:stored.sourceObservedAt };
        providerAttempts.publicaciones = true;
        result.reused_completed_read = true;
        result.source_query_attempted = false;
        result.source_observed_at = stored.sourceObservedAt;
        result.source_complete = false;
      } catch (error) {
        return jsonResponse({ok:false, historical_replay:true, work_item_id, source_query_attempted:false,
          source_complete:false, error_code:error instanceof Error ? error.message : 'PP_HISTORICAL_READ_FAILED'}, 200);
      }
    }
    if (!historical && gateStatus.readFailed && shouldFetchPP) {
      const t = req.headers.get('X-Trace-Id') || crypto.randomUUID();
      return jsonResponse(dailyDuplicateBody(work_item_id, t, { admitted: false, reason: 'DAILY_ADMISSION_UNAVAILABLE' }), 200);
    }
    if (strictDelta && activeRunId) {
      return jsonResponse({ok:false,work_item_id,provider_used:'publicaciones',source_complete:false,
        persistencia_completa:false,source_query_attempted:false,partial:true,result_code:'PENDING_UPSTREAM',
        code:'PP_ACTIVE_RUN_PENDING',error_code:'PP_ACTIVE_RUN_PENDING'},200);
    }
    if (storedOnly && activeRunId) {
      return errorResponse((ppReceiptId || reconcilePP) ? 'PP_STORED_READ_INCOMPLETE' : 'SAMAI_STORED_ONLY_ACTIVE_RUN',
        'Una corrida activa no puede sustituirse por una lectura almacenada.', 409);
    }
    if (activeRunId) {
      // One GET /runs per run per interval for every caller (cron99, manual,
      // supervisor). Within next_poll_at the stored state is reused.
      const { data: claim, error: claimErr } = await supabase.rpc('claim_pp_followup_poll',
        { _work_item_id: work_item_id, _run_id: activeRunId, _min_interval_seconds: PP_MIN_POLL_INTERVAL_S });
      if (claimErr || !claim?.claimed) {
        const t = req.headers.get('X-Trace-Id') || crypto.randomUUID();
        const body = dailyDuplicateBody(work_item_id, t, { admitted: false,
          reason: claimErr ? 'DAILY_ADMISSION_UNAVAILABLE' : 'FOLLOWUP_POLL_NOT_DUE',
          existing: { backend_run_id: activeRunId, ...(claim ?? {}) }, next_eligible_at: claim?.next_poll_at ?? undefined });
        return jsonResponse({ ...body, rescrape_decision: rescrapeDecision }, 200);
      }
    }
    if (!historical && !activeRunId) {
      const dailyTraceId = req.headers.get('X-Trace-Id') || crypto.randomUUID();
      let dailyAdmission;
      if (storedOnly) {
        // This mode must not create, reset or seal a daily admission. Read an
        // existing terminal ledger only, and never expose its fencing token.
        const day = new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10);
        const {data: cycle, error: cycleError} = await supabase.from('daily_update_cycles')
          .select('channels').eq('work_item_id',work_item_id).eq('run_date',day).maybeSingle();
        const prior = (cycle?.channels as Record<string, any> | null)?.pubs;
        if (cycleError || !prior || (reconcilePP && payload._pp_reconcile_day !== day) ||
            !['DONE','PARTIAL','FAILED','PENDING_UPSTREAM'].includes(String(prior.status))) {
          return errorResponse((ppReceiptId || reconcilePP) ? 'PP_STORED_READ_INCOMPLETE' : 'SAMAI_STORED_ONLY_NO_TERMINAL_ADMISSION',
            'No hay una admisión diaria terminada para reconciliar.', 409);
        }
        if (reconcilePP && changes!==undefined) {
          try {
            const result=await deliverPPDelta(supabase,{id:work_item_id,organization_id:workItem.organization_id,
              radicado:normalizedRadicado},day,changes===true?undefined:changes);
            return jsonResponse(result,200);
          } catch(e) {
            const code=e instanceof Error && /^DELTA_[A-Z0-9_]{1,60}$/.test(e.message)?e.message:'DELTA_UNAVAILABLE';
            return jsonResponse({ok:false,code,source_complete:false,source_query_attempted:false,reconciliation:true},409);
          }
        }
        dailyAdmission = {admitted:false,reason:'DAILY_UPDATE_ALREADY_STARTED',run_date:day,
          existing:{status:prior.status,trace_id:prior.trace_id}};
      } else {
        dailyAdmission = await admitDailyUpdate(supabase, work_item_id, 'pubs', req, dailyTraceId);
      }
      if (isServiceRole && _scheduled===true && !ppReceiptId && !reconcilePP && !manualBypass &&
        workItem.lifecycle_state==='ACTIVE' && workItem.monitoring_enabled && workItem.scraping_enabled &&
        (dailyAdmission.admitted || storedOnly || (strictDelta && dailyAdmission.existing?.status==='DONE') ||
          ['PARTIAL','PENDING_UPSTREAM','FAILED'].includes(String(dailyAdmission.existing?.status)))) {
        const channel=shouldFetchPP?'publicaciones':'samai_estados';
        if(dailyAdmission.admitted)rememberAdmission(req,dailyAdmission);
        try {
          const {data:link,error}=await supabase.from('work_item_provider_enrollment').select('enabled')
            .eq('work_item_id',work_item_id).eq('organization_id',workItem.organization_id)
            .eq('provider_key',channel).eq('scope','PUBS').maybeSingle();
          if(error)throw Error('DELTA_SCOPE_UNAVAILABLE');
          if(link?.enabled===true){
            const fast=await monitorDelta(supabase,{id:work_item_id,organization_id:workItem.organization_id,radicado:normalizedRadicado,
              expectedParties:{demandantes:(workItem as any).demandantes??null,demandados:(workItem as any).demandados??null}},
              new Date(Date.now()-18000000).toISOString().slice(0,10),channel,strictDelta);
            if(fast)return jsonResponse(workItem.workflow_type==='TUTELA'
              ? {...fast,source_only:channel,aggregate_scope_complete:false} : fast,200);
          }
        }catch(e){
          const code=e instanceof Error&&/^DELTA_[A-Z0-9_]{1,60}$/.test(e.message)?e.message:'DELTA_UNAVAILABLE';
          return jsonResponse({ok:false,partial:true,code,error_code:code,source_complete:false,provider_used:channel,
            source_query_attempted:false,inserted_count:0,skipped_count:0,work_item_id},200);
        }
      }
      if (strictDelta) {
        if (!dailyAdmission.admitted && !storedOnly &&
            !['DONE','PARTIAL','PENDING_UPSTREAM','FAILED'].includes(String(dailyAdmission.existing?.status))) {
          return jsonResponse(dailyDuplicateBody(work_item_id,dailyTraceId,dailyAdmission),200);
        }
        if (dailyAdmission.admitted) rememberAdmission(req,dailyAdmission);
        return jsonResponse({ok:false,work_item_id,source_complete:false,persistencia_completa:false,
          provider_used:shouldFetchPP?'publicaciones':'samai_estados',source_query_attempted:false,
          partial:true,result_code:'PENDING_UPSTREAM',code:'DELTA_SCOPE_UNVERIFIED',error_code:'DELTA_SCOPE_UNVERIFIED'},200);
      }
      if (!dailyAdmission.admitted) {
        if (!samaiStoredOnly && workItem.workflow_type === 'CPACA' && dailyAdmission.existing?.status === 'DONE') {
          const { data: histories, error: historyError } = await supabase.from('external_sync_runs')
            .select('id,work_item_id,status,details').eq('work_item_id', work_item_id)
            .order('created_at', { ascending: false }).limit(6);
          if (!historyError) {
            for (const history of histories ?? []) {
              const completed = completedSamaiRead(dailyAdmission, history, work_item_id);
              if (completed) return jsonResponse(completed, 200);
            }
          }
        }
        if (shouldFetchPP && mayReadStoredPP(dailyAdmission, workItem.workflow_type)) {
          // Auth, membership, eligibility and configured-provider checks already
          // ran above. The shared SQL limiter bounds this stored-only recovery
          // across manual, cron and retry callers, including closed ledgers.
          const { data: readClaim, error: readClaimError } = await supabase.rpc('claim_pp_stored_result_read',
            { _work_item_id: work_item_id, _min_interval_seconds: 3600 });
          const nextRead = readClaim?.next_read_at ?? new Date(Date.now() + 3600_000).toISOString();
          if (readClaimError || !readClaim?.claimed) {
            return jsonResponse(dailyDuplicateBody(work_item_id, dailyTraceId, { ...dailyAdmission,
              reason: readClaimError ? 'DAILY_ADMISSION_UNAVAILABLE' : 'STORED_PP_READ_NOT_DUE',
              next_eligible_at: nextRead }), 200);
          }
          providerAttempts.publicaciones = true;
          let stored: FetchResultV3;
          if (ppReceiptId) {
            const { data: receipt, error: receiptError } = await supabase.from('external_sync_run_payloads')
              .select('sync_run_id,payload_json')
              .eq('id', ppReceiptId).eq('work_item_id', work_item_id).eq('radicado', normalizedRadicado)
              .eq('provider_name', 'publicaciones').eq('stage', 'response').maybeSingle();
            const { data: parent, error: parentError } = await supabase.from('external_sync_runs')
              .select('id')
              .eq('work_item_id', work_item_id).eq('organization_id', workItem.organization_id)
              .eq('trigger_source', 'sync-publicaciones-by-work-item')
              .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle();
            const capture = receipt?.payload_json as (HistoricoRead & { kind?: string }) | null;
            if (receiptError || parentError || !parent || receipt?.sync_run_id !== parent.id ||
                capture?.kind !== 'HISTORICO_READ' || capture.http_status !== 200 || capture.radicado !== normalizedRadicado) {
              return errorResponse('PP_STORED_READ_INCOMPLETE', 'El recibo capturado no coincide con la última corrida de Publicaciones del asunto.', 409);
            }
            const capturedBody = capture.body as Record<string, unknown> | null;
            if (capturedBody?.run_status !== 'SUCCESS_EMPTY' || capturedBody.tipo_cobertura !== 'RECIENTE') {
              return errorResponse('PP_STORED_READ_INCOMPLETE', 'El recibo no certifica una ventana reciente sin novedades.', 409);
            }
            stored = { ok: true, found: false, publicaciones: [], latencyMs: 0, historicoRead: capture };
          } else {
            stored = await readStoredDailyPublicaciones(normalizedRadicado, baseUrl, apiKey,
              dailyAdmission.run_date, gateStatus.backendRunId);
          }
          const certificate = certifiedStoredPPHistory(stored, normalizedRadicado, dailyAdmission.run_date);
          if (!certificate && !stored.persistedPartial) {
            return jsonResponse({ ...dailyDuplicateBody(work_item_id, dailyTraceId, { ...dailyAdmission,
              reason: 'STORED_PP_CERTIFICATE_NOT_AVAILABLE', next_eligible_at: nextRead }),
              provider_used: 'publicaciones', source_complete: false, source_query_attempted: false,
              error_code: 'PP_STORED_READ_INCOMPLETE',
              error_message: 'La lectura almacenada de Publicaciones Procesales no acredita la vigilancia diaria.',
              stored_result_read: storedReadEvidence(stored, normalizedRadicado) }, 200);
          }
          certifiedStoredResult = certificate ? { ...stored, durableCompleted: true } : stored;
          // Same reuse contract SAMAI already stamps; consumed by estadosMonitor.ts
          // so the monitor does not stamp a fresh source attempt on reingestion.
          result.reused_completed_read = !!certificate;
          result.source_query_attempted = false;
          result.source_observed_at = certificate ? String(certificate.intento_observado_en) : stored.persistedPartial!.sourceObservedAt;
          if (stored.persistedPartial) result.source_complete = false;
          result.daily_trace_id = String(dailyAdmission.existing?.trace_id ?? dailyTraceId);
          rescrapeDecision = { triggered: false, reason: certificate ? 'consume_certified_stored_read' : 'consume_persisted_partial_read',
            backendRunId: certificate ? String(certificate.backend_run_id) : stored.runStatusRead?.run_id };
        } else if (mayReadStoredSamai(dailyAdmission, workItem.workflow_type, samaiStoredOnly)) {
          // The monitoring adapter is GET /persistido only. No provider session,
          // new daily admission or freshness stamp is created by this recovery.
          result.daily_trace_id = String(dailyAdmission.existing?.trace_id ?? dailyTraceId);
        } else {
          console.log(`[sync-pub] DAILY_LIMIT wi=${work_item_id} reason=${dailyAdmission.reason}`);
          return jsonResponse(dailyDuplicateBody(work_item_id, dailyTraceId, dailyAdmission), 200);
        }
      }
      result.daily_trace_id ??= dailyTraceId;
      rememberAdmission(req, dailyAdmission);
    }
    console.log(
      `[sync-pub][rescrape-gate] wi=${work_item_id} allow=${triggerAllowed} (gate=${gateStatus.allow}, read_only_cooldown=${readOnlyDueToCooldown}) ` +
        `last=${gateStatus.lastTriggeredAt ?? 'never'} hours_since=${gateStatus.hoursSince ?? 'n/a'}`,
    );

    let fetchResult: FetchResultV3;
    if (reconcilePP && !certifiedStoredResult) {
      return errorResponse('PP_STORED_READ_INCOMPLETE','Falta evidencia de la lectura guardada.',409);
    }
    if (certifiedStoredResult) {
      fetchResult = certifiedStoredResult;
    } else if (!shouldFetchPP) {
      // ROUTING_SKIP: synthesize an empty, ok PP result so downstream merge
      // logic runs unchanged. For CPACA the SAMAI Estados block below fills
      // in the real estados data; for other non-PP categories nothing is
      // fetched and the run ends as SUCCESS_EMPTY.
      rescrapeDecision = { triggered: false, reason: samaiStoredOnly ? 'stored_channel_only' : 'routing_skip_non_pp_category' };
      fetchResult = {
        ok: true,
        publicaciones: [],
        latencyMs: 0,
        found: false,
        resultCode: 'NO_DATA',
      };
    } else {
      try {
        providerAttempts.publicaciones = true;
        fetchResult = await Promise.race([
        activeRunId
          ? followAdmittedRun(normalizedRadicado, baseUrl, apiKey, activeRunId)
          : fetchPublicaciones(normalizedRadicado, baseUrl, apiKey, {
          allow: triggerAllowed,
          onDecision: (d) => { rescrapeDecision = d; },
        }),
        new Promise<FetchResultV3>((_, reject) => 
          setTimeout(() => reject(new Error('PUB_SAFETY_TIMEOUT')), PUB_SAFETY_TIMEOUT_MS)
        ),
      ]);
      } catch (raceErr: unknown) {
      const elapsed = Date.now() - functionStartTime;
      const errMsg = raceErr instanceof Error ? raceErr.message : String(raceErr);
      console.warn(`[sync-pub] Safety timeout hit after ${elapsed}ms for ${normalizedRadicado}: ${errMsg}`);
      
      fetchResult = {
        ok: false,
        publicaciones: [],
        error: `PP_CALLER_TIMEOUT: ${errMsg}`,
        latencyMs: elapsed,
        found: false,
        resultCode: 'ERROR',
      };
      }
    }
    result.provider_latency_ms = fetchResult.latencyMs;
    if (fetchResult.nativeDailyRunId) {
      result.source_query_attempted = false;
    }
    if (!historical && shouldFetchPP && fetchResult.ok && !fetchResult.readIncomplete) {
      const bogotaDay = new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10);
      const daily = certifiedStoredPPHistory(fetchResult, normalizedRadicado, bogotaDay);
      if (!daily) {
        // A completed narrow or historical run may contribute positive rows,
        // but cannot certify the current daily observation window.
        fetchResult.readIncomplete = true;
        result.source_complete = false;
        result.error_code = 'PP_DAILY_WINDOW_NOT_CERTIFIED';
        result.warnings.push('La corrida almacenada no acredita la ventana diaria; se conserva solo como evidencia de su propio alcance.');
      } else {
        result.source_complete = true;
        result.source_observed_at = String(daily.intento_observado_en);
        if (fetchResult.nativeDailyRunId) result.reused_completed_read = true;
        // certifiedStoredPPHistory verifies the radicado, run, time and window.
        // Its verdict describes that public window, independently of stored inventory.
        const window = daily.ventana_solicitada as { desde: string; hasta: string };
        const scoped = scopeStoredPPWindow(daily, window);
        const recent = extractPublicacionesFromResponse(scoped.body, fetchResult.latencyMs);
        fetchResult = { ...fetchResult, ...recent };
        if (scoped.unscoped) {
          fetchResult.readIncomplete = true;
          result.source_complete = false;
          result.error_code = 'PP_WINDOW_ROWS_UNAVAILABLE';
        }
        result.pp_window = {
          outcome: daily.run_status as 'SUCCESS_EMPTY' | 'SUCCESS_WITH_DATA',
          from: window.desde,
          to: window.hasta,
          daily_plan_complete: ppPlanCompletion(daily, bogotaDay),
          daily_plan_reason: ppPlanReason(daily),
          documents_complete: typeof daily.recuperacion_documental_completa === 'boolean' ? daily.recuperacion_documental_completa : null,
        };
      }
    }
    // Backend correlation per published contract (trazabilidad_id,
    // backend_run_id, backend_new_events). Absent fields stay null; nothing
    // is synthesized.
    {
      if (fetchResult.persistedPartial) {
        result.source_complete = false;
        result.source_query_attempted = false;
        result.source_observed_at = fetchResult.persistedPartial.sourceObservedAt;
      }
      const runRead = fetchResult.runStatusRead;
      const b: any = fetchResult.durableCompleted && fetchResult.historicoRead
        ? fetchResult.historicoRead.body
        : runRead?.body ?? (fetchResult as any).procesarAck?.body ?? (fetchResult as any).historicoRead?.body ?? null;
      const pick = (k: string) => (b && typeof b === 'object' && b[k] != null ? b[k] : null);
      const backendRunId = pick('backend_run_id') ?? (runRead ? runRead.run_id : null);
      const admittedNow = (fetchResult as any).procesarAck?.http_status === 202 && backendRunId;
      const admittedAt = gateStatus.backendRunId === backendRunId ? (gateStatus.backendAdmittedAt ?? gateStatus.lastTriggeredAt)
        : admittedNow ? new Date().toISOString() : null;
      // The bound uses the app's first observation; a backend admission time
      // is reported separately only when the backend actually sends one.
      const backendReported = ['admitida_en', 'admitted_at', 'fecha_admision', 'creado_en', 'created_at']
        .map(pick).find((v) => typeof v === 'string') ?? null;
      (result as any).backend_trace = {
        trazabilidad_id: pick('trazabilidad_id'), backend_run_id: backendRunId,
        ...(fetchResult.nativeDailyRunId ? { native_daily_run_id: fetchResult.nativeDailyRunId } : {}),
        ...(ppReceiptId ? { stored_receipt_id: ppReceiptId } : {}),
        persisted_partial_read: fetchResult.persistedPartial ?? null,
        followed_run_id: runRead?.run_id ?? null,
        consulta_completa: pick('consulta_completa'),
        consulta_completa_plan_diario: pick('consulta_completa_plan_diario'),
        alcance_consulta_completa: pick('alcance_consulta_completa'),
        ventana_solicitada: pick('ventana_solicitada'),
        intento_observado_en: pick('intento_observado_en'),
        backend_new_events: pick('backend_new_events'), run_status: pick('run_status'),
        estado: pick('estado'), backend_admitted_at: admittedAt,
        backend_admitted_at_source: admittedAt ? 'app_first_observed' : null,
        backend_reported_admitted_at: backendReported,
        run_status_polled: !!runRead, run_status_http: runRead?.http_status ?? null,
        run_status_polled_at: runRead?.polled_at ?? null, run_status_error: runRead?.error ?? null,
        followup_expired_needs_intervention: followupExpired,
        procesar_transport_error: (fetchResult as any).procesarAck?.transport_error ?? null,
      };
    }

    // ── Persist gate ledger + trace ONLY when we actually fired the trigger ──
    if (rescrapeDecision.triggered) {
      await recordRescrapeTrigger(supabase, work_item_id, normalizedRadicado, rescrapeDecision);
    } else if (fetchResult.runStatusRead && !reconcilePP) {
      // Follow-up ledger: admission/run id are preserved verbatim; only poll
      // counters move. A completed or definitively failed run closes follow-up.
      const rr = fetchResult.runStatusRead;
      const est = rr.body && typeof rr.body === 'object' ? (rr.body as any).estado ?? null : null;
      const closed = fetchResult.durableCompleted === true ||
        (!fetchResult.ok && (rr.http_status ?? 0) >= 400 && (rr.http_status ?? 0) < 500) ||
        terminalDurableRun(rr.body, normalizedRadicado, rr.run_id);
      try {
        const key = `pub_rescrape:${work_item_id}`;
        const { data: cur } = await supabase.from('cron_state').select('value').eq('key', key).maybeSingle();
        const v = (cur?.value ?? {}) as Record<string, unknown>;
        if (v.backend_run_id === rr.run_id) {
          await supabase.from('cron_state').update({
            value: { ...v, poll_count: (Number(v.poll_count ?? 0) || 0) + 1, last_polled_at: rr.polled_at,
              last_poll_http: rr.http_status, last_poll_estado: est, last_poll_error: rr.error ?? fetchResult.error ?? null,
              last_poll_body: sanitizeRunBody(rr.body), followup_expired: followupExpired,
              followup_closed: closed, followup_closed_at: closed ? rr.polled_at : null },
            updated_at: new Date().toISOString(),
          }).eq('key', key);
        }
      } catch (e) {
        console.warn('[sync-pub] follow-up ledger update failed', e instanceof Error ? e.message : 'unknown');
      }
    }
    if (!historical && !ppReceiptId && !samaiStoredOnly && !reconcilePP) try {
      await supabase.from('provider_sync_traces' as any).insert({
        work_item_id,
        organization_id: workItem.organization_id,
        stage: rescrapeDecision.triggered
          ? 'RESCRAPE_TRIGGERED'
          : (rescrapeDecision.reason === 'gate_suppressed' ? 'RESCRAPE_SUPPRESSED' : 'RESCRAPE_NOT_NEEDED'),
        result_code: rescrapeDecision.reason,
        ok: rescrapeDecision.reason !== 'trigger_error',
        latency_ms: fetchResult.latencyMs,
        payload: {
          provider_key: 'publicaciones',
          subchain_kind: 'ESTADOS',
          data_kind: 'ESTADOS',
          http_status: rescrapeDecision.httpStatus ?? fetchResult.httpStatus ?? null,
          radicado: normalizedRadicado,
          workflow: workItem.workflow_type,
          gate_allow: gateStatus.allow,
          trigger_allowed: triggerAllowed,
          read_only_due_to_cooldown: readOnlyDueToCooldown,
          gate_last_triggered_at: gateStatus.lastTriggeredAt,
          gate_hours_since_last: gateStatus.hoursSince,
          cooldown_hours: RESCRAPE_COOLDOWN_MS / 3_600_000,
          fetch_result_code: fetchResult.resultCode,
          decision_error: rescrapeDecision.error ?? null,
        },
      } as any);
    } catch (traceErr: any) {
      console.warn(`[sync-pub] Failed to write rescrape trace: ${traceErr?.message}`);
    }

    // ============= CPACA WORKFLOW: SAMAI ESTADOS ENRICHMENT =============
    // For CPACA, SAMAI Estados is PRIMARY for estados data. We ALWAYS call it
    // via the shared adapter (fetchFromSamaiEstados) so the sync pipeline uses
    // the exact same contract as admin-diagnose-estados. Records are merged
    // with Publicaciones results and deduplicated downstream by hash_fingerprint.
    //
    // History: from ~Apr 2026 to Jul 2026 this block issued a hand-rolled
    //   GET /snapshot?radicado=... call whose response shape never matched the
    //   real API. Every run reported `SUCCESS inserted_pubs=0 skipped_pubs=0`
    //   without any error signal, freezing every CPACA estados feed silently.
    //   The wrapper below enforces a strict contract check so that a CONTRACT
    //   MISMATCH can never again masquerade as "no news".
    // ============= CPACA (exclusive) + TUTELA (UNION) SAMAI ESTADOS =============
    // For CPACA, SAMAI Estados is the exclusive estados source (invoked always).
    // For TUTELA, estados are the UNION of PP + SAMAI_ESTADOS: SAMAI_ESTADOS is
    // invoked on EVERY sync, regardless of PP's outcome (success, empty, or
    // transient error). Results merge downstream by hash_fingerprint so the
    // same estado from both providers collapses to a single row.
    // If PP errors and SAMAI succeeds with data, we continue and report PARTIAL
    // (never SUCCESS while a provider errored — see error-return branch below).
    const isCpaca = workItem.workflow_type === 'CPACA';
    const isSamaiOnly = isCpaca || samaiStoredOnly;
    if (isSamaiOnly) result.source_query_attempted = false;
    const isTutelaUnion = workItem.workflow_type === 'TUTELA';
    let nativeSamaiStoredReadBaseUrl: string | null = null;
    let tutelaSamaiEnabled = false;
    if (isTutelaUnion && !historical && !ppReceiptId && !reconcilePP) {
      const { data: enrollment, error: enrollmentError } = await supabase.from('work_item_provider_enrollment')
        .select('enabled').eq('work_item_id', work_item_id).eq('provider_key', 'samai_estados').eq('scope', 'PUBS').maybeSingle();
      const decision = samaiEnrollmentDecision(enrollmentError, enrollment);
      tutelaSamaiEnabled = decision === 'ENABLED';
      if (decision === 'UNAVAILABLE') {
        // Keep PP results, but never certify complete coverage when the
        // eligibility of the second source could not be established.
        fetchResult.readIncomplete = true;
        result.warnings.push('No se pudo verificar si SAMAI Estados está habilitado; la consulta queda parcial.');
      } else if (decision === 'DISABLED') {
        result.warnings.push('SAMAI Estados no está habilitado para este asunto.');
      }
    }
    // A GET /runs follow-up is not an admitted update: it never opens SAMAI.
    if (activeRunId && isTutelaUnion && tutelaSamaiEnabled) {
      fetchResult.readIncomplete = true;
      result.warnings.push('Seguimiento de corrida: SAMAI Estados se consulta en la próxima actualización diaria.');
    }
    if (!historical && !activeRunId && (isCpaca || (isTutelaUnion && tutelaSamaiEnabled))) {
      if (isTutelaUnion) {
        console.log(
          `[sync-pub][samai_estados] ${samaiStoredOnly ? 'TUTELA stored channel only' : 'TUTELA union: SAMAI_ESTADOS alongside PP'} wi=${work_item_id} ` +
          `(pp_ok=${fetchResult.ok}, pp_count=${fetchResult.publicaciones?.length ?? 0})`
        );
      }
      const samaiEstadosBaseUrl = Deno.env.get('SAMAI_ESTADOS_BASE_URL');
      const samaiStart = Date.now();
      const samaiSummary: NonNullable<SyncResult['samai_estados_summary']> = {
        called: false,
        buckets: emptySamaiBuckets(),
        examples: {},
      };

      if (!samaiEstadosBaseUrl) {
        console.warn(
          `[sync-pub][samai_estados] SAMAI_ESTADOS_BASE_URL not configured — CPACA estados enrichment DISABLED. wi=${work_item_id}`
        );
        samaiSummary.error = 'SAMAI_ESTADOS_BASE_URL not configured';
        result.samai_estados_summary = samaiSummary;
      } else {
        samaiSummary.called = true;
        providerAttempts.samai_estados = true;
        // formatRadicadoForSamai is exported by the adapter for logging parity
        // with admin-diagnose-estados; the adapter itself forwards the raw
        // radicado inside the POST body.
        const formattedForLog = formatRadicadoForSamai(normalizedRadicado);
        console.log(
          `[sync-pub][samai_estados] START wi=${work_item_id} radicado=${normalizedRadicado} formatted=${formattedForLog}`
        );

        try {
          // This path consumes only the stored SAMAI source. It does not
          // certify a tutela's independent PP source or aggregate scope.
          nativeSamaiStoredReadBaseUrl = isSamaiOnly ? samaiEstadosBaseUrl : null;
          const samaiRes = await fetchFromSamaiEstados({
            radicado: normalizedRadicado,
            mode: 'monitoring',
            workItemId: work_item_id,
            timeoutMs: 90_000,
            // Iteración 6.2: corroboración de identidad por partes. Las filas
            // sin ningún solapamiento con las partes del expediente NO se
            // escriben; se reportan como identity mismatch.
            expectedParties: {
              demandantes: (workItem as any).demandantes ?? null,
              demandados: (workItem as any).demandados ?? null,
            },
          });

          const mismatches = samaiRes.identityMismatches ?? [];
          const normalizationOutcomes = samaiRes.rowOutcomes ?? [];
          samaiSummary.parsed_count = normalizationOutcomes.length;
          for (const outcome of normalizationOutcomes) {
            if (outcome.bucket === 'REJECTED_PARTIES') {
              recordSamaiOutcome(samaiSummary, normalizedRadicado, 'REJECTED_PARTIES', outcome.title, outcome.reason);
            } else if (outcome.bucket === 'ERROR') {
              recordSamaiOutcome(samaiSummary, normalizedRadicado, 'ERROR', outcome.title, outcome.reason);
            }
          }
          if (mismatches.length > 0) {
            const msg =
              `[IDENTITY_MISMATCH] SAMAI Estados descartó ${mismatches.length} fila(s) sin corroboración de partes ` +
              `para wi=${work_item_id}: ` +
              mismatches
                .slice(0, 5)
                .map((m) => `${m.fecha ?? 's/f'} "${m.actuacion}" (${m.payload_demandante ?? '—'} vs ${m.payload_demandado ?? '—'})`)
                .join('; ');
            console.warn(msg);
            result.warnings.push(msg);
          }

          samaiSummary.status = samaiRes.status;
          samaiSummary.source_observed_at = samaiRes.sourceObservedAt;
          samaiSummary.source_query_complete = samaiRes.sourceReadComplete === true;
          if (isSamaiOnly) result.reused_completed_read = samaiRes.sourceReadComplete === true;
          result.source_observed_at = samaiRes.sourceObservedAt;
          samaiSummary.http_status = samaiRes.httpStatus;
          samaiSummary.duration_ms = samaiRes.durationMs;
          samaiSummary.raw_count = samaiRes.publicaciones.length;
          samaiSummary.error = samaiRes.errorMessage;

          console.log(
            `[sync-pub][samai_estados] END wi=${work_item_id} status=${samaiRes.status} ` +
              `http=${samaiRes.httpStatus ?? 'n/a'} duration_ms=${samaiRes.durationMs} ` +
              `raw_count=${samaiRes.publicaciones.length}` +
              (samaiRes.errorMessage ? ` error="${samaiRes.errorMessage}"` : '')
          );

          // ── Contract-mismatch sanity check ────────────────────────────
          // If the adapter reports EMPTY but this work_item's actuaciones
          // feed has a recent "Fijación estado" act (last 45 days) that has
          // NO matching row in work_item_publicaciones, we treat this as a
          // CONTRACT_MISMATCH rather than "no news". A silent 0/0 is what
          // let the previous bug hide for 3 months.
          if (samaiRes.status === 'EMPTY' && samaiRes.publicaciones.length === 0) {
            try {
              const cutoffIso = new Date(Date.now() - 45 * 86400_000).toISOString();
              const { data: recentFijaciones } = await supabase
                .from('work_item_acts' as any)
                .select('act_date, description')
                .eq('work_item_id', work_item_id)
                .gte('act_date', cutoffIso.slice(0, 10))
                .or(
                  "description.ilike.%fijaci_n%estado%,description.ilike.%fijaci_n en estado%,description.ilike.%fija estado%"
                )
                .limit(3);

              if (recentFijaciones && recentFijaciones.length > 0) {
                samaiSummary.contract_mismatch = true;
                const msg =
                  `[CONTRACT_MISMATCH] SAMAI Estados returned EMPTY but ${recentFijaciones.length} recent ` +
                  `"Fijación estado" actuacion(es) exist for wi=${work_item_id}. Upstream contract likely changed.`;
                console.error(msg);
                result.warnings.push(msg);
              }
            } catch (mismatchErr: any) {
              console.warn(
                `[sync-pub][samai_estados] contract-mismatch probe failed (non-blocking): ${mismatchErr?.message}`
              );
            }
          }

          // ── Merge results into fetchResult.publicaciones (PublicacionV3) ──
          if (samaiRes.publicaciones.length > 0) {
            const units = samaiEstadosToProviderUnits(samaiRes.publicaciones);
            // Every estado reaches the canonical mapper and RPC. Previously
            // date + a 30-character title prefix silently discarded rows and
            // their documents before persistence could inspect their identity.
            fetchResult.publicaciones.push(...units.map((unit) => ({ ...unit, _samai_row: true }) as PublicacionV3));
            const mergedNew = units.length;
            samaiSummary.merged_new = mergedNew;
            if (mergedNew > 0) {
              fetchResult.found = true;
              fetchResult.ok = true;
            }
            console.log(
              `[sync-pub][samai_estados] MERGE wi=${work_item_id} candidates=${samaiRes.publicaciones.length} ` +
                `merged_new=${mergedNew} total_after=${fetchResult.publicaciones.length}`
            );
          }
        } catch (samaiErr: any) {
          samaiSummary.error = samaiErr?.message || String(samaiErr);
          samaiSummary.duration_ms = Date.now() - samaiStart;
          console.warn(
            `[sync-pub][samai_estados] adapter threw (non-blocking): ${samaiSummary.error}`
          );
        }

        result.samai_estados_summary = samaiSummary;
      }
    }

    // Handle error response
    // TUTELA UNION exception: if PP errored but SAMAI_ESTADOS successfully
    // merged records into fetchResult.publicaciones (see block above), do NOT
    // return early — continue processing so those estados land in the DB, and
    // downgrade the final classification to PARTIAL (never SUCCESS) so the
    // PP error is retried.
    const tutelaSalvagedFromSamai =
      workItem.workflow_type === 'TUTELA' &&
      !fetchResult.ok &&
      (result.samai_estados_summary?.merged_new ?? 0) > 0;
    if (tutelaSalvagedFromSamai) {
      const ppErr = fetchResult.error || 'Publicaciones fetch failed';
      console.warn(
        `[sync-pub] TUTELA union: PP errored ("${ppErr}") but SAMAI_ESTADOS ` +
        `contributed ${result.samai_estados_summary?.merged_new} record(s) — continuing as PARTIAL`
      );
      result.warnings.push(`PP provider failed (${ppErr}); estados union salvaged from SAMAI_ESTADOS — retry scheduled for PP`);
      // Register the PP error so downstream classification lands on PARTIAL
      // (errors.length > 0 + inserted_count > 0 → SUCCESS_WITH_DATA + warning).
      result.errors.push(`publicaciones: ${ppErr}`);
      // Pretend the fetch is OK so the ingest path processes the SAMAI-merged
      // publicaciones we already have in fetchResult.publicaciones.
      fetchResult.ok = true;
      fetchResult.found = fetchResult.publicaciones.length > 0;
    }
    if (!fetchResult.ok) {
      console.error(`[sync-pub] Fetch error: ${fetchResult.error}`);
      result.errors.push(fetchResult.error || 'Failed to fetch publications');
      result.status = 'ERROR';
      // Never propagate upstream 5xx/unreachable as our own 500 —
      // callers (login sync, work-item creation) must degrade gracefully.
      const upstream = fetchResult.httpStatus;
      const structuredStatus =
        upstream === 401 || upstream === 403 ? 'auth_error' :
        upstream === 404 ? 'route_mismatch' :
        upstream && upstream >= 500 ? 'provider_5xx' :
        'provider_unavailable';
      (result as any).status = structuredStatus;
      (result as any).reason = fetchResult.error;
      await writePublicacionesAttemptRow(supabase, workItem, work_item_id, result, _scheduled, isServiceRole, 'error');
      { const attributed = attributeAttemptedProviders(providerAttempts); if (attributed) result.provider_used = attributed; }
      return jsonResponse(result, 200);
    }

    // Handle empty result (valid response but no publications)
    if (fetchResult.publicaciones.length === 0) {
      if (reconcilePP && !fetchResult.noDocumentEstados?.length) {
        const confirmed = !fetchResult.readIncomplete && result.source_complete===true &&
          result.pp_window?.outcome==='SUCCESS_EMPTY';
        return jsonResponse({...result,ok:confirmed,reconciliation:true,source_only:'publicaciones',
          source_query_attempted:false,source_complete:false,aggregate_scope_complete:false,
          inventory_accounted:confirmed,pp_window_confirmed:confirmed},200);
      }
      if (historical) return jsonResponse({ok:true,historical_replay:true,work_item_id,
        historical_window:historical,historical_rows:historicalRead,inserted_count:0,skipped_count:0,
        source_complete:false,source_query_attempted:false},200);
      // Name only sources actually attempted, including stored-result reads.
      // Set before every empty/pending return; never infer from routing/name.
      { const attributed = attributeAttemptedProviders(providerAttempts); if (attributed) result.provider_used = attributed; }
      result.ok = true;
      result.status = fetchResult.resultCode === 'NO_DATA' ? 'NO_DATA' : 'EMPTY';
      // Canonical taxonomy:
      //   PENDING_UPSTREAM   → /historico still cold (NO_DATA) and SAMAI Estados
          //                     didn't fill the gap (Step 3 will schedule a re-scrape)
      //   CONTRACT_MISMATCH  → SAMAI Estados adapter flagged shape drift
      //   SUCCESS_EMPTY      → both sources answered and confirmed no news
      /**
       * NA1 — a routing skip is not a cold provider.
       * When PP is not in the chain (CPACA), the synthesized PP result carries
       * resultCode='NO_DATA' purely so the merge path runs unchanged. Reading
       * that as "upstream still warming" turned every SAMAI Estados answered
       * absence into a permanent PENDING_UPSTREAM — a matter that HAS been
       * answered ("this radicado has no estados") was reported as one the
       * source never answered, and re-checks were scheduled forever.
       * If SAMAI Estados answered on its own (HTTP 200/404, no adapter error),
       * the run is an answered empty.
       */
      const samai = result.samai_estados_summary;
      if (samai?.called) samai.accounted_count = Object.values(samai.buckets ?? {}).reduce((sum, count) => sum + count, 0);
      const samaiAnswered = Boolean(
        samai?.called &&
        !samai.error &&
        samai.source_query_complete === true &&
        samaiAccountingComplete(samai) &&
        (samai.status === 'EMPTY' || samai.status === 'SUCCESS') &&
        (samai.http_status === 200 || samai.http_status === 404),
      );
      if (fetchResult.readIncomplete) {
        result.result_code = 'PENDING_UPSTREAM';
      } else if (result.samai_estados_summary?.contract_mismatch) {
        result.result_code = 'CONTRACT_MISMATCH';
      } else if (isTutelaUnion && tutelaSamaiEnabled && !samaiAnswered) {
        result.result_code = 'PENDING_UPSTREAM';
        result.error_code = 'SAMAI_INVENTORY_INCOMPLETE';
      } else if (result.pp_window && !samai?.called && !fetchResult.noDocumentEstados?.length) {
        // A certified empty public window does not imply the court is unindexed.
        // Conversely, a positive certificate without usable rows needs reconciliation.
        if (result.pp_window.outcome === 'SUCCESS_WITH_DATA') {
          result.ok = false;
          result.status = 'PENDING_UPSTREAM';
          result.result_code = 'PENDING_UPSTREAM';
          result.error_code = 'PP_WINDOW_ROWS_UNAVAILABLE';
          await writePublicacionesAttemptRow(supabase, workItem, work_item_id, result, _scheduled, isServiceRole, 'pending_upstream');
          return jsonResponse({ ...result, pending_upstream: true }, 200);
        }
        result.status = 'EMPTY';
        result.result_code = 'SUCCESS_EMPTY';
        await writePublicacionesAttemptRow(supabase, workItem, work_item_id, result, _scheduled, isServiceRole, 'empty');
        return jsonResponse(result, 200);
      } else if (fetchResult.resultCode === 'NO_DATA' && !(!shouldFetchPP && samaiAnswered)) {
        result.result_code = 'PENDING_UPSTREAM';
        if (isSamaiOnly) result.error_code = 'SAMAI_INVENTORY_INCOMPLETE';
      } else {
        result.result_code = 'SUCCESS_EMPTY';
        if (isSamaiOnly && samaiAnswered) { result.source_complete = true; result.persistencia_completa = true; }
      }
      result.warnings.push(`No publications found (result_code=${result.result_code})`);
      console.log(
        `[sync-pub] EMPTY for ${normalizedRadicado} → result_code=${result.result_code} ` +
        `samai_raw=${result.samai_estados_summary?.raw_count ?? 'n/a'}`
      );

      // ============= ITERATION 62: NOT-READY IS NOT ABSENCE =============
      // A provider that is still warming /historico has NOT told us the
      // matter has no estados. Recording that as EMPTY (and as a coverage
      // gap) manufactures a false absence that looks like a healthy run.
      // Return early with an explicit PENDING_UPSTREAM verdict and let the
      // 10-minute re-check (iteration 54) settle the question.
      if (result.result_code === 'PENDING_UPSTREAM') {
        result.ok = false;
        result.source_complete = false;
        (result as any).status = 'PENDING_UPSTREAM';
        await writePublicacionesAttemptRow(
          supabase, workItem, work_item_id, result, _scheduled, isServiceRole, 'pending_upstream',
        );
        if (!storedOnly) await schedulePubRecheck(supabase, work_item_id, workItem, normalizedRadicado, result, true);
        return jsonResponse({ ...result, pending_upstream: true }, 200);
      }

      // SAMAI is the only CPACA publication source. A certified empty answer
      // must not create a PP coverage gap or schedule a PP retry; an identity
      // or contract mismatch must remain a failure instead of an empty success.
      if (isSamaiOnly) {
        if (result.result_code === 'SUCCESS_EMPTY' && samaiAnswered) {
          await writePublicacionesAttemptRow(supabase, workItem, work_item_id, result, _scheduled, isServiceRole, 'empty');
          return jsonResponse(result, 200);
        }
        result.ok = false;
        result.source_complete = false;
        result.error_code = 'SAMAI_CONTRACT_MISMATCH';
        result.status = 'ERROR';
        await writePublicacionesAttemptRow(supabase, workItem, work_item_id, result, _scheduled, isServiceRole, 'error');
        return jsonResponse(result, 200);
      }

      // ============= COVERAGE GAP DETECTION =============
      // Iteration 34 — PROVIDER_NO_DOCUMENT is NOT a coverage gap. The court
      // registered the estado and never uploaded the planilla: the estado
      // exists and the term runs from it. Persist it as its own class first.
      const noDocEstados = fetchResult.noDocumentEstados ?? [];
      // KN1(c) — an undatable row is NOT a dropped row. `estado_sin_documento`
      // requires a fecha_fijacion (dateless anchors are forbidden by design),
      // so a row we cannot date is recorded as a declared discard instead of
      // vanishing: warning on the run + a persisted payload carrying the raw
      // provider value verbatim.
      const noDocDatable = noDocEstados.filter((e) => e.fecha != null);
      const noDocUndatable = noDocEstados.filter((e) => e.fecha == null);
      if (noDocEstados.length > 0) {
        result.result_code = 'PROVIDER_NO_DOCUMENT';
      }
      if (noDocDatable.length > 0) {
        try {
          await supabase
            .from('estado_sin_documento' as any)
            .upsert(
              noDocDatable.map((e) => ({
                work_item_id,
                organization_id: workItem.organization_id,
                radicado: normalizedRadicado,
                provider_key: 'publicaciones',
                fecha_fijacion: e.fecha,
                estado_numero: e.estadoNumero ?? null,
                article_id: e.articleId ?? null,
                http_status: e.httpStatus ?? null,
                body_bytes: e.bodyBytes ?? null,
                evidence: {
                  source: 'GCP',
                  result_code: 'PROVIDER_NO_DOCUMENT',
                  fecha_raw: e.fechaRaw,
                  fecha_format: e.fechaFormat,
                },
              })) as any,
              { onConflict: 'work_item_id,provider_key,fecha_fijacion' } as any,
            );
          console.log(`[sync-pub] estado_sin_documento persisted (${noDocDatable.length}) for ${work_item_id}`);
        } catch (ndErr: any) {
          console.error(JSON.stringify({ tag: '[sync-pub][kn1]', event: 'estado_sin_documento_persist_failed', work_item_id, error: ndErr?.message ?? String(ndErr) }));
          result.warnings.push(`ESTADO_SIN_DOCUMENTO_PERSIST_FAILED: ${ndErr?.message ?? String(ndErr)}`);
        }
      }
      if (noDocUndatable.length > 0) {
        for (const e of noDocUndatable) {
          const reason = e.discardReason ?? 'FECHA_NO_PARSEABLE';
          result.warnings.push(
            `ESTADO_SIN_DOCUMENTO_DESCARTADO (${reason}): fecha_raw=${JSON.stringify(e.fechaRaw)} estado=${e.estadoNumero ?? 'null'} article_id=${e.articleId ?? 'null'}`,
          );
          console.error(JSON.stringify({
            tag: '[sync-pub][kn1]', event: 'estado_sin_documento_discarded',
            reason, work_item_id, radicado: normalizedRadicado,
            fecha_raw: e.fechaRaw, estado_numero: e.estadoNumero ?? null, article_id: e.articleId ?? null,
          }));
        }
        try {
          await supabase.from('external_sync_run_payloads').insert({
            work_item_id,
            radicado: normalizedRadicado,
            provider_name: 'publicaciones',
            stage: 'parsed',
            payload_json: {
              kind: 'ESTADO_SIN_DOCUMENTO_DESCARTADO',
              rows: noDocUndatable,
            },
          } as any);
        } catch (dErr: any) {
          console.error(JSON.stringify({ tag: '[sync-pub][kn1]', event: 'discard_record_failed', work_item_id, error: dErr?.message ?? String(dErr) }));
          result.warnings.push(`ESTADO_SIN_DOCUMENTO_DESCARTE_NO_REGISTRADO: ${dErr?.message ?? String(dErr)}`);
        }
      }

      if (reconcilePP) {
        // No re-check, empty-gap increment, freshness stamp or other provider.
        return jsonResponse({...result, source_only:'publicaciones', source_query_attempted:false,
          aggregate_scope_complete:false, reconciliation:true, source_complete:false,
          pp_window_confirmed:result.source_complete===true && !fetchResult.readIncomplete,
          ok:result.errors.length===0 && !fetchResult.readIncomplete && noDocUndatable.length===0},200);
      }
      // Primary provider returned empty — check if any fallback providers return data
      // If not, this is a COVERAGE_GAP: the platform is working correctly but the
      // external provider does not index this court/radicado.
      const coverageGapOutcome = 'COVERAGE_GAP';
      console.log(`[sync-pub] COVERAGE_GAP_DETECTED: workflow=${workItem.workflow_type}, radicado=${normalizedRadicado}, provider=publicaciones`);

      // Persist coverage gap signal — single upsert with atomic occurrences increment.
      // Previous impl called a non-existent RPC then did an update with `occurrences: undefined`
      // which nulled the counter; consolidated into one correct upsert here.
      try {
        if (noDocEstados.length > 0) throw { __skipGap: true };
        const nowIso = new Date().toISOString();
        const responsePayload = {
          found: false,
          totalResultados: 0,
          latency_ms: fetchResult.latencyMs,
          timestamp: nowIso,
          result_code: fetchResult.resultCode ?? null,
          http_status: fetchResult.httpStatus ?? null,
          provider_error: fetchResult.error ?? null,
          // Iteration 33 — raw shape of what PP actually answered, so an empty
          // set, an unreadable planilla and an upstream error stay tellable apart.
          provider_raw_sample: fetchResult.rawSample ?? null,
        };

        // Read current occurrences (if any) so we can increment atomically on upsert
        const { data: existingGap } = await supabase
          .from('work_item_coverage_gaps' as any)
          .select('occurrences')
          .eq('work_item_id', work_item_id)
          .eq('data_kind', 'ESTADOS')
          .eq('provider_key', 'publicaciones')
          .maybeSingle();

        const nextOccurrences = ((existingGap as any)?.occurrences ?? 0) + 1;

        await supabase
          .from('work_item_coverage_gaps' as any)
          .upsert({
            work_item_id,
            org_id: workItem.organization_id,
            workflow: workItem.workflow_type || 'CGP',
            data_kind: 'ESTADOS',
            provider_key: 'publicaciones',
            radicado: normalizedRadicado,
            despacho: null,
            last_seen_at: nowIso,
            occurrences: nextOccurrences,
            last_http_status: fetchResult.httpStatus || 200,
            last_response_redacted: responsePayload,
            status: 'OPEN',
          } as any, { onConflict: 'work_item_id,data_kind,provider_key' } as any);

        console.log(`[sync-pub] Coverage gap persisted for ${work_item_id}`);
      } catch (gapErr: any) {
        if ((gapErr as any)?.__skipGap) {
          console.log(`[sync-pub] Coverage gap skipped for ${work_item_id}: estado exists without document`);
        } else {
          console.warn(`[sync-pub] Failed to persist coverage gap:`, gapErr?.message);
        }
      }

      // Iteration 33 — alert only the first class.
      //
      // An empty estados answer is only anomalous when the acts stream proves an
      // estado existed (a "Fijación en estado" actuación with no publicación
      // within ±2 business days). A source that never answers for this despacho,
      // or a matter with no fijación on record, is inconclusive: it is recorded
      // and shown in the coverage panel, but it does not raise an alert.
      try {
        let signalClass: string | null = null;
        let recentUnmatched = 0;
        let alertableUnmatched: number | null = null;
        try {
          const { data: signal } = await supabase.rpc('classify_work_item_estados_signal', {
            p_work_item_id: work_item_id,
          });
          signalClass = (signal as any)?.signal_class ?? null;
          recentUnmatched = Number((signal as any)?.recent_unmatched_count ?? 0);
          alertableUnmatched = (signal as any)?.alertable_unmatched_count == null
            ? null
            : Number((signal as any).alertable_unmatched_count);
        } catch (sigErr: any) {
          console.warn('[sync-pub] estados signal unavailable:', sigErr?.message);
        }

        // Iteration 34 — the daily path only reaches MONITOREO_MAX_DIAS back, so
        // an unmatched fijación the daily pipeline cannot possibly resolve is
        // noise. Alert only on the alertable subset.
        const shouldAlert =
          noDocEstados.length === 0 &&
          signalClass === 'ESTADOS_ESPERADOS_AUSENTES' &&
          recentUnmatched > 0 &&
          (alertableUnmatched ?? recentUnmatched) > 0;
        if (!shouldAlert) {
          console.log(
            `[sync-pub] Coverage gap NOT alerted for ${work_item_id}: signal=${signalClass ?? 'unknown'} ` +
            `recent_unmatched=${recentUnmatched} alertable=${alertableUnmatched ?? 'n/a'} ` +
            `sin_documento=${noDocEstados.length} (inconclusive or unreachable class, visible but silent)`
          );
          throw { __skipAlert: true };
        }

        const alertFingerprint = `coverage_gap_${work_item_id}_ESTADOS_publicaciones`;
        const { data: existingAlert } = await supabase
          .from('alert_instances')
          .select('id')
          .eq('entity_id', work_item_id)
          .eq('entity_type', 'WORK_ITEM')
          .eq('alert_type', 'BRECHA_COBERTURA_ESTADOS')
          .eq('status', 'PENDING')
          .maybeSingle();

        if (!existingAlert) {
          await supabase.from('alert_instances').insert({
            owner_id: workItem.owner_id,
            organization_id: workItem.organization_id,
            entity_id: work_item_id,
            entity_type: 'WORK_ITEM',
            severity: 'WARNING',
            alert_type: 'BRECHA_COBERTURA_ESTADOS',
            title: `Estados esperados y ausentes: ${workItem.authority_name?.trim() || 'despacho sin identificar'}`,
            message: `El expediente ${normalizedRadicado} registra ${recentUnmatched} fijación(es) en estado en las actuaciones sin la publicación correspondiente. El proveedor de estados no la entregó. Despacho: ${workItem.authority_name?.trim() || 'sin identificar'}.`,
            status: 'PENDING',
            fingerprint: alertFingerprint,
            payload: {
              workflow: workItem.workflow_type,
              radicado: normalizedRadicado,
              provider_key: 'publicaciones',
              data_kind: 'ESTADOS',
              outcome: coverageGapOutcome,
              latency_ms: fetchResult.latencyMs,
              signal_class: signalClass,
              recent_unmatched_count: recentUnmatched,
            },
          });
          console.log(`[sync-pub] Coverage gap alert created for ${work_item_id}`);
        }
      } catch (alertErr: any) {
        if (!alertErr?.__skipAlert) {
          console.warn(`[sync-pub] Failed to create coverage gap alert:`, alertErr?.message);
        }
      }

      // Write trace stage for coverage gap
      try {
        await supabase.from('provider_sync_traces' as any).insert({
          work_item_id,
          organization_id: workItem.organization_id,
          provider_key: 'publicaciones',
          stage: 'COVERAGE_GAP_DETECTED',
          subchain_kind: 'ESTADOS',
          data_kind: 'ESTADOS',
          outcome: coverageGapOutcome,
          http_status: fetchResult.httpStatus || 200,
          latency_ms: fetchResult.latencyMs,
          metadata: {
            workflow: workItem.workflow_type,
            radicado: normalizedRadicado,
            found: false,
            totalResultados: 0,
            provider_order_reason: 'PRIMARY_EMPTY',
            remediation_hint: 'Publicaciones Procesales API does not index this court/radicado. Consider manual PDF upload or coverage expansion request.',
          },
        } as any);
      } catch (traceErr: any) {
        console.warn(`[sync-pub] Failed to write coverage gap trace:`, traceErr?.message);
      }

      await writePublicacionesAttemptRow(supabase, workItem, work_item_id, result, _scheduled, isServiceRole, 'empty');

      // ============= SCHEDULED EMPTY-RETRY =============
      // A single "empty" response is not enough to declare a WI truly
      // devoid of estados: publicaciones frequently arrive with 12–36h of
      // upstream lag (portal indexing, SAMAI Estados eventual consistency,
      // etc.). Enqueue up to 2 automatic re-checks spaced 24h apart before
      // we let the coverage gap stand on its own. The unique constraint
      // (work_item_id, kind) makes this idempotent: repeated empty runs
      // on the same WI reuse the existing row and do not reset the counter.
      //
      // PENDING_UPSTREAM is a different animal: /historico was cold and the
      // provider started processing the radicado during our own call. It
      // typically finishes within a couple of minutes, so a 24h re-check
      // leaves a brand-new work item with an empty estados tab for a full
      // day. Re-check those in 10 minutes with a longer attempt budget.
      await schedulePubRecheck(supabase, work_item_id, workItem, normalizedRadicado, result, false);

      return jsonResponse({
        ...result,
        coverage_gap: {
          detected: true,
          outcome: coverageGapOutcome,
          provider_key: 'publicaciones',
          data_kind: 'ESTADOS',
          workflow: workItem.workflow_type,
          radicado: normalizedRadicado,
          latency_ms: fetchResult.latencyMs,
        },
      });
    }

    console.log(`[sync-pub] Processing ${fetchResult.publicaciones.length} publications`);

    // ============= INGEST PUBLICATIONS WITH DEDUPLICATION =============
    let newestDate: string | null = null;
    let newestInsertedFingerprint: string | null = null;
    const attemptedPubFingerprints: string[] = []; // Track fingerprints for post-insert verification

    for (const [index, pub] of fetchResult.publicaciones.entries()) {
      // Extract date from title if fecha_publicacion is null
      const fechaFromTitle = extractDateFromTitle(pub.titulo || '');
      const fechaPublicacion = pub.fecha_publicacion || fechaFromTitle || null;
      const parsedFecha = plausibleCivilDate(parseDate(fechaPublicacion));

      // ITERATION 22 — one canonical row, one identity. The row we persist and
      // the fingerprint we compare are produced by the SAME shared mapper the
      // adapters and `bridge-reconcile` use, and the identity is recomputable
      // from the stored row (fecha_fijacion ?? published_at + tipo + title).
      const canonicalRow = ppExplicitPublicationDates(pub as unknown as ProviderPubUnit, {
        work_item_id,
        organization_id: workItem.organization_id,
        source: (pub as any)._source_provider || 'publicaciones',
        source_radicado: workItem.radicado ?? null,
      });
      if (historical) canonicalRow.raw_data = { ...(canonicalRow.raw_data as Record<string, unknown>),
        run_type:'historical', historical_replay:true };
      if (canonicalRow.source === 'publicaciones' &&
          ppPublicationAttributionConflict(pub as unknown as ProviderPubUnit, workItem.radicado ?? null)) {
        const reason = 'PP_SOURCE_INSTANCE_UNVERIFIED';
        result.error_code = reason;
        result.errors.push(reason);
        pubLedger.parsed++;
        pubLedger.errored++;
        pubLedger.outcomes.push({ bucket:'ERROR', title:pub.titulo || null, reason });
        continue;
      }
      const fingerprint = canonicalRow.hash_fingerprint;

      // Only additive PP dates require this guard. A previous native article
      // must not become a new publication just because its date changed.
      const needsPPIdentityCheck = canonicalRow.source === 'publicaciones' &&
        (!!historical || hasExplicitPPDates(pub as unknown as ProviderPubUnit) || legacyPPStateRoleCollision((pub as unknown as ProviderPubUnit).raw_data));
      if (needsPPIdentityCheck) {
        const articleId = (canonicalRow.raw_data as ProviderPubUnit).article_id;
        if (articleId && /^\d+$/.test(articleId)) {
          const { data: nativeRows, error: nativeError } = await supabase
            .from('work_item_publicaciones')
            .select('id,raw_data,tipo_publicacion,hash_fingerprint,is_archived,pdf_available,pdf_storage_path,pdf_url,fecha_fijacion,fecha_providencia,published_at')
            .eq('work_item_id', work_item_id)
            .eq('organization_id', workItem.organization_id)
            .eq('source', 'publicaciones')
            .or(`raw_data->>article_id.eq.${articleId},raw_data->estado->>article_id.eq.${articleId},raw_data->raw_data->estado->>article_id.eq.${articleId},raw_data->>key.like.estado:${articleId}:*,raw_data->>key.like.individual:${articleId}:*`);
          const conflicts = nativeError ? [] : conflictingPPNativeRows(canonicalRow, nativeRows ?? []);
          if (conflicts.length === 1) {
            const proof = officialStateReplay(canonicalRow, nativeRows ?? []);
            if (proof) {
              const { data: files, error } = await supabase.from('estado_attachment_queue')
                .select('id,publicacion_id,remote_url,storage_path,status,validation_evidence')
                .eq('work_item_id', work_item_id).eq('organization_id', workItem.organization_id)
                .eq('publicacion_id', proof.id).eq('status', 'downloaded')
                .eq('remote_url', proof.url).eq('storage_path', proof.path).limit(2);
              if (!error && officialAttachmentMatches(proof, files ?? [])) {
                result.skipped_count++;
                pubLedger.parsed++;
                pubLedger.skippedDuplicate++;
                pubLedger.outcomes.push({ bucket:'SKIPPED_DUPLICATE', reason:'PP_VERIFIED_OFFICIAL_ORIGINAL', publicacion_id:proof.id });
                continue;
              }
            }
          }
          if (nativeError || conflicts.length > 0) {
            const reason = nativeError ? 'PP_NATIVE_IDENTITY_LOOKUP_FAILED' : 'PP_NATIVE_DATE_CONFLICT';
            result.error_code = reason;
            result.errors.push(`${reason}: ${articleId}${conflicts.length ? `; referencias conservadas: ${conflicts.join(',')}` : ''}`);
            pubLedger.parsed++;
            pubLedger.errored++;
            pubLedger.outcomes.push({ bucket: 'ERROR', title: pub.titulo || null, reason });
            continue;
          }
        } else {
          result.errors.push('PP_NATIVE_IDENTITY_MISSING: fechas explícitas sin artículo nativo válido.');
          result.error_code = 'PP_NATIVE_IDENTITY_MISSING';
          pubLedger.parsed++;
          pubLedger.errored++;
          pubLedger.outcomes.push({ bucket: 'ERROR', title: pub.titulo || null, reason: 'PP_NATIVE_IDENTITY_MISSING' });
          continue;
        }
      }

      // NOTE: Inline dedup removed — the RPC handles dedup internally via
      // (work_item_id, hash_fingerprint) lookup. The previous inline check caused
      // phantom skips when the table was empty but the else-branch fallthrough
      // incorrectly incremented skipped_count.

      // LOG: What we're about to insert
      console.log('[sync-pub] Upserting record:', {
        title: pub.titulo?.slice(0, 50),
        asset_id: pub.asset_id,
        fecha_publicacion: fechaPublicacion,
        pdf_url: pub.pdf_url?.slice(0, 80),
      });

      // ── Upsert via RPC with explicit sources[] array merge ──
      // Date semantics — RATIFICADO iteración 6.2, now enforced inside the
      // shared mapper: SAMAI reports providencia dates (published_at at 00:00
      // America/Bogota, fecha_fijacion NULL); Publicaciones reports the real
      // fijación. No date logic lives in this function anymore.
      const sourceProvider = canonicalRow.source;
      const isSamai = sourceProvider === 'samai_estados';
      const effectiveEstadoDate = canonicalRow.fecha_fijacion
        ? canonicalRow.fecha_fijacion.slice(0, 10)
        : null;

      const refreshedLegacyIds = needsPPIdentityCheck
        ? [] : await refreshLegacyPdfRowsForProxy(
        supabase,
        work_item_id,
        workItem.organization_id,
        fingerprint,
        pub,
        parsedFecha,
      );

      if (refreshedLegacyIds.length > 0) {
        result.skipped_count += refreshedLegacyIds.length;
        if (isSamai && result.samai_estados_summary) {
          recordSamaiOutcome(result.samai_estados_summary, normalizedRadicado, 'SKIPPED_CROSS_SOURCE', pub.titulo || 'Sin título', 'Refreshed an existing legacy publication row');
        }
        continue;
      }

      // Only SAMAI rows assert a NULL desfijación; for Publicaciones the key is
      // omitted so an existing, separately-derived desfijación is preserved.
      const rpcRecord: Record<string, unknown> = { ...canonicalRow };
      if (!isSamai) delete rpcRecord.fecha_desfijacion;

      const { data: rpcResult, error: insertError } = await supabase.rpc('rpc_upsert_work_item_publicaciones', {
        records: JSON.stringify([rpcRecord]),
      });

      if (insertError) {
        console.error(`[sync-pub] RPC client error: ${JSON.stringify(insertError)}`);
        result.errors.push(`Upsert failed for ${pub.titulo}: ${insertError.message}`);
        pubLedger.parsed++;
        pubLedger.errored++;
        pubLedger.outcomes.push({
          bucket: 'ERROR',
          title: pub.titulo || null,
          reason: insertError.message,
        });
        if (isSamai && result.samai_estados_summary) {
          recordSamaiOutcome(
            result.samai_estados_summary,
            normalizedRadicado,
            'ERROR',
            pub.titulo || 'Sin título',
            insertError.message,
          );
        }
      } else {
        const counts = rpcResult as {
          parsed_count?: number;
          inserted_count: number;
          updated_count: number;
          skipped_count: number;
          structural_count?: number;
          rejected_count?: number;
          error_count?: number;
          unique_violation_count?: number;
          errors?: string[];
          outcomes?: Array<{ bucket: SamaiPersistBucket; title?: string; reason?: string }>;
          persisted_publicacion_id?: string | null;
        };

        // Ledger accumulation (per-row buckets straight from the RPC).
        pubLedger.parsed += counts.parsed_count ?? 1;
        pubLedger.inserted += counts.inserted_count || 0;
        pubLedger.updated += counts.updated_count || 0;
        pubLedger.skippedStructural += counts.structural_count || 0;
        pubLedger.skippedDuplicate += Math.max(
          0,
          (counts.skipped_count || 0) - (counts.structural_count || 0),
        );
        pubLedger.rejected += counts.rejected_count || 0;
        pubLedger.errored += counts.error_count || 0;
        pubLedger.uniqueViolations += counts.unique_violation_count || 0;
        if (Array.isArray(counts.outcomes)) {
          pubLedger.outcomes.push(...(counts.outcomes as Array<Record<string, unknown>>));
        }

        if (isSamai && result.samai_estados_summary) {
          const terminal = counts.outcomes?.[0];
          if (terminal) {
            recordSamaiOutcome(
              result.samai_estados_summary,
              normalizedRadicado,
              terminal.bucket,
              terminal.title || pub.titulo || 'Sin título',
              terminal.reason || terminal.bucket,
            );
          }
        }
        
        // ── Check for RPC-internal errors (caught by EXCEPTION handler inside RPC) ──
        if (counts.errors && counts.errors.length > 0 && counts.errors.some((e: string) => e.length > 0)) {
          const rpcErrors = counts.errors.filter((e: string) => e.length > 0);
          console.error(`[sync-pub] RPC internal errors for ${pub.titulo}:`, rpcErrors);
          result.errors.push(`RPC error for ${pub.titulo}: ${rpcErrors.join('; ')}`);
        }
        
        if (counts.inserted_count > 0) {
          console.log(`[sync-pub] ✅ Inserted: ${pub.titulo} (fecha: ${fechaPublicacion})`);
          result.inserted_count++;
          attemptedPubFingerprints.push(fingerprint);
          
          if (parsedFecha && (!newestDate || parsedFecha > newestDate)) {
            newestDate = parsedFecha;
            newestInsertedFingerprint = fingerprint;
          }

          // Track inserted publication for response
          result.inserted.push({
            id: 'rpc-inserted',
            title: pub.titulo || pub.key || 'Sin título',
            pdf_url: pub.pdf_url || null,
            entry_url: pub.url || null,
            fecha_fijacion: effectiveEstadoDate || parsedFecha,
            fecha_desfijacion: null,
            tipo_publicacion: pub.tipo || pub.clasificacion?.categoria || null,
            terminos_inician: null,
          });

          // ITER10 ALERT DOCTRINE: a newly ingested estado is timeline content,
          // not an alert. Emission removed at source (see Línea procesal).
          // Deadline/term generators remain the only path that can raise an alert.

        } else if (counts.updated_count > 0) {
          console.log(`[sync-pub] ♻️ Provenance merged for: ${pub.titulo}`);
          result.skipped_count++;
        } else if (counts.skipped_count > 0) {
          console.log(`[sync-pub] ⏭️ Dedup skipped: ${pub.titulo}`);
          result.skipped_count++;
        } else {
          // Neither inserted, updated, nor skipped — this is an anomaly
          console.warn(`[sync-pub] ⚠️ RPC returned zero counts for ${pub.titulo}: ${JSON.stringify(counts)}`);
          result.errors.push(`Anomaly: zero counts for ${pub.titulo}`);
        }

        // ============= QUEUE ATTACHMENT DOWNLOAD (DURABLE) =============
        // Runs on ANY successful RPC outcome (inserted / updated / skipped) so
        // idempotent re-syncs still materialize PDFs that were missing before.
        // The enqueue itself is idempotent via UNIQUE(publicacion_id, remote_url).
        const rowExists =
          (counts.inserted_count || 0) +
            (counts.updated_count || 0) +
            (counts.skipped_count || 0) >
          0;
        // Read once AFTER the upsert: the database guard retains official
        // recovery evidence atomically when an older provider response omits
        // its PDF. Queue that exact persisted URL as well, never derived from
        // title/date or borrowed from another publication.
        let persistedPub: { id: string; raw_data?: unknown } | null = null;
        if (rowExists) {
          const persistedId = typeof counts.persisted_publicacion_id === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(counts.persisted_publicacion_id)
            ? counts.persisted_publicacion_id : null;
          let persistedQuery = supabase.from('work_item_publicaciones')
            .select('id,raw_data')
            .eq('work_item_id', work_item_id)
            .eq('organization_id', workItem.organization_id);
          persistedQuery = persistedId ? persistedQuery.eq('id', persistedId)
            : persistedQuery.eq('hash_fingerprint', fingerprint);
          const { data, error } = await persistedQuery.maybeSingle();
          if (error || !data?.id) {
            result.attachment_enqueue_failed = (result.attachment_enqueue_failed || 0) + 1;
            result.warnings.push('Documentos pendientes: no se confirmó la identidad persistida de una publicación.');
            console.warn(JSON.stringify({ tag: '[sync-pub]', event: 'attachment_enqueue_failed', reason: 'publicacion_lookup_failed', work_item_id, fingerprint, error: error?.message || 'row_not_found' }));
          } else persistedPub = data;
        }
        const attachmentUrls = persistedPub
          ? withRetainedOfficialPublicationUrls(publicationDownloadUrls(pub, {
            units: fetchResult.publicaciones, index, radicado: normalizedRadicado,
          }), persistedPub)
          : [];
        for (const remoteUrl of attachmentUrls) {
          try {
            const filename =
              remoteUrl.split('/').pop() || pub.titulo || 'attachment.pdf';
            const pubRow = persistedPub!;
            {
              // A different URL may be a different annex. Never repoint all
              // pending documents to one primary PDF, or overwrite a stored
              // primary path with an unverified remote link during a retry.

              // Insert-if-absent only: on conflict the existing row keeps its
              // status and attempt_count (no budget reset — LS1(a)).
              const { error: enqueueErr } = await supabase
                .from('estado_attachment_queue')
                .upsert(
                  {
                    work_item_id,
                    publicacion_id: pubRow.id,
                    organization_id: workItem.organization_id,
                    remote_url: remoteUrl,
                    filename: filename.slice(0, 255),
                    status: 'pending',
                    attempt_count: 0,
                    max_attempts: 5,
                    next_retry_at: new Date().toISOString(),
                  },
                  { onConflict: 'publicacion_id,remote_url', ignoreDuplicates: true } as any,
                );

              if (enqueueErr) {
                result.attachment_enqueue_failed =
                  (result.attachment_enqueue_failed || 0) + 1;
                console.warn(
                  JSON.stringify({
                    tag: '[sync-pub]',
                    event: 'attachment_enqueue_failed',
                    reason: 'upsert_error',
                    work_item_id,
                    publicacion_id: pubRow.id,
                    remote_url: remoteUrl,
                    error: enqueueErr.message,
                  }),
                );
              } else {
                result.attachment_enqueued =
                  (result.attachment_enqueued || 0) + 1;
                console.log(
                  `[sync-pub] 📎 Queued attachment download: ${filename.slice(0, 60)} → pub ${pubRow.id}`,
                );
              }
            }
          } catch (attachErr: any) {
            result.attachment_enqueue_failed =
              (result.attachment_enqueue_failed || 0) + 1;
            console.warn(
              JSON.stringify({
                tag: '[sync-pub]',
                event: 'attachment_enqueue_failed',
                reason: 'exception',
                work_item_id,
                fingerprint,
                error: attachErr?.message || String(attachErr),
              }),
            );
          }
        }
      }
    }

    result.newest_publication_date = newestDate;
    
    // ── LAYER 2: POST-INSERT VERIFICATION ──
    if (result.inserted_count > 0 && attemptedPubFingerprints.length > 0) {
      try {
        const { data: persistedPubs, error: verifyErr } = await supabase
          .from('work_item_publicaciones')
          .select('hash_fingerprint')
          .eq('work_item_id', work_item_id)
          .in('hash_fingerprint', attemptedPubFingerprints);

        if (!verifyErr && persistedPubs) {
          const persistedSet = new Set(persistedPubs.map((r: any) => r.hash_fingerprint));
          const missingFps = attemptedPubFingerprints.filter(fp => !persistedSet.has(fp));

          if (missingFps.length > 0) {
            const msg = `[DATA_LOSS_DETECTED] ${missingFps.length}/${attemptedPubFingerprints.length} pub inserts did NOT persist for ${work_item_id} (likely trigger bug)`;
            console.error(msg);
            result.warnings.push(msg);
            result.errors.push(msg);
            result.inserted_count = persistedSet.size;

            try {
              await supabase.from('trigger_error_log').insert({
                trigger_name: 'POST_INSERT_VERIFY',
                table_name: 'work_item_publicaciones',
                error_message: `${missingFps.length} inserts silently failed for work_item ${work_item_id}`,
                work_item_id,
              });
            } catch (_logErr) { /* best-effort */ }
          } else {
            console.log(`[VERIFY_OK] All ${attemptedPubFingerprints.length} pub inserts verified persisted`);
          }
        } else result.errors.push(`PERSISTENCE_READBACK_FAILED: ${verifyErr?.message ?? 'no rows returned'}`);
      } catch (verifyError: any) {
        console.warn(`[VERIFY_INSERTS] Pub verification query failed: ${verifyError?.message}`);
        result.errors.push('PERSISTENCE_READBACK_FAILED');
      }
    }

    if (historical) {
      // This is an import of an already observed window, not a daily source
      // attempt. Do not update sync clocks, baselines, daily markers or invoke
      // other providers. The original observation is carried with each row.
      return jsonResponse({ ...result, ok:result.errors.length === 0, historical_replay:true,
        historical_window:historical, historical_rows:historicalRead,
        source_complete:false, source_query_attempted:false }, 200);
    }

    if (reconcilePP) {
      // Positive evidence is independent of plan completion. Do not acknowledge
      // the current day or another channel merely because an upsert succeeded.
      const accounted = result.errors.length===0 && pubLedger.rejected===0 && pubLedger.errored===0
        && result.inserted_count + result.skipped_count === fetchResult.publicaciones.length;
      return jsonResponse({...result,source_only:'publicaciones',source_query_attempted:false,
        aggregate_scope_complete:false,reconciliation:true,source_complete:false,
        pp_window_confirmed:result.source_complete===true && !fetchResult.readIncomplete,
        inventory_accounted:accounted,ok:accounted && !fetchResult.readIncomplete},200);
    }
    // An incomplete batch or failed verification must not advance the baseline.
    if (!ppReceiptId && result.source_only !== 'samai_estados' && result.inserted_count > 0 && result.errors.length === 0 && !fetchResult.readIncomplete && newestInsertedFingerprint) {
      const { error: baselineError } = await supabase.from('work_items').update({
        latest_estado_fingerprint:newestInsertedFingerprint, latest_estado_at:new Date().toISOString(),
      }).eq('id',work_item_id);
      if (baselineError) result.errors.push(`BASELINE_UPDATE_FAILED: ${baselineError.message}`);
    }

    // BUG FIX 2.3: If errors[] is non-empty, classify as PARTIAL, not SUCCESS
    if (result.samai_estados_summary?.called) {
      const summary = result.samai_estados_summary;
      summary.accounted_count = Object.values(summary.buckets ?? {}).reduce((sum, count) => sum + count, 0);
      const parsed = summary.parsed_count ?? summary.raw_count ?? 0;
      if (parsed > summary.accounted_count) {
        const missing = parsed - summary.accounted_count;
        for (let i = 0; i < missing; i++) {
          recordSamaiOutcome(summary, normalizedRadicado, 'ERROR', 'Fila SAMAI no identificada', 'Parsed row reached no terminal persistence bucket');
        }
        summary.accounted_count = parsed;
        result.errors.push(`PERSIST_MISMATCH: ${missing} SAMAI row(s) were not accounted`);
      }
    }

    if (result.errors.length > 0) {
      if (result.inserted_count > 0) {
        result.ok = false;
        result.status = 'PENDING_UPSTREAM';
        result.source_complete = false;
        result.result_code = 'PENDING_UPSTREAM';
        result.warnings.push(`${result.errors.length} RPC error(s) occurred but ${result.inserted_count} publications were inserted`);
      } else {
        result.ok = false;
        result.status = 'ERROR'; // Nothing inserted AND errors present — this is a failure
        result.result_code = 'ERROR';
      }
    } else {
      result.ok = true;
      result.status = 'SUCCESS';
      // A stored PP inventory can contain old rows even for a certified empty
      // window. A multi-source result still accounts for the combined inventory.
      if (result.pp_window && !result.samai_estados_summary?.called) {
        result.result_code = result.pp_window.outcome;
      } else if (result.inserted_count === 0 && result.skipped_count === 0) {
        result.result_code = result.samai_estados_summary?.contract_mismatch
          ? 'CONTRACT_MISMATCH'
          : 'SUCCESS_EMPTY';
      } else {
        result.result_code = 'SUCCESS_WITH_DATA';
      }
    }

    if (fetchResult.readIncomplete || result.result_code === 'CONTRACT_MISMATCH') {
      result.ok = false;
      result.source_complete = false;
      result.result_code = fetchResult.readIncomplete ? 'PENDING_UPSTREAM' : 'CONTRACT_MISMATCH';
      (result as any).status = fetchResult.readIncomplete ? 'PENDING_UPSTREAM' : 'CONTRACT_MISMATCH';
      if (fetchResult.readIncomplete) (result as any).pending_upstream = true;
      result.warnings.push('Se conserva el inventario obtenido; la consulta pública diaria sigue incompleta u obsoleta.');
      if (!storedOnly) await schedulePubRecheck(supabase, work_item_id, workItem, normalizedRadicado, result, true);
    }

    { const attributed = attributeAttemptedProviders(providerAttempts); if (attributed) result.provider_used = attributed; }
    if (isSamaiOnly) {
      result.source_complete = result.ok && result.samai_estados_summary?.source_query_complete === true
        && samaiAccountingComplete(result.samai_estados_summary);
      result.persistencia_completa = result.source_complete;
      if (!result.source_complete && result.ok) {
        result.ok = false;
        result.result_code = 'PENDING_UPSTREAM';
      }
    }
    // Set initial sync completion marker only on a completed read.
    if (result.ok && !ppReceiptId && result.source_only !== 'samai_estados') try {
      await supabase
        .from('work_items')
        .update({ pubs_initial_sync_completed_at: new Date().toISOString() } as any)
        .eq('id', work_item_id)
        .is('pubs_initial_sync_completed_at' as any, null);
    } catch (_markerErr) { /* best-effort */ }

    // Advance last_successful_sync_at ONLY on genuine success (result.ok===true).
    // Semantically distinct from last_synced_at ("último intento") — this tracks
    // "último éxito" and never advances on ERROR / CONTRACT_MISMATCH paths.
    if (result.ok && result.source_query_attempted !== false) {
      try {
        await supabase
          .from('work_items')
          .update({ last_successful_sync_at: new Date().toISOString() } as any)
          .eq('id', work_item_id);
      } catch (_lssErr) { /* best-effort — do not fail the sync on this */ }
    }

    console.log(`[sync-pub] Completed: inserted=${result.inserted_count}, skipped=${result.skipped_count}, alerts=${result.alerts_created}, attachment_enqueued=${result.attachment_enqueued || 0}, attachment_enqueue_failed=${result.attachment_enqueue_failed || 0}`);

    // ============= EXTERNAL PROVIDER ENRICHMENT FOR PUBLICACIONES =============
    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
      const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
      const adminDb = createClient(supabaseUrl, supabaseServiceKey);

      const { data: pubGlobalRoutes } = storedOnly ? {data: []} : await adminDb
        .from('provider_category_routes_global')
        .select('id, workflow, scope, provider_connector_id, enabled, provider_connectors(id, name, key)')
        .eq('workflow', workItem.workflow_type)
        .in('scope', ['PUBS', 'BOTH'])
        .eq('enabled', true)
        .order('priority');

      const { data: pubOrgRoutes } = storedOnly ? {data: []} : await adminDb
        .from('provider_category_routes_org_override')
        .select('id, workflow, scope, provider_connector_id, enabled, provider_connectors(id, name, key)')
        .eq('organization_id', workItem.organization_id)
        .eq('workflow', workItem.workflow_type)
        .in('scope', ['PUBS', 'BOTH'])
        .eq('enabled', true)
        .order('priority');

      const pubRoutes = (pubOrgRoutes && pubOrgRoutes.length > 0) ? pubOrgRoutes : (pubGlobalRoutes || []);

      if (pubRoutes.length > 0) {
        console.log(`[sync-pub] External provider enrichment: ${pubRoutes.length} route(s)`);

        for (const route of pubRoutes) {
          const connectorId = route.provider_connector_id;
          const connectorName = (route as any).provider_connectors?.name;
          const isOrgRoute = pubOrgRoutes && pubOrgRoutes.length > 0;

          let instanceQuery = adminDb
            .from('provider_instances')
            .select('id, name, base_url, scope, organization_id')
            .eq('connector_id', connectorId)
            .eq('is_enabled', true);
          if (isOrgRoute) instanceQuery = instanceQuery.eq('organization_id', workItem.organization_id);
          else instanceQuery = instanceQuery.is('organization_id', null);

          const { data: instances } = await instanceQuery.order('created_at', { ascending: false }).limit(1);
          const instance = instances?.[0];

          if (!instance) {
            console.warn(`[sync-pub] SKIP provider ${connectorName}: no instance`);
            continue;
          }

          // The native adapter already attempted GET /persistido for this
          // service. Preserve its result, including failures, and avoid the
          // external connector's duplicate POST /snapshot for the same PUBS.
          if (redundantSamaiPublicationRoute({
            connectorKey: (route as any).provider_connectors?.key,
            scope: route.scope,
            instanceBaseUrl: instance.base_url,
            instanceScope: instance.scope,
            instanceOrganizationId: instance.organization_id,
            organizationRoute: Boolean(isOrgRoute),
            nativeReadBaseUrl: nativeSamaiStoredReadBaseUrl,
          })) {
            console.log('[sync-pub] SAMAI stored read already handled this publication route');
            continue;
          }

          const { data: existingSource } = await adminDb
            .from('work_item_sources')
            .select('id')
            .eq('work_item_id', work_item_id)
            .eq('provider_instance_id', instance.id)
            .maybeSingle();

          let sourceId = existingSource?.id;
          if (!sourceId) {
            const { data: newSource } = await adminDb
              .from('work_item_sources')
              .insert({
                work_item_id,
                provider_instance_id: instance.id,
                organization_id: workItem.organization_id,
                provider_case_id: workItem.radicado || work_item_id,
                source_input_type: 'RADICADO',
                source_input_value: workItem.radicado || work_item_id,
                scrape_status: 'SCRAPING_PENDING',
              })
              .select('id')
              .single();
            sourceId = newSource?.id;
          }

          if (sourceId) {
            try {
              console.log(`[sync-pub] Calling external provider: ${connectorName}`);
              await fetch(
                `${supabaseUrl}/functions/v1/provider-sync-external-provider`,
                {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${supabaseServiceKey}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ work_item_source_id: sourceId, work_item_id, provider_instance_id: instance.id }),
                }
              );
            } catch (e: any) {
              console.warn(`[sync-pub] Provider call failed (non-blocking):`, e?.message);
            }
          }
        }
      }
    } catch (e: any) {
      console.warn(`[sync-pub] Provider enrichment failed:`, e?.message);
    }

    // ── Record external_sync_run for publicaciones (best-effort) ──
    try {
      const invokedBy = (_scheduled || isServiceRole) ? 'CRON' : 'MANUAL';
      const ppCode = result.ok && result.pp_window ? result.pp_window.outcome : result.result_code;
      const ppStatus = result.ok ? (ppCode === 'SUCCESS_EMPTY' ? 'empty' : 'success') : 'error';
      const { data: runRow } = await supabase.from('external_sync_runs').insert({
        work_item_id,
        organization_id: workItem.organization_id,
        invoked_by: invokedBy,
        trigger_source: 'sync-publicaciones-by-work-item',
        started_at: new Date(Date.now() - (result.provider_latency_ms || 0)).toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: result.provider_latency_ms || 0,
        status: result.ok ? (result.source_only === 'samai_estados' ? 'PARTIAL' : 'SUCCESS') : (result.errors.length > 0 ? 'FAILED' : 'PARTIAL'),
        // chk_failed_run_declares_reason — never write a FAILED row without a code.
        error_code: !result.ok
          ? (result.result_code || 'UNSPECIFIED_ERROR')
          : null,
        provider_attempts: canonicalizeAttemptsForPersist([
          {
            provider: 'publicaciones',
            data_kind: 'ESTADOS',
            // BB2 — declare the routing skip instead of asserting a PP read
            // that never happened (CPACA estados are SAMAI_ESTADOS only).
            status: shouldFetchPP ? ppStatus : 'skipped',
            // A routing skip is NOT a failed read: 'RUN_FAILED' here made the
            // coverage grader count CPACA matters as PP errors.
            outcome: shouldFetchPP
              ? persistedProviderOutcome({ status: ppStatus, resultCode: ppCode,
                insertedCount: result.pp_window ? 0 : result.inserted_count })
              : (result.source_only === 'samai_estados' ? 'SKIPPED_CHANNEL_NOT_REQUESTED' : 'ROUTING_SKIP_PP_NOT_IN_CHAIN'),

            result_code: shouldFetchPP ? ppCode : (result.source_only === 'samai_estados' ? 'SKIPPED_CHANNEL_NOT_REQUESTED' : 'ROUTING_SKIP_PP_NOT_IN_CHAIN'),
            ...(shouldFetchPP ? { pp_window: result.pp_window ?? null, backend_trace: (result as any).backend_trace ?? null } : {}),
            latency_ms: shouldFetchPP ? (result.provider_latency_ms || 0) : 0,
            inserted_count: shouldFetchPP ? result.inserted_count : 0,
            skipped_count: shouldFetchPP ? result.skipped_count : 0,
          },

          ...(result.samai_estados_summary
            ? [{
                provider: 'samai_estados',
                data_kind: 'ESTADOS',
                status: result.samai_estados_summary.status || 'unknown',
                outcome: persistedProviderOutcome({
                  status: result.samai_estados_summary.status,
                  resultCode: result.samai_estados_summary.contract_mismatch ? 'PENDING_UPSTREAM' : result.result_code,
                  insertedCount: result.samai_estados_summary.merged_new,
                }),
                http_status: result.samai_estados_summary.http_status,
                latency_ms: result.samai_estados_summary.duration_ms || 0,
                raw_count: result.samai_estados_summary.raw_count,
                merged_new: result.samai_estados_summary.merged_new,
                contract_mismatch: result.samai_estados_summary.contract_mismatch || false,
                error: result.samai_estados_summary.error,
              }]
            : []),
        ]),
        total_inserted_pubs: result.inserted_count,
        total_skipped_pubs: result.skipped_count,
        error_message: result.errors.length > 0
          ? result.errors.join('; ').slice(0, 500)
          : (result.samai_estados_summary?.contract_mismatch
              ? `CONTRACT_MISMATCH: SAMAI Estados EMPTY with recent Fijación actuaciones (${result.samai_estados_summary.raw_count ?? 0} raw)`
              : null),
        details: result.samai_estados_summary
          ? { samai_estados: result.samai_estados_summary, daily_trace_id: result.daily_trace_id,
            ...(result.source_only ? {source_only:result.source_only, aggregate_scope_complete:false} : {}) }
          : {},
      }).select('id').single();

      // ── KJ3 — PERSIST THE BODY WE ACTUALLY READ, EVERY PASS ──────────────
      // Three defects, one silence: the ack stage value is rejected by the
      // CHECK, payload_size_bytes is a GENERATED column we were inserting
      // into, and persistence only ran when a /procesar-radicado ack existed —
      // which the nightly never produces. A persistence failure must leave a
      // trace, so the error is recorded on the run, not console.warn'd away.
      const payloadWrites: Array<{ kind: string; row: Record<string, unknown> }> = [];

      if (fetchResult?.historicoRead) {
        const h = fetchResult.historicoRead;
        payloadWrites.push({
          kind: 'HISTORICO_READ',
          row: {
            sync_run_id: runRow?.id ?? null,
            work_item_id,
            radicado: h.radicado,
            provider_name: 'publicaciones',
            // Stage vocabulary reported to the doctor (KJ3c) and NOT changed
            // in this pass: 'response' is the only admitted value that fits.
            stage: 'response',
            endpoint: h.endpoint,
            http_status: h.http_status,
            payload_json: { kind: 'HISTORICO_READ', ...h },
          },
        });
      }

      // JN4 — KEEP THE ACK. Including the empty one. The provider emits a
      // verdict (run_status, enumeracion[]) and we store it verbatim, never
      // interpreted: CATEGORIA_NO_RECONOCIDA is under-determined upstream.
      if (fetchResult?.procesarAck) {
        const a = fetchResult.procesarAck;
        payloadWrites.push({
          kind: 'PROCESAR_RADICADO_ACK',
          row: {
            sync_run_id: runRow?.id ?? null,
            work_item_id,
            radicado: a.radicado,
            provider_name: 'publicaciones',
            // KM2 — the discriminant lives in the column now, not only in
            // payload_json.kind. The CHECK admits PROCESAR_RADICADO_ACK.
            stage: 'PROCESAR_RADICADO_ACK',
            endpoint: a.endpoint,
            http_status: a.http_status,
            run_status: a.run_status,
            enumeracion: a.enumeracion,
            payload_json: { kind: 'PROCESAR_RADICADO_ACK', ...a },
          },
        });
      }

      for (const write of payloadWrites) {
        const { error: payloadErr } = await supabase
          .from('external_sync_run_payloads')
          .insert(write.row as any);
        if (payloadErr) {
          const msg = `PAYLOAD_PERSIST_FAILED (${write.kind}): ${payloadErr.message}`;
          console.error(JSON.stringify({ tag: '[sync-pub][kj3]', event: 'payload_persist_failed', kind: write.kind, work_item_id, error: payloadErr.message }));
          result.warnings.push(msg);
        }
      }


      // ── Iteration 13.1: dump the per-row buckets and reconcile the run ──
      const pubAccounted =
        pubLedger.inserted +
        pubLedger.updated +
        pubLedger.skippedDuplicate +
        pubLedger.skippedStructural;
      const pubUnaccounted = Math.max(
        0,
        pubLedger.parsed - pubAccounted - pubLedger.rejected - pubLedger.errored,
      );

      if (pubLedger.parsed > 0 || pubUnaccounted > 0 || pubLedger.errored > 0) {
        try {
          await supabase.from('sync_persist_buckets').insert({
            work_item_id,
            organization_id: workItem.organization_id,
            sync_run_id: runRow?.id ?? null,
            provider: result.source_only ?? 'publicaciones',
            data_kind: 'PUBLICACIONES',
            parsed_count: pubLedger.parsed,
            inserted_count: pubLedger.inserted,
            updated_count: pubLedger.updated,
            skipped_duplicate_count: pubLedger.skippedDuplicate,
            skipped_structural_count: pubLedger.skippedStructural,
            rejected_count: pubLedger.rejected,
            error_count: pubLedger.errored,
            unaccounted_count: pubUnaccounted,
            outcomes: pubLedger.outcomes
              .filter((o) => o.bucket !== 'SKIPPED_DUPLICATE' || o.reason === 'PP_VERIFIED_OFFICIAL_ORIGINAL')
              .slice(0, 200),
          });
        } catch { /* ledger is best-effort */ }

        if (result.source_only !== 'samai_estados') await reconcileSyncRunPersistence(supabase, runRow?.id ?? null, {
          parsed: pubLedger.parsed,
          inserted: pubLedger.inserted,
          updated: pubLedger.updated,
          skippedDuplicate: pubLedger.skippedDuplicate,
          skippedStructural: pubLedger.skippedStructural,
          rejected: pubLedger.rejected,
          errored: pubLedger.errored,
        }, 'PUBS');
      }
    } catch (_traceErr) { /* best-effort */ }

    return jsonResponse(result);

  } catch (err) {
    console.error('[sync-pub] Unhandled error:', err);
    // Never bubble a 500 to user-facing callers. Return a structured
    // degraded response so login/creation flows do not fail hard.
    return jsonResponse({
      ok: false,
      error: 'INTERNAL_ERROR',
      status: 'internal_error',
      stage: 'unhandled',
      pg_message: err instanceof Error ? err.message : null,
      reason: err instanceof Error ? err.message : 'An unexpected error occurred',
    }, 200);
  }
}, { function_name: "sync-publicaciones-by-work-item", default_operation: "publicaciones" }));

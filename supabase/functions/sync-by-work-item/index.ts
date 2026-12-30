/**
 * sync-by-work-item Edge Function
 * 
 * PRODUCTION-GRADE sync for existing work items using external judicial APIs.
 * 
 * Features:
 * - Multi-tenant safe: validates user is member of work_item's organization
 * - CPNU primary + SAMAI fallback for radicado workflows
 * - TUTELAS API for TUTELA workflows (tutela_code-based)
 * - All external URLs come from the pinned upstream registry (ITER48: SAMAI/TUTELAS overrides deleted)
 * - Idempotent: uses hash_fingerprint to prevent duplicates
 * - **NEW**: Detailed trace logging via sync_traces table for debugging
 * 
 * Input: { work_item_id: string }
 * Headers: X-Trace-Id (optional, for debugging)
 * Output: { ok, inserted_count, skipped_count, latest_event_date, provider_used, warnings, errors, trace_id }
 */

import { admitDailyUpdate, admitCpnuContinuation, continuationProviders, samaiContinuationProviders, dailyDuplicateBody, rememberAdmission, type DailyAdmission } from '../_shared/dailyUpdateGate.ts';
import { mayConsumeStoredCpnu, mayConsumeStoredSamai } from '../_shared/storedActAdmission.ts';
import { refuseScheduledScrape, SCRAPING_SKIP } from '../_shared/scheduledScraping.ts';
import { extractActOrigin, resolveActIdentity, toActIdentityCandidate, buildAnexosInventario, type CandidateRow, type HistoricalRepairScope } from "../_shared/actOriginIdentity.ts";
import { loadAllActiveActIdentities, compactActIdentityRow, resolvePersistedAct, ActLoadError, enrichPersistedAct } from "../_shared/actBatchState.ts";
import { compactSamaiBatchAct, observedTodayInBogota, parseSamaiBatchRequest, samaiBatchPrefix, SAMAI_BATCH_SIZE, storedSamaiPages } from "../_shared/samaiStoredBatches.ts";
import { fetchStoredSamaiPage } from '../_shared/samaiStoredActPages.ts';
import { assessDeliveryRow, beginDelivery, finishDelivery, type Delivery } from '../_shared/samaiStoredDelivery.ts';
import { ensureSamaiStoredContinuation, samaiContinuationStop, SamaiContinuationError } from '../_shared/samaiStoredContinuation.ts';
import { normalizeSamaiActuaciones } from '../_shared/providerAdapters/samaiAdapter.ts';
import { storedTutelaCpnuReceipt, storedTutelaCpnuMatch, actChanges, acknowledgeChanges, conflictingFiling, readCandidates, sameNative, type ActChanges } from '../_shared/actDeltaDelivery.ts';
import { validRetry, retryMatches, type DeltaRetry } from '../_shared/deltaRetry.ts';
import { failureBucket, redundantSuccessTrace, type FailureLedger } from '../_shared/syncFailureEvidence.ts';

// ITER70 rev.3 — historical contamination repair is DISABLED in normal sync.
// It is enabled only by an approved, backed-up repair naming explicit act ids.
const HISTORICAL_REPAIR_SCOPE: HistoricalRepairScope | null = null;
import { createClient } from "npm:@supabase/supabase-js@2";
import { normalizeTraceError } from "../_shared/normalizeError.ts";
import { recordSyncTimelineEvent, withSyncTimeline, type SyncTimelineEvent } from "../_shared/syncTimeline.ts";
import { pendingSibling, sourceFailure } from "../_shared/sourceFailure.ts";
import { occurredByToday, persistenceIsComplete, requiredSourcesComplete, ingestionOutcome, recordEmptyInitialCompletion } from "../_shared/syncCompletion.ts";
import { isCronCaller } from "../_shared/cronAuth.ts";
import { canonicalizeRole, parseSujetosProcesalesString } from "../_shared/partyNormalization.ts";
import { canonicalActFingerprint } from "../_shared/canonicalFingerprint.ts";
import { resolveProviderLinkage } from "../_shared/recursoStreams.ts";
import {
  resolveDocumentosObservadosEn,
  normalizeActDocumentos,
} from "../_shared/actDocumentos.ts";
import { classifyCautelarEvent } from "../_shared/cautelarEvent.ts";
import { extractRunProvenance } from "../_shared/runProvenance.ts";
import { attemptIsAnsweredAbsence } from "../_shared/providerStrategy.ts";
import { coerceClaseContract, isProcesoPrivado } from "../_shared/claseProcesoContract.ts";
import { decideClaseProcesoWrite } from "../_shared/claseProcesoWriter.ts";
import { getProviderCoverage } from "../_shared/providerCoverageMatrix.ts";
import {
  orchestrateSync,
  createFetchRegistry,
  reconcileSyncRunPersistence,
  type SyncRunContext,
  type SyncRunResult,
  type ProviderFetchFn,
} from "../_shared/syncOrchestrator.ts";
import {
  createLegacyAdapter,
  extractLegacyResult,
  aggregateLegacyResults,
  type LegacyFetchResult,
} from "../_shared/providerAdapters.ts";
import {
  getDbMaxActDate,
  getHistoricalRecordCount,
  persistIngestionMetadata,
  markNeedsCpnuRefresh,
  buildIngestionMetadata,
  type IngestionMetadata,
} from "../_shared/cpnuFreshnessGate.ts";

// ═══════════════════════════════════════════
// SHARED PROVIDER ADAPTERS (Step 3.2)
// These replace ~1100 lines of inline fetch functions.
// ═══════════════════════════════════════════
import {
  fetchFromCpnu as sharedFetchFromCpnu,
  fetchFromSamai as sharedFetchFromSamai,
  type ProviderAdapterResult,
} from '../_shared/providerAdapters/index.ts';
import { toOrchestratorResult, type OrchestratorFetchResult } from '../_shared/providerAdapters/bridge.ts';
import { hearingAlreadyResolved, type VerifiedHearingEvidence } from '../_shared/verifiedHearingEvidence.ts';
import { exclusivelyHearingReview, hearingReviewNote, type HearingReview } from '../_shared/hearingReviewOutcome.ts';
import { emptyReadPersistence } from '../_shared/emptyReadPersistence.ts';
import { cpnuNonDataOutcome } from '../_shared/providerAdapters/cpnuReadEvidence.ts';
import { restrictedAnswerProvider } from '../_shared/providerOutcome.ts';

// ============= FEATURE FLAG =============
// Orchestrator sync can be enabled globally via env var or per-org via atenia_ai_config.
// Per-org toggle (DB) takes precedence over global env var when present.
// Set USE_ORCHESTRATOR_SYNC=true globally, or set use_orchestrator_sync=true per-org in atenia_ai_config.
const USE_ORCHESTRATOR_SYNC_GLOBAL = Deno.env.get("USE_ORCHESTRATOR_SYNC") === "true";

/** Resolve whether to use orchestrator for a specific org (checks per-org toggle first) */
async function shouldUseOrchestrator(supabase: any, organizationId: string): Promise<boolean> {
  // Per-org canary toggle takes precedence
  try {
    const { data } = await supabase
      .from('atenia_ai_config')
      .select('use_orchestrator_sync')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (data?.use_orchestrator_sync === true) return true;
    if (data?.use_orchestrator_sync === false) return false;
  } catch {
    // DB check failed, fall back to global
  }
  return USE_ORCHESTRATOR_SYNC_GLOBAL;
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-trace-id',
};
const serverClientOptions = { auth: { autoRefreshToken: false, persistSession: false } };

// ============= P0-B.3 — SYNC BOUNDARY PRECONDITION =============
// Lightweight in-isolate counters. Refusals must NOT become a new source of
// telemetry exhaust, so they are counted and logged, never persisted.
const refusalCounters = { WORK_ITEM_DELETED: 0, MONITORING_DISABLED: 0 };

// ============= RETRY QUEUE HELPER =============

function jitterMs(minMs: number, maxMs: number): number {
  return Math.floor(minMs + Math.random() * (maxMs - minMs + 1));
}

/**
 * Enqueue a delayed retry for SCRAPING_TIMEOUT failures.
 * Uses UPSERT on (work_item_id, kind) to avoid duplicates.
 */
async function enqueueScrapingRetry(
  supabase: any,
  input: {
    workItemId: string;
    organizationId: string | null;
    radicado: string;
    workflowType: string;
    stage?: string | null;
    provider: string;
    kind: 'ACT_SCRAPE_RETRY' | 'PUB_RETRY';
    scrapingJobId?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  }
): Promise<void> {
  try {
    const nextRunAt = new Date(Date.now() + jitterMs(30_000, 60_000)).toISOString();
    
    // Check if already queued
    const { data: existing } = await (supabase.from('sync_retry_queue') as any)
      .select('id, attempt, max_attempts')
      .eq('work_item_id', input.workItemId)
      .eq('kind', input.kind)
      .maybeSingle();

    if (existing) {
      // Retry worker owns attempt accounting and lease/backoff. Provider
      // execution must not increment the same retry a second time.
      if (existing.attempt < existing.max_attempts) {
        await (supabase.from('sync_retry_queue') as any)
          .update({
            last_error_code: input.errorCode || 'SCRAPING_TIMEOUT',
            last_error_message: input.errorMessage || 'Rescheduled',
            scraping_job_id: input.scrapingJobId || null,
          })
          .eq('id', existing.id);
        console.log(`[sync-by-work-item] Retry evidence updated; attempt and schedule retained`);
      } else {
        console.log(`[sync-by-work-item] Retry already at max attempts (${existing.max_attempts}), not rescheduling`);
      }
      return;
    }

    // Insert new retry task
    await (supabase.from('sync_retry_queue') as any).insert({
      work_item_id: input.workItemId,
      organization_id: input.organizationId,
      radicado: input.radicado,
      stage: input.stage || null,
      kind: input.kind,
      provider: input.provider,
      attempt: 1,
      max_attempts: 3,
      next_run_at: nextRunAt,
      last_error_code: input.errorCode || 'SCRAPING_TIMEOUT',
      last_error_message: input.errorMessage || 'Initial retry scheduled',
      scraping_job_id: input.scrapingJobId || null,
    });

    console.log(`[sync-by-work-item] Retry enqueued: kind=${input.kind}, provider=${input.provider}, next_run_at=${nextRunAt}`);
  } catch (err) {
    // Non-blocking — retry queue is best-effort
    console.warn('[sync-by-work-item] Failed to enqueue retry:', err);
  }
}

// ============= TYPES =============

interface SyncRequest {
  work_item_id: string;
  force_refresh?: boolean;
  /** When false, CPNU adapter must not call /buscar even if snapshot is stale (cron cap) */
  allow_buscar?: boolean;
  _scheduled?: boolean; // When true, skip auth + org membership check (cron/fallback callers)
  _stored_acts_only?: boolean;
  _stored_delta_only?: DeltaRetry;
  _samai_stored_batch?: unknown;
  /** Release-gate payload for deterministic testing (platform admin only) */
  release_gate?: {
    force_empty_provider?: string;
    force_empty_once?: boolean;
  };
}

interface ProviderAttempt {
  provider: string;
  status: 'success' | 'not_found' | 'empty' | 'error' | 'timeout' | 'skipped' | 'restricted';
  latencyMs: number;
  message?: string;
  actuacionesCount?: number;
}

interface SyncResult {
  ok: boolean;
  work_item_id: string;
  workflow_type: string;
  inserted_count: number;
  skipped_count: number;
  latest_event_date: string | null;
  provider_used: string | null;
  provider_attempts: ProviderAttempt[];
  provider_order_reason: string;
  warnings: string[];
  errors: string[];
  trace_id?: string;
  sync_run_id?: string;
  source_observed_at?: string;
  source_query_attempted?: boolean;
  partial?: boolean;
  source_complete?: boolean;
  code?: string; // Error code for client
  persistence_summary?: {
    parsed: number; inserted: number; updated: number; skipped_duplicate: number;
    skipped_structural: number; rejected: number; errored: number; unaccounted: number;
    not_processed?: number;
  };
  persistence_unknown?: { fingerprint: string | null; reason: string }[];
  hearing_document_review?: { count: number; references: HearingReview[]; only_unresolved_effect: boolean };
  // Auto-scraping fields
  scraping_initiated?: boolean;
  scraping_job_id?: string;
  scraping_poll_url?: string;
  scraping_provider?: string;
  scraping_message?: string;
  // CPNU freshness cap fields
  cpnu_buscar_used?: boolean;
  cpnu_buscar_deferred?: boolean;
}

interface WorkItem {
  id: string;
  owner_id: string;
  organization_id: string;
  workflow_type: string;
  radicado: string | null;
  tutela_code: string | null;
  scrape_status: string | null;
  last_crawled_at: string | null;
  expediente_url: string | null;
  authority_name: string | null;
  authority_city: string | null;
  authority_department: string | null;
}

function originProcessId(act: Record<string, unknown>): string | null {
  const raw = (act.raw_data ?? {}) as Record<string, unknown>;
  const v = act._idProceso ?? act.idProceso ?? raw._idProceso ?? raw.idProceso;
  return v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim();
}

interface ActuacionRaw {
  [key: string]: unknown;
  instancia?: string;
  fechaActuacion?: string;
  fecha_actuacion?: string;
  fecha: string;
  actuacion: string;
  anotacion?: string;
  fecha_inicia_termino?: string;
  fecha_finaliza_termino?: string;
  // Registration date (CPNU fechaRegistro / SAMAI fecha_registro)
  fecha_registro?: string;
  // Estado (SAMAI-specific)
  estado?: string;
  // Anexos count (SAMAI) or conDocumentos flag (CPNU)
  anexos?: number;
  // Sequence/index (CPNU consActuacion / SAMAI indice)
  indice?: string;
  indice_posicional?: true;
  // Court/despacho name per actuación (CPNU-specific)
  nombre_despacho?: string;
  // Document attachments (CPNU documentos array — gcs_url is authoritative)
  documentos?: Array<Record<string, unknown>>;
  // ITER67 — provider's own observation timestamp for the documents field.
  documentos_observados_en?: string | null;
  anexos_observacion?: Record<string, unknown>;
}

interface FetchResult {
  ok: boolean;
  actuaciones: ActuacionRaw[];
  expedienteUrl?: string;
  caseMetadata?: {
    corte_status?: string;
    sentencia_ref?: string;
    tutela_code?: string;
    ciudad?: string;
    departamento?: string;
    despacho?: string;
    demandante?: string;
    demandado?: string;
    tipo_proceso?: string;
    // SAMAI-specific metadata fields
    origen?: string;
    ponente?: string;
    clase_proceso?: string;
    etapa?: string;
    ubicacion?: string;
    formato_expediente?: string;
    subclase?: string;
    recurso?: string;
    naturaleza?: string;
    fecha_radicado?: string;
    fecha_presenta_demanda?: string;
    fecha_para_sentencia?: string;
    fecha_sentencia?: string;
    asunto?: string;
    medida_cautelar?: string;
    ministerio_publico?: string;
    total_sujetos?: number;
    // Additional SAMAI metadata
    sala_conoce?: string;
    sala_decide?: string;
    veces_en_corporacion?: number;
    guid?: string;
    consultado_en?: string;
    fuente?: string;
    /** ITER29 — verbatim GCP `claseProveedor` contract block (may be absent). */
    clase_proveedor?: unknown;
  };
  // SAMAI sujetos for demandantes/demandados extraction
  sujetos?: Array<{
    registro?: string;
    tipo: string;
    nombre: string;
    accesoWebActivado?: boolean;
  }>;
  error?: string;
  provider: string;
  isEmpty?: boolean; // Indicates empty result (for fallback logic)
  latencyMs?: number;
  httpStatus?: number;
  sourceObservedAt?: string;
  sourceReadComplete?: boolean;
  // Auto-scraping fields
  scrapingInitiated?: boolean;
  scrapingJobId?: string;
  scrapingPollUrl?: string;
  scrapingMessage?: string;
}

// ============= TRACE LOGGING =============

interface TraceEvent {
  trace_id: string;
  work_item_id: string | null;
  organization_id: string | null;
  workflow_type: string | null;
  step: string;
  provider: string | null;
  http_status: number | null;
  latency_ms: number | null;
  success: boolean;
  error_code: string | null;
  message: string | null;
  meta: Record<string, unknown>;
}

// Log a trace event to the database (non-blocking, fail-safe)
// Enriches with normalized_error_code and body_preview for autonomy engine consumption.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function logTrace(
  supabase: any,
  event: Partial<TraceEvent> & { trace_id: string; step: string }
): Promise<void> {
  if (redundantSuccessTrace(event)) return;
  try {
    // Compute normalized_error_code using canonical shared normalizer
    const normalizedCode = !event.success && event.error_code
      ? normalizeTraceError(event.error_code, event.http_status, event.message)
      : null;
    // Extract body_preview from meta if present
    const bodyPreview = (event.meta?.response_preview as string)?.slice(0, 200)
      || (event.meta?.body_preview as string)?.slice(0, 200)
      || null;

    // Use 'any' cast since sync_traces table may not be in generated types yet
    const { error } = await (supabase.from('sync_traces') as any).insert({
      trace_id: event.trace_id,
      work_item_id: event.work_item_id || null,
      organization_id: event.organization_id || null,
      workflow_type: event.workflow_type || null,
      step: event.step,
      provider: event.provider || null,
      http_status: event.http_status || null,
      latency_ms: event.latency_ms || null,
      success: event.success ?? false,
      error_code: event.error_code || null,
      normalized_error_code: normalizedCode,
      body_preview: bodyPreview,
      message: event.message?.slice(0, 500) || null, // Truncate messages
      meta: event.meta || {},
    });
    if (error) console.warn('[sync-by-work-item] Trace write failed', event.trace_id, event.step, error.code);
  } catch (err) {
    // Fail silently - tracing should never break the main flow
    console.warn('[sync-by-work-item] Failed to log trace:', err);
  }
}

// ============= WORKFLOW-BASED PROVIDER ORDER =============
// 
// NOTIFICATION SOURCES:
// - CGP/LABORAL: ESTADOS are primary notification source (for legal terms)
//   - CPNU primary for enrichment actuaciones, SAMAI fallback
// - CPACA: SAMAI primary (administrative litigation), CPNU optional fallback (disabled)
// - TUTELA: TUTELAS API primary (tutela_code), CPNU fallback if TUTELAS empty/failed
// - PENAL_906: PUBLICACIONES are PRIMARY sync source (called FIRST); CPNU/SAMAI are optional enrichment
// 
// The Estados ingestion pipeline remains canonical for CGP/LABORAL.

type WorkflowType = 'CGP' | 'LABORAL' | 'CPACA' | 'TUTELA' | 'PENAL_906' | 'PETICION' | 'GOV_PROCEDURE';

interface ProviderOrderConfig {
  primary: 'cpnu' | 'samai' | 'publicaciones';
  fallback?: 'cpnu' | 'samai' | null;
  fallbackEnabled: boolean;
  usePublicacionesAsPrimary?: boolean; // For PENAL_906: Publicaciones is the PRIMARY sync source
}

function getProviderOrder(workflowType: string): ProviderOrderConfig {
  // Derive from canonical coverage matrix (single source of truth)
  const actCoverage = getProviderCoverage(workflowType, "ACTUACIONES");
  
  if (!actCoverage.compatible || actCoverage.providers.length === 0) {
    return { primary: 'cpnu', fallback: null, fallbackEnabled: false };
  }
  
  const primaryProvider = actCoverage.providers.find(p => p.role === "PRIMARY");
  const fallbackProvider = actCoverage.providers.find(p => p.role === "FALLBACK");
  
  // Map uppercase matrix keys to lowercase provider keys used by inline fetch functions
  const keyMap: Record<string, 'cpnu' | 'samai' | 'publicaciones'> = {
    'CPNU': 'cpnu',
    'SAMAI': 'samai',
    'PUBLICACIONES': 'publicaciones',
    'SAMAI_ESTADOS': 'samai',
  };
  
  const primary = keyMap[primaryProvider?.key || 'CPNU'] || 'cpnu';
  const candidateFallback = fallbackProvider ? keyMap[fallbackProvider.key] : null;
  const fallback = candidateFallback === 'cpnu' || candidateFallback === 'samai' ? candidateFallback : null;
  
  return {
    primary,
    fallback,
    fallbackEnabled: !!fallback,
  };
}

// ============= HELPERS =============

// ============= SMART CONSOLIDATION ENGINE =============
// Two-tier deduplication for cross-provider TUTELA sync:
// Tier 1: Exact fingerprint per provider (existing, handles same-provider dedup)
// Tier 2: Fuzzy cross-provider match using Jaccard similarity + legal event classification

/**
 * Remove accents, punctuation, collapse whitespace, uppercase
 */
function normalizeTextForComparison(text: string): string {
  return text
    .toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // Remove accents
    .replace(/[^A-Z0-9\s]/g, '')                       // Remove punctuation
    .replace(/\s+/g, ' ')                               // Collapse whitespace
    .trim();
}

/**
 * Jaccard similarity on word tokens (0-1 range)
 */
function normalizedSimilarity(a: string, b: string): number {
  const normA = normalizeTextForComparison(a);
  const normB = normalizeTextForComparison(b);

  const tokensA = new Set(normA.split(/\s+/).filter(Boolean));
  const tokensB = new Set(normB.split(/\s+/).filter(Boolean));

  if (tokensA.size === 0 && tokensB.size === 0) return 1;
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  const intersection = new Set([...tokensA].filter(t => tokensB.has(t)));
  const union = new Set([...tokensA, ...tokensB]);

  return intersection.size / union.size;
}

/**
 * Classify legal event type from description text
 */
function classifyActuacionType(description: string): string {
  const upper = description.toUpperCase();

  if (/SENTENCIA|FALLO/.test(upper)) return 'SENTENCIA';
  if (/AUTO\s+ADMISORIO|ADMITE\s+TUTELA/.test(upper)) return 'AUTO_ADMISORIO';
  if (/AUTO\s+INTERLOCUTORIO/.test(upper)) return 'AUTO_INTERLOCUTORIO';
  if (/AUDIENCIA/.test(upper)) return 'AUDIENCIA';
  if (/IMPUGNA/.test(upper)) return 'IMPUGNACION';
  if (/NOTIFICA/.test(upper)) return 'NOTIFICACION';
  if (/RECURSO/.test(upper)) return 'RECURSO';
  if (/SELECCION.*REVISION|REVISION/.test(upper)) return 'SELECCION_REVISION';
  if (/ARCHIV/.test(upper)) return 'ARCHIVO';
  if (/TRASLADO/.test(upper)) return 'TRASLADO';
  if (/REQUIERE|REQUERIMIENTO/.test(upper)) return 'REQUERIMIENTO';

  return 'OTHER';
}

/**
 * Source priority for TUTELA: determines processing order.
 * Lower court actuaciones: CPNU > SAMAI
 * Corte Constitucional: TUTELAS is authoritative
 */
const TUTELA_SOURCE_PRIORITY: string[] = ['cpnu', 'samai'];

/**
 * Merge TUTELA metadata from multiple providers using "best available" strategy.
 * Called in provider priority order: CPNU → SAMAI → TUTELAS.
 * - Most fields: first non-empty wins (respects call order priority)
 * - Stage: TUTELAS always overrides (Corte Constitucional status is most authoritative)
 * - Additive fields (tutela_code, corte_status, sentencia_ref): take from whoever provides
 * - total_actuaciones: sum across providers (before dedup)
 */
function mergeTutelaMetadata(
  current: Record<string, unknown>,
  incoming: Record<string, unknown>,
  source: string
): Record<string, unknown> {
  const merged = { ...current };

  // First-non-empty for standard fields
  const firstWins = [
    'despacho', 'demandante', 'demandado', 'demandantes', 'demandados',
    'ponente', 'origen', 'clase_proceso', 'etapa', 'ubicacion',
    'formato_expediente', 'tipo_proceso', 'subclase', 'recurso',
    'naturaleza', 'asunto', 'medida_cautelar', 'ministerio_publico',
    'total_sujetos', 'guid', 'consultado_en', 'fuente',
    'sala_conoce', 'sala_decide', 'veces_en_corporacion',
    'fecha_radicado', 'fecha_presenta_demanda', 'fecha_para_sentencia', 'fecha_sentencia',
  ];

  for (const key of firstWins) {
    if (!merged[key] && incoming[key]) {
      merged[key] = incoming[key];
    }
  }

  // ITER48 — no provider outranks another for stage; first non-empty wins.
  if (!merged.stage && incoming.stage) {
    merged.stage = incoming.stage;
  }

  // Additive/authoritative fields — take from whoever provides them
  const additive = ['tutela_code', 'corte_status', 'sentencia_ref'];
  for (const key of additive) {
    if (incoming[key]) merged[key] = incoming[key]; // Last provider with data wins
  }

  // total_actuaciones: sum across providers (before dedup)
  const currentTotal = (merged.total_actuaciones as number) || 0;
  const incomingTotal = (incoming.total_actuaciones as number) || 0;
  if (incomingTotal > 0) {
    merged.total_actuaciones = currentTotal + incomingTotal;
  }

  return merged;
}

interface ConsolidatedActuacion {
  best: ActuacionRaw;
  sources: string[];
  crossProviderData: Record<string, unknown>;
}

/**
 * Find a cross-provider duplicate for a new actuacion among existing consolidated records.
 * Returns the matching record or null if no match.
 */
function findCrossProviderDuplicate(
  newAct: ActuacionRaw,
  newSource: string,
  existingRecords: ConsolidatedActuacion[]
): ConsolidatedActuacion | null {
  // Keep unidentified CPNU rows visible to the persistence ledger.
  if (newAct.indice_posicional) return null;
  const newDate = (newAct.fecha || '').slice(0, 10);

  for (const existing of existingRecords) {
    if (existing.best.indice_posicional) continue;
    const existingDate = (existing.best.fecha || '').slice(0, 10);

    // Rule 1: Same date is REQUIRED
    if (newDate !== existingDate) continue;

    // Rule 2: Same source means NOT a cross-provider comparison (Tier 1 handles it)
    if (existing.sources.length === 1 && existing.sources[0] === newSource) continue;

    // Rule 3: Description similarity via Jaccard
    const descSimilarity = normalizedSimilarity(
      newAct.actuacion || '',
      existing.best.actuacion || ''
    );

    // Rule 4: High similarity (>70%) = same event
    if (descSimilarity > 0.70) {
      return existing;
    }

    // Rule 5: Same legal event type on same date = same event
    const newType = classifyActuacionType(newAct.actuacion || '');
    const existingType = classifyActuacionType(existing.best.actuacion || '');
    if (newType !== 'OTHER' && newType === existingType) {
      return existing;
    }
  }

  return null;
}

// ============= SIGNIFICANT EVENT DETECTION =============
// Detects important judicial events that warrant alerts
// IMPORTANT: Severity must be uppercase to match DB constraint: 'INFO', 'WARNING', 'CRITICAL'

interface SignificantEventInfo {
  type: string;
  title: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
}

const SIGNIFICANT_EVENT_PATTERNS: Array<{ patterns: string[]; info: SignificantEventInfo }> = [
  {
    patterns: ['auto admisorio', 'auto admite demanda', 'admite la demanda', 'se admite demanda'],
    info: { type: 'AUTO_ADMISORIO', title: 'Auto Admisorio detectado', severity: 'INFO' },
  },
  {
    patterns: ['sentencia', 'fallo de primera', 'fallo de segunda', 'se profiere sentencia'],
    info: { type: 'SENTENCIA', title: 'Sentencia detectada', severity: 'CRITICAL' },
  },
  {
    patterns: ['audiencia fijada', 'fija fecha para audiencia', 'señala fecha audiencia'],
    info: { type: 'AUDIENCIA_PROGRAMADA', title: 'Audiencia programada', severity: 'INFO' },
  },
  {
    patterns: ['recurso de apelación', 'concede apelación', 'admite recurso'],
    info: { type: 'APELACION', title: 'Recurso de apelación', severity: 'WARNING' },
  },
  {
    patterns: ['rechaza la demanda', 'rechaza demanda', 'auto de rechazo'],
    info: { type: 'RECHAZO', title: 'Demanda rechazada', severity: 'CRITICAL' },
  },
  {
    patterns: ['inadmite la demanda', 'auto inadmisorio', 'se inadmite'],
    info: { type: 'INADMISION', title: 'Demanda inadmitida', severity: 'WARNING' },
  },
  {
    patterns: ['medida cautelar', 'embargo', 'secuestro de bienes'],
    info: { type: 'MEDIDA_CAUTELAR', title: 'Actuación relacionada con medida cautelar', severity: 'WARNING' },
  },
  {
    patterns: ['ejecutoria', 'queda ejecutoriada', 'en firme'],
    info: { type: 'EJECUTORIA', title: 'Decisión en firme', severity: 'INFO' },
  },
];

function detectSignificantEvent(actuacion: string, anotacion: string): SignificantEventInfo | null {
  const cautelar = classifyCautelarEvent(actuacion, anotacion);
  if (cautelar) return cautelar;
  const textToSearch = `${actuacion} ${anotacion}`.toLowerCase();
  
  for (const { patterns, info } of SIGNIFICANT_EVENT_PATTERNS) {
    for (const pattern of patterns) {
      if (textToSearch.includes(pattern.toLowerCase())) {
        return info;
      }
    }
  }
  
  return null;
}

// ============= STAGE INFERENCE =============
// Lightweight stage inference from actuación text

interface StageSuggestion {
  suggestedStage: string;
  confidence: number;
  reason: string;
}

const STAGE_INFERENCE_PATTERNS: Array<{
  patterns: string[];
  stages: Record<string, string>; // workflow_type -> stage
  confidence: number;
  reason: string;
}> = [
  // ============= AUTO ADMISORIO (HIGH CONFIDENCE) =============
  {
    // CPNU registers admission as "Auto Admite - Auto Avoca - demanda" or
    // "Auto Avoca - Admite demanda"; bare "auto admite" is NOT used because it
    // also prefixes "Auto admite recurso…".
    patterns: ['auto admisorio', 'auto admite demanda', 'admite la demanda', 'se admite demanda', 'admite demanda', 'auto admite - auto avoca - demanda'],
    stages: { CGP: 'AUTO_ADMISORIO', LABORAL: 'AUTO_ADMISORIO', CPACA: 'AUTO_ADMISORIO', TUTELA: 'TUTELA_ADMITIDA' },
    confidence: 0.9,
    reason: 'Auto admisorio detectado en actuación',
  },
  // ============= RADICACIÓN =============
  {
    patterns: ['radicación de proceso', 'radicación demanda', 'se radica demanda'],
    stages: { CGP: 'RADICADO_CONFIRMED', LABORAL: 'RADICACION', CPACA: 'DEMANDA_RADICADA', TUTELA: 'TUTELA_RADICADA' },
    confidence: 0.85,
    reason: 'Radicación de proceso detectada',
  },
  // ============= NOTIFICACIÓN (CGP-specific) =============
  {
    patterns: ['notificación personal', 'se notifica personalmente', 'notificación por estado', 'notificación por aviso'],
    stages: { CGP: 'NOTIFICACION', LABORAL: 'NOTIFICACION', CPACA: 'NOTIFICACION_TRASLADOS' },
    confidence: 0.8,
    reason: 'Notificación detectada',
  },
  // ============= AUDIENCIA INICIAL (CGP) =============
  {
    patterns: ['audiencia inicial', 'fija fecha para audiencia inicial', 'citación audiencia inicial'],
    stages: { CGP: 'AUDIENCIA_INICIAL', LABORAL: 'AUDIENCIA_INICIAL', CPACA: 'AUDIENCIA_INICIAL' },
    confidence: 0.85,
    reason: 'Audiencia inicial detectada',
  },
  // ============= AUDIENCIA DE INSTRUCCIÓN Y JUZGAMIENTO (CGP-specific) =============
  {
    patterns: ['audiencia de instrucción', 'audiencia de juzgamiento', 'audiencia instrucción y juzgamiento', 'audiencia de trámite y juzgamiento'],
    stages: { CGP: 'AUDIENCIA_INSTRUCCION_JUZGAMIENTO', LABORAL: 'AUDIENCIA_TRAMITE_JUZGAMIENTO' },
    confidence: 0.9,
    reason: 'Audiencia de instrucción y juzgamiento detectada',
  },
  // ============= CONTESTACIÓN DEMANDA (CGP) =============
  {
    patterns: ['contestación demanda', 'contesta demanda', 'contestación de la demanda'],
    stages: { CGP: 'CONTESTACION', LABORAL: 'CONTESTACION', CPACA: 'CONTESTACION' },
    confidence: 0.85,
    reason: 'Contestación de demanda detectada',
  },
  // ============= TRASLADO (CGP) =============
  {
    patterns: ['traslado de la demanda', 'traslado demanda', 'corre traslado'],
    stages: { CGP: 'TRASLADO', LABORAL: 'TRASLADO', CPACA: 'TRASLADO_DEMANDA' },
    confidence: 0.8,
    reason: 'Traslado de demanda detectado',
  },
  // ============= SENTENCIA (HIGH CONFIDENCE) =============
  {
    patterns: ['sentencia', 'fallo de primera instancia', 'profiere sentencia', 'se profiere sentencia'],
    stages: { CGP: 'SENTENCIA', LABORAL: 'SENTENCIA_1A_INSTANCIA', CPACA: 'ALEGATOS_SENTENCIA', TUTELA: 'FALLO_PRIMERA_INSTANCIA' },
    confidence: 0.9,
    reason: 'Sentencia detectada en actuación',
  },
  // ============= RECURSOS =============
  {
    patterns: ['recurso de apelación', 'concede apelación', 'interpone recurso', 'recurso de reposición'],
    stages: { CGP: 'RECURSOS', LABORAL: 'APELACION', CPACA: 'RECURSOS', TUTELA: 'FALLO_SEGUNDA_INSTANCIA' },
    confidence: 0.85,
    reason: 'Recurso detectado',
  },
  // ============= MANDAMIENTO DE PAGO (EJECUTIVO CGP) =============
  {
    patterns: ['mandamiento de pago', 'libra mandamiento', 'mandamiento ejecutivo'],
    stages: { CGP: 'MANDAMIENTO_PAGO' },
    confidence: 0.9,
    reason: 'Mandamiento de pago detectado (proceso ejecutivo)',
  },
  // ============= EXCEPCIONES (CGP) =============
  {
    patterns: ['propone excepciones', 'excepciones previas', 'formula excepciones'],
    stages: { CGP: 'EXCEPCIONES', LABORAL: 'EXCEPCIONES' },
    confidence: 0.8,
    reason: 'Excepciones detectadas',
  },
  // ============= PRUEBAS (CGP) =============
  {
    patterns: ['decreto de pruebas', 'decreta pruebas', 'período probatorio'],
    stages: { CGP: 'PRUEBAS', LABORAL: 'PRUEBAS', CPACA: 'PERIODO_PROBATORIO' },
    confidence: 0.8,
    reason: 'Etapa probatoria detectada',
  },
  // ============= ALEGATOS =============
  {
    patterns: ['alegatos de conclusión', 'traslado para alegar', 'presenta alegatos'],
    stages: { CGP: 'ALEGATOS', LABORAL: 'ALEGATOS', CPACA: 'ALEGATOS_SENTENCIA' },
    confidence: 0.75,
    reason: 'Etapa de alegatos detectada',
  },
];

function inferStageFromActuacion(
  workflowType: string,
  actuacion: string,
  anotacion: string
): StageSuggestion | null {
  const textToSearch = `${actuacion} ${anotacion}`.toLowerCase();
  
  for (const { patterns, stages, confidence, reason } of STAGE_INFERENCE_PATTERNS) {
    for (const pattern of patterns) {
      if (textToSearch.includes(pattern.toLowerCase())) {
        const suggestedStage = stages[workflowType];
        if (suggestedStage) {
          return { suggestedStage, confidence, reason };
        }
      }
    }
  }
  
  return null;
}


// TRACE ERROR NORMALIZATION: Uses canonical _shared/normalizeError.ts (imported above).
// Inline normalizeTraceErrorCode removed — single source of truth.
// ============= ERROR CLASSIFICATION =============

/**
 * Classify provider errors into standardized error codes.
 * Used for work_items.last_error_code and sync_traces.error_code.
 *
 * IX3(b)/S5 — a generic catch-all is not a taxonomy entry. A read that produced no
 * FetchResult at all did not fail at the provider: no provider ever answered.
 * That is `NO_PROVIDER_RESPONSE`, and it is a statement about OUR chain, not
 * about the expediente.
 */
function classifyProviderError(
  fetchResult: FetchResult | null | undefined,
  fallbackCode: string
): string {
  if (!fetchResult) return 'NO_PROVIDER_RESPONSE';


  const httpStatus = fetchResult.httpStatus;
  const errorMsg = (fetchResult.error || '').toLowerCase();
  const cpnuOutcome = cpnuNonDataOutcome(fetchResult);
  if (cpnuOutcome) return cpnuOutcome.code;
  const samaiCode = (fetchResult.error || '').match(/^SAMAI_[A-Z_]+/);
  if (samaiCode) return samaiCode[0];

  // HTTP status-based classification
  if (httpStatus) {
    if (httpStatus === 401 || httpStatus === 403) return 'PROVIDER_AUTH_FAILED';
    if (httpStatus === 404) {
      // Distinguish route vs record 404 using memory/observability/404-semantic-classification-v2
      if (errorMsg.includes('not found') && (errorMsg.includes('html') || errorMsg.includes('detail'))) {
        return 'PROVIDER_ROUTE_NOT_FOUND';
      }
      return 'PROVIDER_404';
    }
    if (httpStatus === 429) return 'PROVIDER_RATE_LIMITED';
    if (httpStatus >= 500) return 'PROVIDER_SERVER_ERROR';
  }

  // Message-based classification
  if (errorMsg.includes('timeout') || errorMsg.includes('timed out') || errorMsg.includes('aborted')) {
    return 'PROVIDER_TIMEOUT';
  }
  if (errorMsg.includes('network') || errorMsg.includes('fetch failed') || errorMsg.includes('econnrefused')) {
    return 'NETWORK_ERROR';
  }
  if (errorMsg.includes('rate limit') || errorMsg.includes('too many requests')) {
    return 'PROVIDER_RATE_LIMITED';
  }
  if (fetchResult.isEmpty) return 'PROVIDER_404';
  if (errorMsg.includes('scraping')) return 'SCRAPING_TIMEOUT';

  return fallbackCode || 'PROVIDER_ERROR';
}

/**
 * IX3(c)/S6 — SEAL THE OUTCOME AS SOON AS THE PROVIDER ANSWERS.
 *
 * The five "nunca leídos" matters were read every day: CPNU answered HTTP 200
 * with zero actuaciones in ~59s, and the caller aborted before the pipeline
 * reached its final persistence block. The read therefore never stamped
 * anything on work_items, so a stale `scrape_status`/`last_error_code` from
 * weeks earlier survived forever and the digest kept calling them never-read.
 *
 * The outcome is now written the instant it is known — before ingestion,
 * classification or any other work that can be cut off:
 *   - answered read (data, empty or answered absence) → sealed as a read;
 *     the stale error code is cleared and last_successful_sync_at advances.
 *   - unanswered read → sealed WITH A SPECIFIC CODE. Never null.
 * Scraping-initiated runs are left alone: they are still in flight and the
 * IN_PROGRESS branch owns them.
 */
async function sealReadOutcome(
  supabase: any,
  workItemId: string,
  fetchResult: FetchResult | null,
  providerAttempts: ProviderAttempt[],
  scrapingInitiated: boolean,
  allowSuccess = false,
  effectsPending = false,
): Promise<void> {
  if (scrapingInitiated) return;
  // The common non-data handler records the precise result without ever
  // advancing a complete-read timestamp or incrementing failure counters.
  if (cpnuNonDataOutcome(fetchResult) || (!fetchResult?.ok && restrictedAnswerProvider(providerAttempts))) return;

  const nowIso = new Date().toISOString();
  const answered =
    (fetchResult?.ok === true) ||
    providerAttempts.some((a) => {
      const st = String(a.status ?? '').toLowerCase();
      return st === 'success' || st === 'empty';
    });

  if (answered) {
    // A successful read is not a successful ingestion. Only the empty path
    // or the completed persistence ledger can permit the success stamp.
    if (!allowSuccess) return;
    const successTime = fetchResult?.sourceObservedAt || nowIso;
    const { error } = await supabase
      .from('work_items')
      .update({
        last_checked_at: nowIso,
        last_synced_at: successTime,
        last_successful_sync_at: successTime,
        scrape_status: effectsPending ? 'PARTIAL_SUCCESS' : 'SUCCESS',
        last_error_code: effectsPending ? 'POST_INGEST_EFFECTS_PENDING' : null,
        consecutive_failures: 0,
        provider_reachable: true,
      })
      .eq('id', workItemId);
    if (error) throw error;
    return;
  }

  const timedOut = providerAttempts.some((a) => a.status === 'timeout');
  const fallback = timedOut ? 'PROVIDER_TIMEOUT' : (providerAttempts.length ? 'PROVIDER_ERROR' : 'NO_PROVIDER_RESPONSE');
  const code = classifyProviderError(fetchResult, fallback);
  console.warn(`[sync-by-work-item] SEAL_UNANSWERED work_item=${workItemId} code=${code}`);
  await supabase
    .from('work_items')
    .update({
      last_checked_at: nowIso,
      scrape_status: 'FAILED',
      last_error_code: code,
      last_error_at: nowIso,
      provider_reachable: false,
    })
    .eq('id', workItemId);
}



function jsonResponse(data: object, status: number = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function errorResponse(code: string, message: string, status: number = 400, traceId?: string): Response {
  return jsonResponse({
    ok: false,
    code,
    message,
    trace_id: traceId,
    timestamp: new Date().toISOString(),
  }, status);
}

function isValidTutelaCode(code: string): boolean {
  return /^T\d{6,10}$/i.test(code);
}

function isValidRadicado(radicado: string): boolean {
  const normalized = normalizeRadicado(radicado);
  return normalized.length === 23;
}

/**
 * Normalize radicado input:
 * - Trims whitespace
 * - If starts with 'T' (tutela code), keeps the 'T' prefix and removes spaces
 * - Otherwise removes all non-digits (spaces, hyphens, etc.)
 * This is used for all external API calls while preserving original in DB.
 */
function normalizeRadicado(radicado: string): string {
  if (!radicado) return '';
  const trimmed = radicado.trim();
  
  // Tutela codes start with T followed by digits (e.g., T1234567)
  if (/^[Tt]\d/.test(trimmed)) {
    // Keep the T prefix, remove spaces but keep the structure
    return trimmed.toUpperCase().replace(/\s+/g, '');
  }
  
  // Standard radicado: remove all non-digits
  return trimmed.replace(/\D/g, '');
}

/**
 * Generate fingerprint for deduplication
 *
 * STABLE NATURAL KEY (2026-07 hardening after external parity case #2):
 * The fingerprint now depends ONLY on drift-STABLE inputs:
 *   workItemId | act_date | normalized(description) | instancia
 *
 * Historical inputs that DRIFTED between snapshots and produced duplicate
 * rows (e.g. "Reparto y Radicación - Cuad.:1" ingested twice with different
 * hashes) are intentionally excluded from the identity key:
 *   - `indice`               → upstream renumbers indices between snapshots
 *   - `fechaRegistro`        → sometimes populated, sometimes NULL
 *   - `anotacion`            → text drifts as clerks edit
 *   - `source`               → same actuación can arrive from multiple providers
 *
 * The excluded fields still live on the row (source[], anotacion, …) but are
 * NOT part of the identity — they are merged into the existing row on a
 * collision (see upsert_work_item_act_with_provenance).
 */
function generateFingerprint(
  workItemId: string,
  date: string,
  text: string,
  _indice?: string,
  _source?: string,
  _crossProviderDedup = false,
  _fechaRegistro?: string,
  _anotacion?: string,
  _instancia?: string,
  partyHint?: string | null,
  recursoConsecutivo?: string | null,
): string {
  // Delegate to source-agnostic canonical fingerprint so all write paths
  // (edge functions + shared adapters) produce identical hashes. Includes
  // party discriminator when the title suffix or raw_data hint carries one.
  return canonicalActFingerprint({
    work_item_id: workItemId,
    act_date: date || null,
    actuacion: text,
    party_hint: partyHint ?? null,
    recurso_consecutivo: recursoConsecutivo ?? null,
  });
}

function parseColombianDate(dateStr: string | undefined | null): string | null {
  if (!dateStr) return null;
  
  // If already ISO format, return as-is
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    return dateStr.slice(0, 10);
  }
  
  // Remove time portion if present (e.g., "07/06/2025 6:06:44" -> "07/06/2025")
  // Also handles "09/06/2025" without time
  const dateOnly = dateStr.split(' ')[0];
  
  const patterns = [
    /^(\d{2})\/(\d{2})\/(\d{4})$/,  // DD/MM/YYYY (Colombian format)
    /^(\d{2})-(\d{2})-(\d{4})$/,    // DD-MM-YYYY
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, // D/M/YYYY or DD/M/YYYY
  ];

  for (const pattern of patterns) {
    const match = dateOnly.match(pattern);
    if (match) {
      const day = match[1].padStart(2, '0');
      const month = match[2].padStart(2, '0');
      return `${match[3]}-${month}-${day}`; // YYYY-MM-DD
    }
  }
  
  return null;
}

// ═══════════════════════════════════════════
// THIN WRAPPERS: Shared Adapter → Local FetchResult
// These replace ~1100 lines of inline fetch functions.
// All HTTP calls, parsing, normalization, polling, and scraping logic
// now live in _shared/providerAdapters/*.ts
// ═══════════════════════════════════════════

/**
 * Convert shared ProviderAdapterResult → local FetchResult for orchestration pipeline.
 * This is a thin bridge preserving the existing post-processing contract.
 */
function sharedResultToFetchResult(result: ProviderAdapterResult): FetchResult {
  const bridged = toOrchestratorResult(result);
  return {
    ok: bridged.ok,
    actuaciones: bridged.actuaciones.map(act => ({ ...act })),
    expedienteUrl: bridged.expedienteUrl,
    caseMetadata: bridged.caseMetadata as FetchResult['caseMetadata'],
    sujetos: bridged.sujetos,
    error: bridged.error,
    provider: bridged.provider,
    isEmpty: bridged.isEmpty,
    latencyMs: bridged.latencyMs,
    httpStatus: bridged.httpStatus,
    sourceObservedAt: bridged.sourceObservedAt,
    sourceReadComplete: bridged.sourceReadComplete,
    scrapingInitiated: bridged.scrapingInitiated,
    scrapingJobId: bridged.scrapingJobId,
    scrapingPollUrl: bridged.scrapingPollUrl,
    scrapingMessage: result.status === 'SCRAPING_INITIATED'
      ? `Scraping job ${result.scrapingJobId} initiated. Retry in 30-60 seconds.`
      : undefined,
  };
}

async function fetchFromCpnu(
  radicado: string,
  forceRefresh?: boolean,
  freshnessContext?: { dbMaxActDate?: string | null; historicalRecordCount?: number },
  allowBuscar?: boolean,
  enabled = false,
): Promise<FetchResult> {
  if (!enabled) return { ok: false, actuaciones: [], provider: 'cpnu', error: 'SOURCE_DISABLED' };
  const result = await sharedFetchFromCpnu({
    radicado,
    mode: 'monitoring',
    includeParties: true,
    forceRefresh,
    allowBuscar,
    dbMaxActDate: freshnessContext?.dbMaxActDate,
    historicalRecordCount: freshnessContext?.historicalRecordCount,
  });
  // Log CPNU ingestion metadata for observability
  if (result.cpnuIngestionMeta) {
    console.log(
      `[cpnu.ingestion_meta] source_mode=${result.cpnuIngestionMeta.source_mode}`,
      `snapshot_max=${result.cpnuIngestionMeta.snapshot_max_act_date}`,
      `stale_reason=${result.cpnuIngestionMeta.stale_reason}`,
      `force_refresh=${result.cpnuIngestionMeta.force_refresh}`,
      `buscar_deferred=${result.cpnuIngestionMeta.buscar_deferred ?? false}`,
    );
  }
  const fetchResult = sharedResultToFetchResult(result);
  // Attach cpnuIngestionMeta to FetchResult for caller to inspect
  (fetchResult as any)._cpnuIngestionMeta = result.cpnuIngestionMeta;
  return fetchResult;
}

/** Stamp CPNU buscar metadata from any FetchResult onto the SyncResult */
function stampCpnuBuscarMeta(syncResult: SyncResult, fetchResult: FetchResult | null): void {
  if (!fetchResult) return;
  const meta = (fetchResult as any)?._cpnuIngestionMeta;
  if (!meta) return;
  if (meta.source_mode === 'BUSCAR') syncResult.cpnu_buscar_used = true;
  if (meta.buscar_deferred) syncResult.cpnu_buscar_deferred = true;
}

async function fetchFromSamai(radicado: string, enabled = false): Promise<FetchResult> {
  if (!enabled) return { ok: false, actuaciones: [], provider: 'samai', error: 'SOURCE_DISABLED' };
  const result = await sharedFetchFromSamai({
    radicado,
    mode: 'monitoring',
    includeParties: true,
  });
  return sharedResultToFetchResult(result);
}

/**
 * Extract tutela_code (T-XXXXXXX) from CPNU/SAMAI actuaciones text
 * Sometimes CPNU mentions "Expediente T-1234567" in actuación annotations
 */
function extractTutelaCodeFromActuaciones(actuaciones: ActuacionRaw[]): string | null {
  for (const act of actuaciones) {
    const text = `${act.actuacion || ''} ${act.anotacion || ''}`;
    const match = text.match(/\b(T-?\d{4,10})\b/i);
    if (match) return match[1].toUpperCase().replace(/^T(\d)/, 'T$1');
    const suMatch = text.match(/\b(SU-\d{3,4}\/\d{4})\b/i);
    if (suMatch) return suMatch[1].toUpperCase();
  }
  return null;
}

// ============= PUBLICACIONES =============
// NOTE: Publicaciones sync is now handled by a separate edge function:
// sync-publicaciones-by-work-item
// This function (sync-by-work-item) focuses only on actuaciones from CPNU/SAMAI.

// ============= ORCHESTRATOR EXECUTION PATH =============
// When USE_ORCHESTRATOR_SYNC=true, this function handles provider sequencing
// via the shared orchestrator. Returns the aggregated FetchResult(s) for
// post-processing by the existing pipeline.

interface OrchestratorExecResult {
  /** Primary FetchResult for ingestion pipeline (or null if all failed) */
  fetchResult: FetchResult | null;
  /** All FetchResults from FANOUT (for TUTELA multi-source merge) */
  allFetchResults: FetchResult[];
  /** All provider labels that returned data */
  allSources: string[];
  /** Provider attempts for the response */
  providerAttempts: ProviderAttempt[];
  /** Provider order reason string */
  providerOrderReason: string;
  /** Warnings accumulated */
  warnings: string[];
  /** Whether scraping was initiated */
  scrapingInitiated: boolean;
  scrapingResult: FetchResult | null;
  /** Orchestrator sync run ID (for external_sync_runs) */
  syncRunId: string | null;
  /** Overall orchestrator status */
  orchestratorStatus: string;
}

async function executeViaOrchestrator(
  workItem: WorkItem,
  supabase: any,
  traceId: string,
  isScheduled: boolean,
  releaseGate?: { force_empty_provider?: string; force_empty_once?: boolean },
  force_refresh?: boolean,
  allow_buscar?: boolean,
  callerTrace?: Record<string, unknown>,
  enabledProviders = new Set<string>(),
): Promise<OrchestratorExecResult> {

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // Fetch freshness context for CPNU snapshot staleness detection
  const dbMaxActDate = await getDbMaxActDate(supabase, workItem.id);
  const historicalRecordCount = await getHistoricalRecordCount(supabase, workItem.id);
  const freshnessContext = { dbMaxActDate, historicalRecordCount };

  // Build provider fetch registry using existing inline functions as adapters
  const normalizedRadicado = workItem.radicado ? normalizeRadicado(workItem.radicado) : "";
  const hasTutelaCode = workItem.tutela_code && isValidTutelaCode(workItem.tutela_code);

  const registry = createFetchRegistry([
    {
      key: "CPNU",
      fetchFn: createLegacyAdapter(
        (radicado: string) => fetchFromCpnu(radicado, force_refresh, freshnessContext, allow_buscar, enabledProviders.has('cpnu')),
      ),
    },
    {
      key: "SAMAI",
      fetchFn: createLegacyAdapter(
        (radicado: string) => fetchFromSamai(radicado, enabledProviders.has('samai')),
      ),
    },
    // Note: PUBLICACIONES is handled by sync-publicaciones-by-work-item
    // SAMAI_ESTADOS is an EXTERNAL provider handled by the external enrichment section
  ]);

  const ctx: SyncRunContext = {
    workItemId: workItem.id,
    organizationId: workItem.organization_id,
    workflowType: workItem.workflow_type,
    radicado: normalizedRadicado || workItem.tutela_code || "",
    invokedBy: isScheduled ? "CRON" : "MANUAL",
    triggerSource: "sync-by-work-item",
    callerTrace: { trace_id: traceId, ...(callerTrace ?? {}) },
  };


  console.log(`[sync-by-work-item] ORCHESTRATOR: Executing via orchestrateSync() for ${workItem.workflow_type}`);

  const orchResult = await orchestrateSync(
    ctx,
    registry,
    supabase,
    supabaseUrl,
    `Bearer ${supabaseServiceKey}`,
    {
      skipEstados: true, // Estados handled by sync-publicaciones-by-work-item
      enabledProviders,
      timeoutMs: 30_000,
      releaseGate: releaseGate ? {
        forceEmptyProvider: releaseGate.force_empty_provider,
        forceEmptyOnce: releaseGate.force_empty_once,
      } : undefined,
    },
  );

  console.log(`[sync-by-work-item] ORCHESTRATOR: status=${orchResult.status}, attempts=${orchResult.providerAttempts.length}, acts_raw=${orchResult.totalInsertedActs}`);

  // Extract legacy FetchResults from orchestrator attempts
  const allFetchResults: FetchResult[] = [];
  const allSources: string[] = [];
  const providerAttempts: ProviderAttempt[] = [];
  const warnings: string[] = [];
  let scrapingInitiated = false;
  let scrapingResult: FetchResult | null = null;
  let answeredAbsence = false;
  let answeredAbsenceProvider: string | null = null;
  let emptyFetchResult: FetchResult | null = null;
  let failedFetchResult: FetchResult | null = null;

  for (const attempt of orchResult.providerAttempts) {
    const legacyResult = extractLegacyResult(attempt.metadata as Record<string, unknown>);

    providerAttempts.push({
      provider: attempt.provider.toLowerCase(),
      status: attempt.status === "success" ? "success"
        : attempt.status === "empty" ? "empty"
        : attempt.status === "not_found" ? "not_found"
        : attempt.status === "timeout" ? "timeout"
        : attempt.status === "skipped" ? "skipped"
        // AUD3 — PROCESO_PRIVADO is an answered read, not a failure. Collapsing
        // it to "error" here is what froze last_successful_sync_at.
        : attempt.status === "restricted" ? "restricted"
        : "error",
      latencyMs: attempt.latency_ms,
      message: attempt.error_message || undefined,
      actuacionesCount: legacyResult?.actuaciones?.length || 0,
    });

    // RR1 — an answered absence is a COMPLETE read with no novedades.
    // The orchestrator already classifies it correctly; this extraction used to
    // drop it, leaving fetchResult null and reporting "All providers failed".
    if (attemptIsAnsweredAbsence(attempt.status, (attempt as { error_code?: string | null }).error_code) &&
        attempt.status === 'empty' && legacyResult?.httpStatus !== 404) {
      answeredAbsence = true;
      if (!answeredAbsenceProvider) answeredAbsenceProvider = attempt.provider.toLowerCase();
    }

    if (legacyResult) {
      if (!legacyResult.ok && !legacyResult.isEmpty && !failedFetchResult) {
        failedFetchResult = legacyResult as unknown as FetchResult;
      }
      if (legacyResult.ok && legacyResult.actuaciones.length === 0 && !emptyFetchResult) {
        emptyFetchResult = legacyResult as unknown as FetchResult;
      }
      if (legacyResult.ok && legacyResult.actuaciones.length > 0) {
        allFetchResults.push(legacyResult as unknown as FetchResult);
        allSources.push(legacyResult.provider);
      }

      if (legacyResult.scrapingInitiated && legacyResult.scrapingJobId) {
        scrapingInitiated = true;
        if (!scrapingResult) scrapingResult = legacyResult as unknown as FetchResult;
      }

      if (!legacyResult.ok && legacyResult.error) {
        warnings.push(`${legacyResult.provider}: ${legacyResult.error}`);
      }
    }
  }

  // Determine primary fetchResult for the ingestion pipeline
  let fetchResult: FetchResult | null = null;
  if (allFetchResults.length === 1) {
    fetchResult = allFetchResults[0];
  } else if (allFetchResults.length > 1) {
    // Multiple results (FANOUT) — pick the one with most actuaciones as primary
    // The full set is in allFetchResults for TUTELA multi-source merge
    fetchResult = allFetchResults.reduce((best, curr) =>
      curr.actuaciones.length > best.actuaciones.length ? curr : best
    );
  }

  // RR1 — no data, but a provider ANSWERED with nothing: synthesise a clean
  // empty read so the pipeline takes the "sin novedades" path instead of the
  // failure handler. Silence (error/timeout/scraping) never reaches here.
  if (!fetchResult && answeredAbsence && !scrapingInitiated) {
    fetchResult = emptyFetchResult || {
      ok: true,
      actuaciones: [],
      provider: answeredAbsenceProvider || "cpnu",
      isEmpty: true,
      latencyMs: 0,
      httpStatus: 200,
    } as FetchResult;
  }
  if (!fetchResult && !scrapingInitiated && !answeredAbsence) fetchResult = failedFetchResult;

  const providerOrderReason = orchResult.providerAttempts.length > 0
    ? `orchestrator_${orchResult.status.toLowerCase()}_${allSources.join("+") || "none"}`
    : "orchestrator_no_attempts";

  return {
    fetchResult,
    allFetchResults,
    allSources,
    providerAttempts,
    providerOrderReason,
    warnings,
    scrapingInitiated,
    scrapingResult,
    syncRunId: orchResult.syncRunId,
    orchestratorStatus: orchResult.status,
  };
}

// ============= MAIN HANDLER =============

Deno.serve(withSyncTimeline(async (req, afterUnion) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: { ...corsHeaders, 'X-Andromeda-Actuaciones-Version': '20261219-source-receipts-v2' } });
  }

  // Health check short-circuit
  try {
    const cloned = req.clone();
    const maybeBody = await cloned.json().catch(() => null);
    if (maybeBody?.health_check) {
    return new Response(JSON.stringify({ status: 'OK', function: 'sync-by-work-item', revision: '20261219-source-receipts-v2' }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
  } catch { /* not JSON, proceed normally */ }

  // Get trace ID from header or generate new one
  const traceId = req.headers.get('X-Trace-Id') || crypto.randomUUID();
  const syncStartTime = Date.now();
  let failureResult: SyncResult | undefined;
  let traceWorkItemId: string | undefined;
  let failureLedger: FailureLedger | undefined;
  let failureOrganizationId: string | null = null;
  let failurePhase = 'PRE_INGEST';
  let failureBucketWritten = false;
  let delivery: Delivery | undefined;

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    
    if (!supabaseUrl || !supabaseServiceKey) {
      return errorResponse('MISSING_ENV', 'Missing Supabase environment variables', 500, traceId);
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey, serverClientOptions);

    // Auth check — skip for scheduled/cron callers using service role
    const authHeader = req.headers.get('Authorization');
    
    // Parse request body first to check _scheduled flag
    let payload: SyncRequest;
    try {
      payload = await req.json();
    } catch {
      return errorResponse('INVALID_JSON', 'Could not parse request body', 400, traceId);
    }

    const { work_item_id, _scheduled, release_gate } = payload;
    let { force_refresh, allow_buscar } = payload;
    let storedActsRequested = payload._stored_acts_only === true;
    const batchRequested = Object.prototype.hasOwnProperty.call(payload, '_samai_stored_batch');
    let samaiBatch = parseSamaiBatchRequest(payload._samai_stored_batch);
    let implicitSamaiBatch=false;
    let initialSamaiAdmission:DailyAdmission|null=null;
    traceWorkItemId = work_item_id;
    
    if (!work_item_id) {
      return errorResponse('MISSING_WORK_ITEM_ID', 'work_item_id is required', 400, traceId);
    }
    if (storedActsRequested && _scheduled !== true) {
      return errorResponse('FORBIDDEN', 'La lectura almacenada requiere una llamada interna autorizada.', 403, traceId);
    }
    if (batchRequested && (!samaiBatch || !storedActsRequested || _scheduled !== true)) {
      return errorResponse('FORBIDDEN', 'La recuperación por lotes requiere una llamada interna de lectura almacenada.', 403, traceId);
    }

    let userId: string;

    if (_scheduled) {
      // Scheduled mode bypasses user membership only for an authenticated
      // system caller. A token merely differing from the public anon key is
      // not authentication. Preserve verified legacy service-role JWT callers.
      const callerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1] || '';
      let systemCaller = isCronCaller(req) || (!!callerToken && callerToken === supabaseServiceKey);
      if (!systemCaller && callerToken.split('.').length === 3) {
        try {
          const { data, error } = await supabase.auth.getClaims(callerToken);
          systemCaller = !error && data?.claims?.role === 'service_role';
        } catch { systemCaller = false; }
      }
      if (!systemCaller) {
        return errorResponse('UNAUTHORIZED', 'Scheduled mode requires verified service role or cron authentication', 401, traceId);
      }
      userId = 'system-scheduled';
      console.log(`[sync-by-work-item] Scheduled mode: skipping auth + membership check for work_item_id=${work_item_id}`);
    } else {
      // Interactive callers: full auth + membership check
      if (!authHeader) {
        await logTrace(supabase, {
          trace_id: traceId,
          step: 'AUTHZ_FAILED',
          success: false,
          error_code: 'UNAUTHORIZED',
          message: 'Missing Authorization header',
        });
        return errorResponse('UNAUTHORIZED', 'Missing Authorization header', 401, traceId);
      }

      // ITERACIÓN 6 (Parte E) — se validaba con un cliente ANON construido con
      // `SUPABASE_ANON_KEY`, ausente en el runtime actual: la apiKey vacía hacía
      // fallar toda validación (176 UNAUTHORIZED en 4 días). El cliente de
      // service-role valida el JWT sin depender de esa variable.
      const token = authHeader.replace('Bearer ', '');
      const { data: { user: authUser }, error: authError } = await supabase.auth.getUser(token);

      if (authError || !authUser?.id) {
        await logTrace(supabase, {
          trace_id: traceId,
          step: 'AUTHZ_FAILED',
          success: false,
          error_code: 'UNAUTHORIZED',
          message: 'Invalid or expired token',
        });
        return errorResponse('UNAUTHORIZED', 'Invalid or expired token', 401, traceId);
      }

      userId = authUser.id;
    }

    // ── Guardrail: release_gate is platform-admin-only ──
    // Reject release_gate payload from non-platform-admins to prevent
    // test hooks from being used by unauthorized callers.
    let sanitizedReleaseGate = release_gate;
    if (release_gate && Object.keys(release_gate).length > 0) {
      if (_scheduled) {
        // Scheduled/service-role callers: allow (they're system-level)
        console.log(`[sync-by-work-item] release_gate accepted for scheduled caller`);
      } else {
        // Interactive callers: must be platform admin
        const { data: paCheck } = await supabase
          .from("platform_admins")
          .select("user_id")
          .eq("user_id", userId)
          .maybeSingle();
        if (!paCheck) {
          console.warn(`[sync-by-work-item] release_gate REJECTED: user ${userId.slice(0, 8)}… is not platform admin`);
          return errorResponse(
            'FORBIDDEN',
            'release_gate is restricted to platform administrators',
            403,
            traceId,
          );
        }
        console.log(`[sync-by-work-item] release_gate accepted for platform admin ${userId.slice(0, 8)}…`);
      }
    } else {
      sanitizedReleaseGate = undefined;
    }

    console.log(`[sync-by-work-item] Starting sync for work_item_id=${work_item_id}, user=${userId}, trace_id=${traceId}`);

    // ============= P0-B.3 — HARD GUARD AT THE SYNC BOUNDARY =============
    // FIRST work_item read: happens before any provider call and before any
    // telemetry write (no logTrace, no external_sync_runs, no sync_traces).
    //   Rule A  deleted_at IS NOT NULL            -> 409 WORK_ITEM_DELETED (always)
    //   Rule B  monitoring_enabled = false        -> 409 MONITORING_DISABLED for CRON,
    //                                                allowed for MANUAL callers.
    const invokedByBoundary: 'CRON' | 'MANUAL' = _scheduled ? 'CRON' : 'MANUAL';
    const { data: precondition } = await supabase
      .from('work_items')
      .select('id, deleted_at, monitoring_enabled')
      .eq('id', work_item_id)
      .maybeSingle();

    if (precondition?.deleted_at) {
      refusalCounters.WORK_ITEM_DELETED++;
      console.log(
        `[sync-by-work-item] REFUSED WORK_ITEM_DELETED wi=${work_item_id} invoked_by=${invokedByBoundary} count=${refusalCounters.WORK_ITEM_DELETED}`,
      );
      return errorResponse('WORK_ITEM_DELETED', 'Work item is soft-deleted; sync refused.', 409, traceId);
    }

    if (precondition && precondition.monitoring_enabled === false && invokedByBoundary === 'CRON') {
      refusalCounters.MONITORING_DISABLED++;
      console.log(
        `[sync-by-work-item] REFUSED MONITORING_DISABLED wi=${work_item_id} invoked_by=CRON count=${refusalCounters.MONITORING_DISABLED}`,
      );
      return errorResponse('MONITORING_DISABLED', 'Monitoring is disabled for this work item; scheduled sync refused.', 409, traceId);
    }

    // Log sync start
    await logTrace(supabase, {
      trace_id: traceId,
      work_item_id,
      step: 'SYNC_START',
      success: true,
      message: `Starting sync for work_item_id=${work_item_id}`,
      meta: { user_id: userId.slice(0, 8) + '...', scheduled: !!_scheduled },
    });

    // Fetch work item
    const { data: workItem, error: workItemError } = await supabase
      .from('work_items')
      .select('id, owner_id, organization_id, workflow_type, radicado, tutela_code, scrape_status, last_crawled_at, expediente_url, stage_inference_enabled, last_inference_date, authority_name, authority_city, authority_department, monitoring_enabled, scraping_enabled, lifecycle_state, deleted_at')
      .eq('id', work_item_id)
      .maybeSingle();

    if (!workItemError && workItem) failureOrganizationId = workItem.organization_id;
    if (workItemError || !workItem) {
      console.log(`[sync-by-work-item] Work item not found: ${work_item_id}`);
      await logTrace(supabase, {
        trace_id: traceId,
        work_item_id,
        step: 'WORK_ITEM_NOT_FOUND',
        success: false,
        error_code: 'WORK_ITEM_NOT_FOUND',
        message: 'Work item not found or access denied',
      });
      return errorResponse('WORK_ITEM_NOT_FOUND', 'Work item not found or access denied', 404, traceId);
    }

    // ============= BUG 2 fix — PAUSE GATE (monitoring_enabled) =============
    // A paused work item MUST NOT be synchronized by any write path. This
    // includes acts (this function) AND publications (sync-publicaciones-by-work-item
    // enforces the same gate). LOOKUP/search paths remain allowed because they
    // are read-only previews and never persist. Enforcement here means the
    // canonical write path cannot silently mutate a paused item — no
    // external_sync_runs row is recorded either, so no false SUCCESS can
    // downstream trigger "novedad" artifacts.
    // P0-B.3: deleted items are already refused with 409 above. This gate now
    // only covers the CRON path for paused items; MANUAL callers may sync an
    // INACTIVE case on demand.
    if ((workItem as any).deleted_at || ((workItem as any).monitoring_enabled === false && invokedByBoundary === 'CRON')) {
      const reason = (workItem as any).deleted_at ? 'WORK_ITEM_DELETED' : 'MONITORING_PAUSED';
      console.log(`[sync-by-work-item] SKIP paused/deleted wi=${work_item_id} reason=${reason}`);
      await logTrace(supabase, {
        trace_id: traceId,
        work_item_id,
        organization_id: workItem.organization_id,
        workflow_type: workItem.workflow_type,
        step: 'SYNC_SKIPPED_PAUSED',
        success: true,
        error_code: reason,
        message: 'Work item is paused (monitoring_enabled=false) or deleted — sync skipped by design.',
      });
      return jsonResponse({
        ok: true,
        status: 'skipped_paused',
        reason,
        work_item_id,
        inserted_count: 0,
        skipped_count: 0,
        provider_attempts: [],
        warnings: ['Monitoring is paused for this work item; no sync performed.'],
        errors: [],
        trace_id: traceId,
      });
    }

    // Log work item loaded

    await logTrace(supabase, {
      trace_id: traceId,
      work_item_id,
      organization_id: workItem.organization_id,
      workflow_type: workItem.workflow_type,
      step: 'WORK_ITEM_LOADED',
      success: true,
      message: `Loaded work item: ${workItem.workflow_type}`,
      meta: {
        has_radicado: !!workItem.radicado,
        has_tutela_code: !!workItem.tutela_code,
        radicado_preview: workItem.radicado ? workItem.radicado.slice(0, 10) + '...' : null,
      },
    });

    // ============= MULTI-TENANT SECURITY: Verify user is member of org =============
    // FIX 6.3: Skip for scheduled callers (already verified by cron infrastructure)
    if (!_scheduled) {
      const { data: membership, error: membershipError } = await supabase
        .from('organization_memberships')
        .select('id, role')
        .eq('organization_id', workItem.organization_id)
        .eq('user_id', userId)
        .maybeSingle();

      if (membershipError || !membership) {
        console.log(`[sync-by-work-item] ACCESS DENIED: User ${userId} is not member of org ${workItem.organization_id}`);
        return errorResponse(
          'ACCESS_DENIED', 
          'You do not have permission to sync this work item. You must be a member of the organization.', 
          403
        );
      }

      console.log(`[sync-by-work-item] Access verified: user ${userId} has role ${membership.role} in org ${workItem.organization_id}`);
    }

    // ============= DAILY UPDATE ADMISSION (one per owner+matter per Bogotá day) =============
    // Shared durable barrier for every caller (cron, supervisor, watchdog,
    // retries, sweep/e2e, manual and force). Only a system continuation of an
    // already admitted CPNU job may proceed without opening a new update.
    const isContinuation = !!_scheduled && (payload as any)?._continuation === 'cpnu_job';
    if (storedActsRequested && (isContinuation || release_gate || force_refresh === true || allow_buscar !== false)) {
      return errorResponse('CONTINUATION_EXTRACTION_FORBIDDEN', 'La lectura almacenada requiere allow_buscar=false y carece de modos de extracción.', 400, traceId);
    }
    if (isContinuation && (force_refresh === true || allow_buscar !== false)) {
      return jsonResponse(dailyDuplicateBody(work_item_id, traceId, { admitted: false, reason: 'CONTINUATION_EXTRACTION_FORBIDDEN' }), 200);
    }
    // A scheduled retry must not fall back to a full provider read when
    // loadDelta declines a work item with scraping disabled. Only explicit
    // stored delivery or an already-admitted job may use their existing gates.
    if (refuseScheduledScrape(_scheduled,workItem.scraping_enabled,storedActsRequested,isContinuation)) {
      return jsonResponse({ok:false, status:'SKIPPED', code:SCRAPING_SKIP,
        result_code:SCRAPING_SKIP, source_query_attempted:false,
        source_complete:false, work_item_id, trace_id:traceId, provider_attempts:[],
        inserted_count:0, skipped_count:0, errors:[]});
    }
    let delta:ActChanges|null=null;
    let unionConfirmed=false;
    let unionObserved:string|undefined;
    const deltaDay=new Date(Date.now()-18000000).toISOString().slice(0,10);
    const strictDelta=payload._stored_delta_only;
    // A stored continuation may recheck an unchanged CPNU cursor in a tutela.
    // It cannot advance a cursor or complete the joint CPNU/SAMAI gate.
    const tutelaProbe=workItem.workflow_type==='TUTELA' && !!strictDelta &&
      validRetry(strictDelta,deltaDay,workItem.workflow_type,true);
    if (Object.hasOwn(payload,'_stored_delta_only') &&
      (!strictDelta || !storedActsRequested || batchRequested ||
       (!tutelaProbe && !validRetry(strictDelta,deltaDay,workItem.workflow_type)))) {
      return errorResponse('DELTA_RETRY_CONTEXT','La recuperación incremental no corresponde al ciclo activo.',409,traceId);
    }
    const loadDelta=async (source:'cpnu'|'samai')=>{
      if (!workItem.scraping_enabled || !workItem.monitoring_enabled || workItem.lifecycle_state!=='ACTIVE' ||
        workItem.deleted_at || !workItem.radicado || !/^[0-9]{23}$/.test(workItem.radicado))return null;
      const {data:entry,error}=await supabase.from('work_item_provider_enrollment').select('enabled')
        .eq('work_item_id',work_item_id).eq('organization_id',workItem.organization_id)
        .eq('provider_key',source).eq('scope','ACTS').maybeSingle();
      if(error||!entry?.enabled)return null;
      const feed=await actChanges(supabase,{...workItem,radicado:workItem.radicado},source,deltaDay,
        source==='samai' && workItem.workflow_type==='CPACA' && !strictDelta && initialSamaiAdmission?.admitted===true);
      if (strictDelta&&!retryMatches(strictDelta,feed)) throw Error('DELTA_RETRY_CURSOR_MOVED');
      return feed;
    };
    const deltaFailure=(source:string,e:unknown,diagnostic:unknown=e)=>jsonResponse({ok:false,partial:true,work_item_id,
      provider_cause:sourceFailure(source,diagnostic),
      trace_id:traceId,source_complete:false,provider_used:source,source_query_attempted:false,
      code:e instanceof Error&&/^DELTA_[A-Z0-9_]+$/.test(e.message)?e.message:'DELTA_UNAVAILABLE',
      inserted_count:0,skipped_count:0},200);
    // Ordinary scheduled CPACA ingestion consumes one stored, versioned page
    // per invocation. The existing ACT retry queue owns continuation; there is
    // no detached worker, new queue, portal request or fresh extraction here.
    if (!samaiBatch && _scheduled && workItem.workflow_type==='CPACA' && !isContinuation) {
      const day=new Date(Date.now()-5*3600_000).toISOString().slice(0,10);
      const {data:active,error:activeError}=await supabase.from('cron_state').select('value')
        .eq('key',`samai_replay_active:${work_item_id}:${day}`).maybeSingle();
      if (activeError) return errorResponse('SAMAI_RECOVERY_STATE_UNAVAILABLE','No se pudo verificar la recuperación durable.',503,traceId);
      if (active?.value) {
        if (strictDelta) return deltaFailure('samai',new Error('DELTA_REPLAY_ACTIVE'));
        const run=String(active.value.run);
        if(active.value.finalization?.result) {
          // Replay still passes enrollment/eligibility and SQL identity guards.
          samaiBatch={run,mode:'finalize',observed_day:day};
        } else {
        const {data:parts,error:partsError}=await supabase.from('cron_state').select('key,state:value->>state')
          .like('key',samaiBatchPrefix(work_item_id,run)+'%');
        if (partsError || !Array.isArray(parts) || parts.length!==Number(active.value.pages)) {
          return errorResponse('SAMAI_RECOVERY_PAGE_SET_MISMATCH','La recuperación conserva páginas pendientes de verificar.',409,traceId);
        }
        const next=parts.filter(part=>part.state!=='done').map(part=>Number(part.key.split(':').at(-1)))
          .sort((a,b)=>a-b)[0];
        samaiBatch=Number.isInteger(next)?{run,mode:'apply',page:next}:{run,mode:'finalize',observed_day:day};
        }
      } else {
        const admission=await admitDailyUpdate(supabase,work_item_id,'acts',req,traceId);
        if (!admission.admitted && !mayConsumeStoredSamai(admission,workItem.workflow_type)) {
          return jsonResponse(dailyDuplicateBody(work_item_id,traceId,admission),200);
        }
        if(admission.admitted){initialSamaiAdmission=admission;rememberAdmission(req,admission);}
        try{
          delta=await loadDelta('samai');
          if(delta)initialSamaiAdmission=admission;
        }catch(e){return deltaFailure('samai',e);}
        // Zero is an internal discovery sentinel: the producer's certified
        // inventory supplies the total, never an old audit's row count.
        if(!delta&&strictDelta)return deltaFailure('samai',new Error('DELTA_RETRY_CURSOR_UNAVAILABLE'));
        if(!delta)samaiBatch={run:admission.token??crypto.randomUUID(),mode:'prepare',expected:0};
      }
      storedActsRequested=true;force_refresh=false;allow_buscar=false;implicitSamaiBatch=true;
    }
    let batchFeed: FetchResult | null = null;
    let batchClaim: { key: string; lease: string; value: Record<string, unknown> } | null = null;
    const batchRows: Array<{ id: string; fingerprint: string }> = [];
    if (samaiBatch) {
      const day = samaiBatch.mode === 'finalize' || samaiBatch.mode === 'recover' ? samaiBatch.observed_day
        : new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10);
      const { data: cycle, error: cycleError } = await supabase.from('daily_update_cycles')
        .select('channels,organization_id,owner_id').eq('work_item_id', work_item_id).eq('run_date', day).maybeSingle();
      const gate = (cycle?.channels as Record<string, { status?: string; token?: string }> | null)?.acts;
      const actsGate = gate?.status;
      const { data: enrollment, error: enrollmentError } = await supabase.from('work_item_provider_enrollment')
        .select('enabled').eq('work_item_id', work_item_id).eq('provider_key', 'samai').eq('scope', 'ACTS').maybeSingle();
      if (cycleError || enrollmentError || enrollment?.enabled !== true || workItem.workflow_type !== 'CPACA' ||
          (!['DONE', 'FAILED', 'PARTIAL', 'PENDING_UPSTREAM'].includes(actsGate ?? '') &&
            !(initialSamaiAdmission?.admitted && initialSamaiAdmission.token===gate?.token && actsGate==='STARTED')) ||
          !workItem.monitoring_enabled || !workItem.scraping_enabled || workItem.lifecycle_state !== 'ACTIVE' ||
          workItem.deleted_at || !workItem.radicado || !isValidRadicado(workItem.radicado)) {
        return errorResponse('DAILY_ADMISSION_UNAVAILABLE', 'La recuperación requiere una admisión terminal y SAMAI habilitado.', 409, traceId);
      }
      const prefix = samaiBatchPrefix(work_item_id, samaiBatch.run);
      if (samaiBatch.mode === 'recover') {
        // Only explicit, authenticated stored-only requests may enter this
        // path. Never bind the delivery to today's admission or its queue.
        if (!cycle || !req.headers.get('content-type')?.includes('json')) {
          return errorResponse('SAMAI_STORED_DELIVERY_NOT_AUTHORIZED','Se requiere la admisión original.',409,traceId);
        }
        const start=await beginDelivery(supabase,workItem,samaiBatch,cycle);
        if (start.cached) return jsonResponse({ok:true,cached:true,delivery_only:true,source_complete:false,
          source_query_attempted:false,code:start.code,inserted_count:0,verified_count:start.matched});
        delivery=start.delivery;
        const rows=normalizeSamaiActuaciones(delivery.rows).map(act=>compactSamaiBatchAct({
          ...act,fecha:act.fecha_actuacion,anexos:act.anexos_count,anotacion:act.anotacion??undefined,
          documentos_observados_en:start.delivery.observed,
        }));
        if (!rows.length) return jsonResponse(await finishDelivery(supabase,work_item_id,delivery,0,traceId,[],[]),409);
        batchClaim=delivery;
        batchFeed={ok:true,actuaciones:rows,provider:'samai',sourceObservedAt:delivery.observed,sourceReadComplete:false};
      } else {
      // Repair a previously prepared inventory with no executor, and stop an
      // expired implicit continuation before any page read or ingestion.
      // Explicit historical finalization remains available through its own
      // receipt/fencing contract; a committed finalization is replayable.
      if (implicitSamaiBatch && samaiBatch.mode !== 'prepare') {
        const handoff = await ensureSamaiStoredContinuation(supabase, work_item_id, samaiBatch.run);
        const stopped = samaiContinuationStop(handoff);
        if (stopped) return jsonResponse(stopped);
      }
      if (samaiBatch.mode === 'finalize') {
        const { data: finalized, error: finalError } = await supabase.rpc('finalize_samai_stored_recovery', {
          _work_item_id: work_item_id, _run: samaiBatch.run, _cycle_token: gate?.token??null,
        });
        if (finalError || !finalized) return errorResponse('SAMAI_RECOVERY_NOT_FINALIZED',
          'La recuperación no pudo acreditar todos los recibos y referencias.', 409, traceId);
        return jsonResponse(finalized);
      }
      if (samaiBatch.mode === 'prepare') {
        const lockKey = `samai_replay_active:${work_item_id}:${day}`;
        const { data: existing, error } = await supabase.from('cron_state').select('value').eq('key', lockKey).maybeSingle();
        if (error) return errorResponse('DAILY_ADMISSION_UNAVAILABLE','No se pudo verificar la corrida existente.',409,traceId);
        if(existing?.value?.run===samaiBatch.run) {
          if(existing.value.organization!==workItem.organization_id || existing.value.radicado!==normalizeRadicado(workItem.radicado)) {
            return errorResponse('SAMAI_RECOVERY_IDENTITY_MISMATCH','La corrida existente no acredita esta identidad.',409,traceId);
          }
          if(existing.value.finalization?.result)return jsonResponse({...existing.value.finalization.result,cached:true});
          if (implicitSamaiBatch) {
            const handoff = await ensureSamaiStoredContinuation(supabase, work_item_id, samaiBatch.run);
            const stopped = samaiContinuationStop(handoff);
            if (stopped) return jsonResponse(stopped);
            return jsonResponse({ok:false,cached:true,pending_upstream:true,code:'SAMAI_STORED_BATCH_PENDING',
              provider_used:'samai',source_query_attempted:false,samai_batch_recovery:{run:samaiBatch.run,
                prepared_at:handoff.prepared_at,verified_pages:handoff.verified_pages,expected_pages:handoff.expected_pages}});
          }
          return jsonResponse({ok:true,cached:true,run:samaiBatch.run,expected:existing.value.expected,pages:existing.value.pages,
            observed:existing.value.observed,snapshot_id:existing.value.snapshot_id,source_query_attempted:false});
        }
        if (existing) return errorResponse('DAILY_ADMISSION_UNAVAILABLE', 'Otra recuperación ya está admitida para esta jornada.', 409, traceId);
        // Page before normalization. Never fetch the full expediente just to
        // split it after its inventories have exhausted the Edge runtime.
        const first = await fetchStoredSamaiPage({radicado:normalizeRadicado(workItem.radicado),page:0,
          count:samaiBatch.expected||undefined});
        if (!observedTodayInBogota(first.source_observed_at)) return errorResponse('SAMAI_SOURCE_OBSERVATION_STALE',
          'La observación almacenada no pertenece a esta jornada.', 409, traceId);
        const normalized = normalizeSamaiActuaciones(first.actuaciones).map(act => compactSamaiBatchAct({
          ...act, fecha:act.fecha_actuacion, anexos:act.anexos_count,anotacion:act.anotacion??undefined,
          documentos_observados_en:first.source_observed_at,
        }));
        if (normalized.length!==first.actuaciones.length) return errorResponse('SAMAI_STORED_PAGE_IDENTITY_OR_COMPLETENESS',
          'La página contiene registros ajenos al canal de actuaciones.',409,traceId);
        const attached = { run:samaiBatch.run,observed:first.source_observed_at,expected:first.total_found,
          pages:Math.ceil(first.total_found/SAMAI_BATCH_SIZE),radicado:normalizeRadicado(workItem.radicado),organization:workItem.organization_id,
          snapshot_id:first.snapshot_id,source_run_id:first.source_run_id,source_complete:true,cycle_token:gate?.token??null,
          prepared_at:new Date().toISOString() };
        await logTrace(supabase, { trace_id: traceId, work_item_id, step:'PROVIDER_RESPONSE_RECEIVED',
          provider:'samai', success:true, meta:{ actuaciones_count:first.total_found,source_observed_at:first.source_observed_at,
            stored_page:0,snapshot_id:first.snapshot_id,source_query_attempted:false } });
        const { error: saveError } = await supabase.from('cron_state').insert([
          {key:lockKey,value:{...attached,inventory:first.inventory,prepared_trace:traceId}},
          ...Array.from({length:attached.pages},(_,page)=>({key:prefix+page,value:{...attached,state:'ready',page,
            ...(page===0 ? {rows:normalized,next_cursor:first.next_cursor,source_page_sha256:first.page_sha256,
              native_refs:first.actuaciones.map(row=>row.source_act_id),inventory_refs:first.actuaciones.map(row=>({
                source_act_id:row.source_act_id,row_version:row.source_row_version,raw_inventory_ref:row.raw_inventory_ref}))} : {})}})),
        ]);
        if (saveError) throw saveError;
        // Preparation alone is not a continuation. Only acknowledge pending
        // work after the existing durable ACT queue owns this exact run.
        if (implicitSamaiBatch) {
          const handoff = await ensureSamaiStoredContinuation(supabase, work_item_id, samaiBatch.run);
          const stopped = samaiContinuationStop(handoff);
          if (stopped) return jsonResponse(stopped);
        }
        const {cycle_token:_internalToken,...publicAttached}=attached;
        return jsonResponse({ok:!implicitSamaiBatch,...publicAttached,source_query_attempted:false,
          ...(implicitSamaiBatch?{pending_upstream:true,code:'SAMAI_STORED_BATCH_PENDING',provider_used:'samai',
            samai_batch_recovery:{run:attached.run,prepared_at:attached.prepared_at,verified_pages:0,expected_pages:attached.pages}}:{})});
      }
      const key = prefix + samaiBatch.page;
      const { data: entry, error: lookupError } = await supabase.from('cron_state').select('value,updated_at').eq('key', key).maybeSingle();
      const value = entry?.value as Record<string, unknown> | undefined;
      if (lookupError || !entry || !value || value.organization !== workItem.organization_id ||
          value.radicado !== normalizeRadicado(workItem.radicado) || !observedTodayInBogota(value.observed)) {
        return errorResponse('DAILY_ADMISSION_UNAVAILABLE', 'Lote ausente, ajeno o fuera del día de observación.', 409, traceId);
      }
      if (value.state === 'done') return jsonResponse(implicitSamaiBatch ? {ok:false,pending_upstream:true,
        code:'SAMAI_STORED_BATCH_PENDING',provider_used:'samai',samai_batch_recovery:{run:samaiBatch.run,
          prepared_at:value.prepared_at,verified_pages:samaiBatch.page+1,expected_pages:value.pages}}
        : { ok: true, cached: true, receipt: value.receipt });
      let rows = value.rows as ActuacionRaw[] | undefined;
      if (!rows && value.snapshot_id && samaiBatch.page>0) {
        const {data:previous,error:previousError}=await supabase.from('cron_state').select('value')
          .eq('key',prefix+(samaiBatch.page-1)).maybeSingle();
        if (previousError || previous?.value?.state!=='done' || !previous.value.next_cursor) {
          return errorResponse('SAMAI_STORED_PREVIOUS_PAGE_PENDING','La página anterior no está confirmada.',409,traceId);
        }
        const page=await fetchStoredSamaiPage({radicado:String(value.radicado),page:samaiBatch.page,
          count:Number(value.expected),snapshot:String(value.snapshot_id),observed:String(value.observed),
          sourceRun:String(value.source_run_id)},previous.value.next_cursor);
        rows=normalizeSamaiActuaciones(page.actuaciones).map(act=>compactSamaiBatchAct({...act,fecha:act.fecha_actuacion,
          anexos:act.anexos_count,anotacion:act.anotacion??undefined,documentos_observados_en:page.source_observed_at}));
        if (rows.length!==page.actuaciones.length) return errorResponse('SAMAI_STORED_PAGE_IDENTITY_OR_COMPLETENESS',
          'La página contiene registros ajenos al canal de actuaciones.',409,traceId);
        value.rows=rows;value.next_cursor=page.next_cursor;value.source_page_sha256=page.page_sha256;
        value.native_refs=page.actuaciones.map(row=>row.source_act_id);
        value.inventory_refs=page.actuaciones.map(row=>({source_act_id:row.source_act_id,row_version:row.source_row_version,
          raw_inventory_ref:row.raw_inventory_ref}));
      }
      const expiredBatch = value.state==='running' && typeof entry?.updated_at==='string'
        && Date.parse(entry.updated_at)<Date.now()-3*60_000;
      if (!Array.isArray(rows) || !rows.length || rows.length > SAMAI_BATCH_SIZE ||
          (!['ready', 'failed'].includes(String(value.state)) && !expiredBatch)) {
        return errorResponse('DAILY_ADMISSION_UNAVAILABLE', 'Lote ocupado o inválido.', 409, traceId);
      }
      const lease = traceId;
      const { data: claimed, error: claimError } = await supabase.from('cron_state')
        .update({ value: { ...value, state: 'running', lease }, updated_at: new Date().toISOString() })
        .eq('key', key).eq('value->>state', String(value.state)).eq('updated_at',entry.updated_at).select('key').maybeSingle();
      if (claimError || !claimed) return errorResponse('DAILY_ADMISSION_UNAVAILABLE', 'Otro ejecutor tomó el lote.', 409, traceId);
      batchClaim = { key, lease, value };
      batchFeed = { ok: true, actuaciones: rows, provider: 'samai',
        sourceObservedAt: String(value.observed), sourceReadComplete: true };
      }
    }
    console.info('[sync.phase]', JSON.stringify({ phase: 'daily_admission_start', trace_id: traceId, work_item_id }));
    const dailyAdmission = delta && initialSamaiAdmission ? initialSamaiAdmission : batchClaim
      ? { admitted: false, reason: 'DAILY_UPDATE_ALREADY_STARTED', existing: { status: 'PARTIAL' } }
      : isContinuation
      ? await admitCpnuContinuation(supabase, work_item_id, (payload as any)?._cpnu_job_id, traceId)
      : await admitDailyUpdate(supabase, work_item_id, 'acts', req, traceId);
    console.info('[sync.phase]', JSON.stringify({ phase: 'daily_admission_finish', trace_id: traceId,
      work_item_id, admitted: dailyAdmission.admitted, reason: dailyAdmission.reason ?? null }));
    const admittedStoredRead = storedActsRequested && dailyAdmission.admitted;
    const isStoredSnapshotRead = !isContinuation && (admittedStoredRead
      ? workItem.workflow_type !== 'CPACA'
      : !dailyAdmission.admitted && mayConsumeStoredCpnu(dailyAdmission, workItem.workflow_type));
    const isStoredSamaiRead = !isContinuation && (admittedStoredRead
      ? workItem.workflow_type === 'CPACA'
      : !dailyAdmission.admitted && mayConsumeStoredSamai(dailyAdmission, workItem.workflow_type));
    if (!dailyAdmission.admitted && !isStoredSnapshotRead && !isStoredSamaiRead) {
      console.log(`[sync-by-work-item] DAILY_LIMIT wi=${work_item_id} reason=${dailyAdmission.reason}`);
      return jsonResponse(dailyDuplicateBody(work_item_id, traceId, dailyAdmission), 200);
    }
    if (isStoredSnapshotRead || isStoredSamaiRead) {
      // This continuation cannot start a source query, even for a manual
      // force request. It only ingests an already persisted snapshot/read.
      force_refresh = false;
      allow_buscar = false;
    }
    const isCpnuReadOnly = isContinuation || isStoredSnapshotRead;
    const isStoredReadOnly = isCpnuReadOnly || isStoredSamaiRead;
    rememberAdmission(req, dailyAdmission);

    // Record the attempt only after authorizing access to this matter.
    const { error: attemptStampError } = delivery ? {error:null} : await supabase.from('work_items')
      .update({ last_attempted_sync_at: new Date().toISOString() }).eq('id', work_item_id);
    console.info('[sync.phase]', JSON.stringify({ phase: 'attempt_stamp_finish', trace_id: traceId,
      work_item_id, persisted: !attemptStampError }));
    if (attemptStampError) return errorResponse('ATTEMPT_PERSIST_FAILED', 'No fue posible registrar el intento', 503, traceId);

    // A fallback is a real provider call and needs its own enabled enrollment.
    // Fail closed when the enrollment lookup itself is unavailable.
    const { data: enrollmentRows, error: enrollmentError } = await supabase
      .from('work_item_provider_enrollment').select('provider_key,enabled')
      .eq('work_item_id', work_item_id);
    if (enrollmentError) return errorResponse('ENROLLMENT_LOOKUP_FAILED', 'No fue posible comprobar las fuentes habilitadas', 503, traceId);
    const enrolledProviders = new Set<string>((enrollmentRows || [])
      .filter((row: any) => row.enabled === true)
      .map((row: any) => String(row.provider_key).toLowerCase()));
    const preserveTutelaSummary = isCpnuReadOnly && workItem.workflow_type === 'TUTELA' && enrolledProviders.has('samai');
    console.info('[sync.phase]', JSON.stringify({ phase: 'enrollment_finish', trace_id: traceId,
      work_item_id, enabled_sources: [...enrolledProviders] }));
    // A continuation only ingests the stored CPNU job result: every other
    // provider (SAMAI, external connectors, fallbacks) is disabled for it.
    const enabledProviders = isCpnuReadOnly ? continuationProviders(enrolledProviders)
      : isStoredSamaiRead ? samaiContinuationProviders(enrolledProviders)
      : enrolledProviders;

    if(!batchFeed && !isContinuation && !delta && (dailyAdmission.admitted || isStoredSnapshotRead) && _scheduled && enabledProviders.has('cpnu') &&
       ['CGP','LABORAL','EJECUTIVO','PENAL_906'].includes(workItem.workflow_type)){
      try{delta=await loadDelta('cpnu');}catch(e){return deltaFailure('cpnu',e);}
    }
    if(strictDelta&&!delta&&!tutelaProbe) return deltaFailure(strictDelta.source,new Error('DELTA_RETRY_CURSOR_UNAVAILABLE'));
    const recordTutelaSource=async (d:ActChanges,acknowledged:number)=>{
      if(workItem.workflow_type!=='TUTELA'||d.pending||d.prior.verified!==true||
        d.page.next!==d.page.head||d.actuaciones.length!==acknowledged||
        (!acknowledged&&(d.page.changes.length||d.page.after!==d.page.head)))return;
      const receipt: SyncTimelineEvent = {
        work_item_id,organization_id:workItem.organization_id,operation:'acts',provider:d.source,
        function_name:'sync-by-work-item',adapter_version:d.source+'-source-receipt-v1',
        status:acknowledged?'success':'empty',started_at:new Date(syncStartTime).toISOString(),
        metadata:{trace_id:traceId,source_observed_at:d.observed,source_query_attempted:false,
          source_complete:true,persistencia_completa:true,commit_uncertain:false,persistence_uncertain:false,
          source_only:d.source,aggregate_scope_complete:false,delta_revision:d.page.head,changed_rows:acknowledged}
      };
      if (!unionConfirmed && d === delta) afterUnion(receipt);
      else await recordSyncTimelineEvent(receipt);
    };
    // The normal tutela admission covers two independent feeds. A continuation
    // authorized for CPNU alone is never allowed to touch SAMAI. Never seal
    // both channels with evidence from one. Preserve the other cursor on error.
    if(!batchFeed && !isContinuation && !delta && _scheduled && workItem.workflow_type==='TUTELA'
      && enabledProviders.has('cpnu') && (dailyAdmission.admitted || isStoredSnapshotRead)){
      const sources:('cpnu'|'samai')[]=['cpnu'];
      if(!isCpnuReadOnly && enabledProviders.has('samai'))sources.push('samai');
      const outcomes=await Promise.allSettled(sources.map(loadDelta));
      const feeds=outcomes.flatMap(o=>o.status==='fulfilled'&&o.value?[o.value]:[]);
      delta=feeds.find(d=>d.actuaciones.length>0)??feeds[0]??null;
      // Each feed independently verifies its Bogotá day, saved signature,
      // native revision and local baseline. A second changed feed waits for
      // the next bounded pass, keeping its own original cursor.
      unionConfirmed=feeds.length===2 && feeds.every(d=>!d.pending&&d.page.next===d.page.head&&
        (d===delta||d.actuaciones.length===0));
      if(delta || outcomes.some(o=>o.status==='rejected')){
        const sibling=pendingSibling(sources,outcomes,delta?.source??'cpnu');
        if(sibling)await recordSyncTimelineEvent({
          work_item_id,organization_id:workItem.organization_id,operation:'acts',provider:sibling.provider,
          function_name:'sync-by-work-item',adapter_version:'tutela-pending-source-v1',
          status:'partial',started_at:new Date(syncStartTime).toISOString(),error_code:sibling.code,
          metadata:{trace_id:traceId,source_only:sibling.provider,aggregate_scope_complete:false,
            source_complete:false,persistencia_completa:false,source_query_attempted:false,provider_cause:sibling.cause}
        });
      }
      for(const feed of feeds)if(!feed.actuaciones.length && (!unionConfirmed || feed!==delta))
        await recordTutelaSource(feed,0);
      // Keep individual clocks in receipts and the earlier clock for the aggregate.
      if(unionConfirmed)unionObserved=feeds.map(f=>f.observed).sort()[0];
      if(!delta && outcomes.some(o=>o.status==='rejected'))
        return deltaFailure('cpnu',new Error('DELTA_TUTELA_SOURCE_PENDING'),
          outcomes[0].status==='rejected'?outcomes[0].reason:undefined);
    }
    if(strictDelta&&!delta)return deltaFailure(strictDelta.source,new Error('DELTA_RETRY_CURSOR_UNAVAILABLE'));
    if(delta){
      batchFeed={ok:true,actuaciones:delta.actuaciones.map(a=>({...a})),provider:delta.source,
        sourceObservedAt:delta.observed,sourceReadComplete:true};
      if(!delta.actuaciones.length){
        if(delta.pending || (workItem.workflow_type==='TUTELA'&&!unionConfirmed))return jsonResponse({ok:false,partial:true,
          source_complete:false,persistencia_completa:false,source_observed_at:delta.observed,
          provider_used:delta.source,work_item_id,trace_id:traceId,result_code:'PENDING_UPSTREAM',
          code:workItem.workflow_type==='TUTELA'?'TUTELA_UNION_PENDING':'DELTA_BASELINE_UNVERIFIED',
          source_query_attempted:false,changed_rows:0,inserted_count:0,skipped_count:0,errors:[]},200);
        await sealReadOutcome(supabase,work_item_id,unionObserved?
          {...batchFeed,sourceObservedAt:unionObserved}:batchFeed,[],false,true);
        return jsonResponse({ok:true,work_item_id,trace_id:traceId,source_observed_at:delta.observed,
          provider_used:delta.source,source_complete:true,persistencia_completa:true,consulta_completa:true,
          source_query_attempted:false,code:'DELTA_UNCHANGED',result_code:'SUCCESS_EMPTY',
          providers_confirmed:unionConfirmed?['cpnu','samai']:[delta.source],
          delta_revision:delta.page.head,source_run_id:delta.run,inserted_count:0,skipped_count:0,
          changed_rows:0,errors:[]},200);
      }
    }

    // Determine provider order based on workflow_type
    const providerOrder = getProviderOrder(workItem.workflow_type);
    const useOrchestrator = isStoredReadOnly || delta ? false : await shouldUseOrchestrator(supabase, workItem.organization_id);
    console.info('[sync.phase]', JSON.stringify({ phase: 'orchestrator_config_finish', trace_id: traceId,
      work_item_id, use_orchestrator: useOrchestrator }));
    // Orchestrator finalizes its external_sync_runs row at fetch time; we reconcile
    // it with the real ingestion outcome once the persistence loop has finished.
    let orchestratorSyncRunId: string | null = null;

    // Fetch CPNU freshness context for snapshot staleness detection (used by both paths)
    const cpnuFreshnessCtx = {
      dbMaxActDate: await getDbMaxActDate(supabase, work_item_id),
      historicalRecordCount: await getHistoricalRecordCount(supabase, work_item_id),
    };
    console.info('[sync.phase]', JSON.stringify({ phase: 'freshness_context_finish', trace_id: traceId, work_item_id }));

    console.log(`[sync-by-work-item] Workflow ${workItem.workflow_type}: primary=${providerOrder.primary}, fallback=${providerOrder.fallback || 'none'}, fallbackEnabled=${providerOrder.fallbackEnabled}, orchestrator=${useOrchestrator}, dbMaxActDate=${cpnuFreshnessCtx.dbMaxActDate}`);

    // Hearing backfill runs after the persistence loop. A pre-fetch write could
    // produce effects for an act whose later conditional enrichment fails.

    const result: SyncResult = {
      ok: false,
      trace_id: traceId,
      work_item_id,
      workflow_type: workItem.workflow_type,
      ...(isStoredReadOnly ? { source_query_attempted: false } : {}),
      inserted_count: 0,
      skipped_count: 0,
      latest_event_date: null,
      provider_used: null,
      provider_attempts: [],
      provider_order_reason: `workflow_type=${workItem.workflow_type}`,
      warnings: [],
      errors: [],
    };
    failureResult = result;

    // ============= RESOLVE IDENTIFIER BASED ON WORKFLOW =============
    let fetchResult: FetchResult | null = null;

    if (batchFeed) {
      fetchResult = batchFeed;
      result.provider_attempts.push({ provider: delta?.source??'samai', status: 'success', latencyMs: 0, actuacionesCount: batchFeed.actuaciones.length });
      if(delta){result.provider_used=delta.source;result.source_observed_at=delta.observed;result.source_query_attempted=false;}
    } else if (useOrchestrator) {
      // ============= ORCHESTRATOR PATH (Phase 2.5) =============
      // Delegate provider selection, sequencing, CHAIN/FANOUT, concurrency,
      // and per-attempt recording to the shared orchestrator.
      // Post-processing (ingestion, stage inference, alerts, etc.) remains inline.

      // Pre-validate identifiers (same as inline path)
      if (workItem.workflow_type === 'TUTELA') {
        const hasRadicado = workItem.radicado && isValidRadicado(workItem.radicado);
        const hasTutelaCode = workItem.tutela_code && isValidTutelaCode(workItem.tutela_code);
        if (!hasRadicado && !hasTutelaCode) {
          return errorResponse(
            'MISSING_IDENTIFIER',
            'TUTELA workflow requires a valid tutela_code (format: T + 6-10 digits, e.g., T11728622) or a 23-digit radicado. Please edit the work item to add one.',
            400
          );
        }
      } else if (!['PETICION', 'GOV_PROCEDURE'].includes(workItem.workflow_type)) {
        if (!workItem.radicado || !isValidRadicado(workItem.radicado)) {
          return errorResponse(
            'MISSING_RADICADO',
            'This workflow requires a valid radicado (23 digits). Please edit the work item to add it.',
            400
          );
        }
      }

      // BB6 — record WHO called us verbatim (no inference) so unattributed
      // sweeps can be traced back to their real invoker.
      const callerTrace: Record<string, unknown> = {
        user_agent: req.headers.get('user-agent'),
        x_client_info: req.headers.get('x-client-info'),
        origin: req.headers.get('origin'),
        referer: req.headers.get('referer'),
        forwarded_for: req.headers.get('x-forwarded-for'),
        invoker_fn: req.headers.get('x-invoker-function') ?? req.headers.get('x-caller'),
        scheduled_flag: !!_scheduled,
        auth_kind: _scheduled ? 'SCHEDULED' : 'USER',
        observed_at: new Date().toISOString(),
      };
      const orchExec = await executeViaOrchestrator(workItem, supabase, traceId, !!_scheduled, sanitizedReleaseGate, force_refresh, allow_buscar, callerTrace, enabledProviders);


      // Transfer orchestrator results into SyncResult
      result.provider_attempts = orchExec.providerAttempts;
      result.provider_order_reason = orchExec.providerOrderReason;
      result.warnings.push(...orchExec.warnings);
      fetchResult = orchExec.fetchResult;
      orchestratorSyncRunId = orchExec.syncRunId;
      if (orchestratorSyncRunId) result.sync_run_id = orchestratorSyncRunId;

      // IX3(c)/S6 — seal the read outcome here, before any work that can be
      // cut off by the caller's timeout. A read never ends without a verdict.
      await sealReadOutcome(
        supabase,
        work_item_id,
        orchExec.fetchResult,
        orchExec.providerAttempts,
        orchExec.scrapingInitiated,
      );


      // Handle scraping-initiated case
      if (!fetchResult && orchExec.scrapingInitiated && orchExec.scrapingResult) {
        const sr = orchExec.scrapingResult;
        result.ok = false;
        result.provider_used = sr.provider;
        result.scraping_initiated = true;
        result.scraping_job_id = sr.scrapingJobId;
        result.scraping_poll_url = sr.scrapingPollUrl;
        result.scraping_provider = sr.provider;
        result.scraping_message = sr.scrapingMessage ||
          `Record not found in cache. Scraping initiated. Retry in 30-60 seconds.`;

        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'SCRAPING_INITIATED',
          provider: sr.provider,
          success: true,
          message: `Orchestrator: scraping initiated by ${sr.provider}`,
          meta: { job_id: sr.scrapingJobId, orchestrator: true },
        });

        await supabase
          .from('work_items')
          .update({
            scrape_status: 'IN_PROGRESS',
            scrape_provider: sr.provider,
            scrape_job_id: sr.scrapingJobId,
            last_scrape_initiated_at: new Date().toISOString(),
            last_checked_at: new Date().toISOString(),
          })
          .eq('id', work_item_id);

        await enqueueScrapingRetry(supabase, {
          workItemId: work_item_id,
          organizationId: workItem.organization_id,
          radicado: workItem.radicado || '',
          workflowType: workItem.workflow_type,
          stage: (workItem as any).stage || null,
          provider: sr.provider,
          kind: 'ACT_SCRAPE_RETRY',
          scrapingJobId: sr.scrapingJobId,
          errorCode: 'SCRAPING_TIMEOUT',
          errorMessage: 'Orchestrator: scraping initiated, retry scheduled',
        });

        result.trace_id = traceId;
        result.code = 'SCRAPING_TIMEOUT_RETRY_SCHEDULED';
        return jsonResponse(result, 202);
      }

      // For TUTELA FANOUT with multiple sources, run smart consolidation
      if (workItem.workflow_type === 'TUTELA' && orchExec.allFetchResults.length > 1) {
        // Replicate existing TUTELA consolidation logic using orchestrator results
        const allActuaciones: ActuacionRaw[] = [];
        let bestMetadata: FetchResult['caseMetadata'] = {};
        let bestSujetos: FetchResult['sujetos'] = [];

        for (const provResult of orchExec.allFetchResults) {
          for (const act of provResult.actuaciones) {
            (act as any)._source = provResult.provider;
            allActuaciones.push(act);
          }
          if (provResult.caseMetadata) {
            bestMetadata = mergeTutelaMetadata(bestMetadata || {}, provResult.caseMetadata, provResult.provider);
          }
          if (provResult.sujetos && provResult.sujetos.length > (bestSujetos?.length || 0)) {
            bestSujetos = provResult.sujetos;
          }
        }

        // Run smart consolidation (same as inline TUTELA path)
        if (allActuaciones.length > 0 && orchExec.allSources.length > 1) {
          console.log(`[sync-by-work-item] ORCHESTRATOR TUTELA: Smart consolidation of ${allActuaciones.length} actuaciones from ${orchExec.allSources.join(', ')}`);

          const bySource = new Map<string, ActuacionRaw[]>();
          for (const act of allActuaciones) {
            const src = (act as any)._source || 'unknown';
            if (!bySource.has(src)) bySource.set(src, []);
            bySource.get(src)!.push(act);
          }

          const sortedSources = [...bySource.keys()].sort((a, b) => {
            const idxA = TUTELA_SOURCE_PRIORITY.indexOf(a);
            const idxB = TUTELA_SOURCE_PRIORITY.indexOf(b);
            return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
          });

          const consolidated: ConsolidatedActuacion[] = [];
          for (const source of sortedSources) {
            const acts = bySource.get(source)!;
            for (const act of acts) {
              const match = findCrossProviderDuplicate(act, source, consolidated);
              if (match) {
                if (!match.sources.includes(source)) {
                  match.sources.push(source);
                }
              } else {
                consolidated.push({ best: act, sources: [source], crossProviderData: {} });
              }
            }
          }

          // Build merged fetchResult
          fetchResult = {
            ok: true,
            actuaciones: consolidated.map((c) => {
              const act = { ...c.best };
              if (c.sources.length > 1) {
                (act as any)._consolidated_sources = c.sources;
                (act as any)._cross_provider_data = c.crossProviderData;
              }
              return act;
            }),
            caseMetadata: bestMetadata,
            sujetos: bestSujetos,
            provider: orchExec.allSources.join('+'),
            latencyMs: 0,
            httpStatus: 200,
          };
          result.provider_order_reason = `orchestrator_fanout_consolidated: ${orchExec.allSources.join('+')}`;
        }
      }

      // Log orchestrator completion
      await logTrace(supabase, {
        trace_id: traceId,
        work_item_id,
        organization_id: workItem.organization_id,
        workflow_type: workItem.workflow_type,
        step: 'ORCHESTRATOR_COMPLETE',
        provider: fetchResult?.provider || 'none',
        success: !!fetchResult?.ok,
        message: `Orchestrator: ${orchExec.orchestratorStatus}, providers=${orchExec.allSources.join(',')}`,
        meta: {
          orchestrator_status: orchExec.orchestratorStatus,
          sync_run_id: orchExec.syncRunId,
          providers_with_data: orchExec.allSources,
          total_attempts: orchExec.providerAttempts.length,
        },
      });

    } else {
    // ============= LEGACY INLINE PATH =============
    // Original provider selection logic (preserved for rollback via USE_ORCHESTRATOR_SYNC=false)

    if (workItem.workflow_type === 'TUTELA') {
      // ============= TUTELA: PARALLEL MULTI-PROVIDER SYNC =============
      // A tutela can span CPNU, SAMAI, and Corte Constitucional (TUTELAS API).
      // Query ALL providers in parallel, merge and deduplicate results.
      
      const hasRadicado = workItem.radicado && isValidRadicado(workItem.radicado);
      const hasTutelaCode = workItem.tutela_code && isValidTutelaCode(workItem.tutela_code);
      
      if (!hasRadicado && !hasTutelaCode) {
        return errorResponse(
          'MISSING_IDENTIFIER',
          'TUTELA workflow requires a valid tutela_code (format: T + 6-10 digits, e.g., T11728622) or a 23-digit radicado. Please edit the work item to add one.',
          400
        );
      }
      
      const normalizedRadicado = hasRadicado ? normalizeRadicado(workItem.radicado!) : '';
      
      console.log(`[sync-by-work-item] TUTELA: Launching parallel providers. radicado=${hasRadicado ? normalizedRadicado : 'N/A'}, tutela_code=${hasTutelaCode ? workItem.tutela_code : 'N/A'}`);
      
      // Fire all available providers in parallel
      const providerPromises: Array<Promise<FetchResult>> = [];
      const providerLabels: string[] = [];
      
      if (hasRadicado) {
        providerPromises.push(fetchFromCpnu(normalizedRadicado, force_refresh, cpnuFreshnessCtx, allow_buscar, enabledProviders.has('cpnu')));
        providerLabels.push('cpnu');
        if (!isCpnuReadOnly) {
          providerPromises.push(fetchFromSamai(normalizedRadicado, enabledProviders.has('samai')));
          providerLabels.push('samai');
        }
      }
      // ITER48 — there is no tutelas provider to call. A tutela is the UNION of
      // the four real sources; CPNU + SAMAI above already cover actuaciones and
      // the estados providers cover publicaciones.
      
      const settledResults = await Promise.allSettled(providerPromises);
      
      // Collect all successful actuaciones and merge metadata
      const allActuaciones: ActuacionRaw[] = [];
      const allSources: string[] = [];
      let bestMetadata: FetchResult['caseMetadata'] = {};
      let bestSujetos: FetchResult['sujetos'] = [];
      let anyScrapingInitiated = false;
      let scrapingResult: FetchResult | null = null;
      
      for (let i = 0; i < settledResults.length; i++) {
        const settled = settledResults[i];
        const label = providerLabels[i];
        
        if (settled.status === 'rejected') {
          result.provider_attempts.push({
            provider: label,
            status: 'error',
            latencyMs: 0,
            message: settled.reason?.message || 'Promise rejected',
          });
          result.warnings.push(`${label}: Promise rejected`);
          continue;
        }
        
        const provResult = settled.value;
        
        // Stamp CPNU buscar metadata if this was a CPNU result
        if (label === 'cpnu') stampCpnuBuscarMeta(result, provResult);
        
        result.provider_attempts.push({
          provider: label,
          status: provResult.ok ? 'success' : (provResult.isEmpty ? 'not_found' : 'error'),
          latencyMs: provResult.latencyMs || 0,
          message: provResult.error,
          actuacionesCount: provResult.actuaciones.length,
        });
        
        // Track scraping-initiated providers
        if (provResult.scrapingInitiated && provResult.scrapingJobId) {
          anyScrapingInitiated = true;
          if (!scrapingResult) scrapingResult = provResult;
        }
        
        if (provResult.ok && provResult.actuaciones.length > 0) {
          // Tag each actuacion with its source
          for (const act of provResult.actuaciones) {
            (act as any)._source = label;
            allActuaciones.push(act);
          }
          allSources.push(label);
          
      // Merge metadata using "best available" strategy per spec §4.1
          if (provResult.caseMetadata) {
            bestMetadata = mergeTutelaMetadata(bestMetadata || {}, provResult.caseMetadata, label);
          }
          
          if (provResult.sujetos && provResult.sujetos.length > (bestSujetos?.length || 0)) {
            bestSujetos = provResult.sujetos;
          }
        } else if (!provResult.ok) {
          result.warnings.push(`${label}: ${provResult.error || 'Not found'}`);
        }
      }
      
      console.log(`[sync-by-work-item] TUTELA parallel results: ${allSources.length} providers with data, ${allActuaciones.length} total actuaciones`);
      
      // If NO providers returned data but scraping was initiated, return 202
      if (allActuaciones.length === 0 && anyScrapingInitiated && scrapingResult) {
        console.log(`[sync-by-work-item] TUTELA: No data yet, scraping initiated by ${scrapingResult.provider}`);
        
        result.ok = false;
        result.provider_used = scrapingResult.provider;
        result.scraping_initiated = true;
        result.scraping_job_id = scrapingResult.scrapingJobId;
        result.scraping_poll_url = scrapingResult.scrapingPollUrl;
        result.scraping_provider = scrapingResult.provider;
        result.scraping_message = scrapingResult.scrapingMessage || 
          `TUTELA data not found in cache. Scraping initiated. Retry in 30-60 seconds.`;
        
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'SCRAPING_INITIATED',
          provider: scrapingResult.provider,
          success: true,
          message: `Parallel TUTELA: scraping initiated by ${scrapingResult.provider}`,
          meta: { job_id: scrapingResult.scrapingJobId, sources_checked: providerLabels },
        });
        
        await supabase
          .from('work_items')
          .update({
            scrape_status: 'IN_PROGRESS',
            scrape_provider: scrapingResult.provider,
            scrape_job_id: scrapingResult.scrapingJobId,
            last_scrape_initiated_at: new Date().toISOString(),
            last_checked_at: new Date().toISOString(),
          })
          .eq('id', work_item_id);
        
        // Enqueue delayed retry for TUTELA SCRAPING_TIMEOUT
        await enqueueScrapingRetry(supabase, {
          workItemId: work_item_id,
          organizationId: workItem.organization_id,
          radicado: workItem.radicado || '',
          workflowType: workItem.workflow_type,
          stage: (workItem as any).stage || null,
          provider: scrapingResult.provider || 'cpnu',
          kind: 'ACT_SCRAPE_RETRY',
          scrapingJobId: scrapingResult.scrapingJobId,
          errorCode: 'SCRAPING_TIMEOUT',
          errorMessage: 'TUTELA scraping initiated, retry scheduled',
        });

        result.trace_id = traceId;
        result.provider_order_reason = 'tutela_parallel_scraping_initiated';
        result.code = 'SCRAPING_TIMEOUT_RETRY_SCHEDULED';
        return jsonResponse(result, 202);
      }
      
      // ============= SMART CONSOLIDATION: TWO-TIER CROSS-PROVIDER DEDUP =============
      if (isCpnuReadOnly && settledResults[0]?.status === 'fulfilled') {
        // Keep CPNU's own outcome, including certified zero rows and refusals.
        // The other enrolled sources are evaluated independently.
        fetchResult = settledResults[0].value;
        result.provider_order_reason = 'stored_cpnu';
      } else if (allActuaciones.length > 0 && allSources.length > 1) {
        console.log(`[sync-by-work-item] TUTELA: Smart consolidation of ${allActuaciones.length} actuaciones from ${allSources.join(', ')}`);
        
        // Step 1: Group actuaciones by source, ordered by priority
        const bySource = new Map<string, ActuacionRaw[]>();
        for (const act of allActuaciones) {
          const src = (act as any)._source || 'unknown';
          if (!bySource.has(src)) bySource.set(src, []);
          bySource.get(src)!.push(act);
        }
        
        // Step 2: Process sources in priority order (CPNU first, then SAMAI, then TUTELAS)
        const sortedSources = [...bySource.keys()].sort((a, b) => {
          const idxA = TUTELA_SOURCE_PRIORITY.indexOf(a);
          const idxB = TUTELA_SOURCE_PRIORITY.indexOf(b);
          return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
        });
        
        // Step 3: Build consolidated list — first source inserts all, subsequent sources dedup
        const consolidated: ConsolidatedActuacion[] = [];
        let skippedCrossProvider = 0;
        let enrichedCrossProvider = 0;
        
        for (const source of sortedSources) {
          const acts = bySource.get(source)!;
          
          for (const act of acts) {
            // For the first source, everything is new
            if (consolidated.length === 0 || source === sortedSources[0]) {
              // Check within same source (Tier 1 prefix dedup)
              const match = findCrossProviderDuplicate(act, source, consolidated);
              if (match) {
                // Same source, same event — shouldn't happen often but handle gracefully
                if (!match.sources.includes(source)) match.sources.push(source);
                skippedCrossProvider++;
              } else {
                consolidated.push({
                  best: act,
                  sources: [source],
                  crossProviderData: {},
                });
              }
              continue;
            }
            
            // Tier 2: Cross-provider fuzzy match
            const match = findCrossProviderDuplicate(act, source, consolidated);
            
            if (match) {
              // Cross-provider match found — enrich, don't insert
              if (!match.sources.includes(source)) {
                match.sources.push(source);
              }
              
              // If new provider has richer annotation, store as supplementary data
              const newAnnotationLen = (act.anotacion || '').length;
              const existingAnnotationLen = (match.best.anotacion || '').length;
              
              if (newAnnotationLen > existingAnnotationLen) {
                // Store richer annotation in crossProviderData (never overwrite primary)
                match.crossProviderData[`cross_provider_${source}`] = {
                  actuacion: act.actuacion,
                  anotacion: act.anotacion,
                  fecha_registro: act.fecha_registro,
                  indice: act.indice,
                };
                enrichedCrossProvider++;
              } else {
                // Still preserve the cross-provider raw payload
                match.crossProviderData[`cross_provider_${source}`] = {
                  actuacion: act.actuacion,
                  anotacion: act.anotacion,
                };
              }
              
              skippedCrossProvider++;
            } else {
              // Genuinely new record from this provider
              consolidated.push({
                best: act,
                sources: [source],
                crossProviderData: {},
              });
            }
          }
        }
        
        console.log(`[sync-by-work-item] TUTELA: Smart consolidation: ${allActuaciones.length} → ${consolidated.length} unique (skipped=${skippedCrossProvider}, enriched=${enrichedCrossProvider})`);
        
        // Build merged fetchResult with cross-provider data embedded in raw_data
        fetchResult = {
          ok: true,
          actuaciones: consolidated.map(g => {
            // Embed cross-provider data and source tracking into the actuacion's raw data
            const enrichedAct = { ...g.best };
            // Store sources and cross-provider data for the insert loop to use
            (enrichedAct as any)._consolidated_sources = g.sources;
            (enrichedAct as any)._cross_provider_data = Object.keys(g.crossProviderData).length > 0
              ? g.crossProviderData : undefined;
            return enrichedAct;
          }),
          caseMetadata: bestMetadata,
          sujetos: bestSujetos,
          provider: allSources.join('+'),
          latencyMs: Math.max(...result.provider_attempts.map(a => a.latencyMs)),
          httpStatus: 200,
        };
        result.provider_order_reason = `tutela_parallel_merged: ${allSources.join('+')}`;
        result.provider_used = allSources.join('+');
        
        // Log multi-source trace
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'MULTI_SOURCE_MERGE',
          provider: allSources.join('+'),
          success: true,
          message: `Smart consolidation: ${allActuaciones.length} → ${consolidated.length} unique from ${allSources.join(', ')}`,
          meta: {
            sources: allSources,
            raw_count: allActuaciones.length,
            deduped_count: consolidated.length,
            skipped_cross_provider: skippedCrossProvider,
            enriched_cross_provider: enrichedCrossProvider,
            multi_source_count: consolidated.filter(g => g.sources.length > 1).length,
          },
        });
      } else if (allActuaciones.length > 0) {
        // Single source with data
        const winnerIdx = settledResults.findIndex((s, i) => 
          s.status === 'fulfilled' && s.value.ok && s.value.actuaciones.length > 0
        );
        if (winnerIdx >= 0) {
          fetchResult = (settledResults[winnerIdx] as PromiseFulfilledResult<FetchResult>).value;
          result.provider_order_reason = `tutela_parallel_single: ${fetchResult.provider}`;
        }
      }
      
      // ============= TUTELA T-CODE EXTRACTION =============
      // If we don't have a tutela_code yet, try to extract it from CPNU/SAMAI actuaciones
      if (!workItem.tutela_code && fetchResult && fetchResult.actuaciones.length > 0) {
        const extractedCode = extractTutelaCodeFromActuaciones(fetchResult.actuaciones);
        if (extractedCode) {
          console.log(`[sync-by-work-item] TUTELA: Extracted tutela_code="${extractedCode}" from actuaciones`);
          // Save to caseMetadata so it gets persisted in the metadata update section
          if (fetchResult.caseMetadata) {
            (fetchResult.caseMetadata as any).tutela_code = extractedCode;
          }
        }
      }
      // If no actuaciones at all and no scraping, fetchResult stays null → handled by existing failure logic below
      
    } else if (workItem.workflow_type === 'PENAL_906') {
      // ============= PENAL_906: Use CPNU (Publicaciones handled by separate function) =============
      // NOTE: Publicaciones sync is now handled by sync-publicaciones-by-work-item.
      // This function syncs actuaciones from CPNU.
      // The UI should call both sync-by-work-item AND sync-publicaciones-by-work-item for PENAL_906.
      
      if (!workItem.radicado || !isValidRadicado(workItem.radicado)) {
        return errorResponse(
          'MISSING_RADICADO',
          'PENAL_906 workflow requires a valid radicado (23 digits). Please edit the work item to add it.',
          400
        );
      }
      
      const normalizedRadicado = normalizeRadicado(workItem.radicado);
      console.log(`[sync-by-work-item] PENAL_906: Calling CPNU for actuaciones (radicado=${normalizedRadicado})`);
      console.log(`[sync-by-work-item] Note: Publicaciones sync is handled by sync-publicaciones-by-work-item`);
      
      // Fetch from CPNU for actuaciones
      fetchResult = await fetchFromCpnu(normalizedRadicado, force_refresh, cpnuFreshnessCtx, allow_buscar, enabledProviders.has('cpnu'));
      stampCpnuBuscarMeta(result, fetchResult);
      
      result.provider_attempts.push({
        provider: 'cpnu',
        status: fetchResult.ok ? 'success' : (fetchResult.isEmpty ? 'not_found' : 'error'),
        latencyMs: fetchResult.latencyMs || 0,
        message: fetchResult.error,
        actuacionesCount: fetchResult.actuaciones.length,
      });
      
      result.provider_order_reason = 'penal_906_cpnu_actuaciones';
      result.warnings.push('Para publicaciones, use sync-publicaciones-by-work-item');
      
    } else {
      // CGP/LABORAL/CPACA: require radicado (23 digits)
      if (!workItem.radicado || !isValidRadicado(workItem.radicado)) {
        return errorResponse(
          'MISSING_RADICADO',
          'This workflow requires a valid radicado (23 digits). Please edit the work item to add it.',
          400
        );
      }
      
      const normalizedRadicado = normalizeRadicado(workItem.radicado);
      console.log(`[sync-by-work-item] Radicado workflow (${workItem.workflow_type}): using radicado=${normalizedRadicado}, provider_order=${providerOrder.primary}→${providerOrder.fallback || 'none'}`);
      
      // ============= WORKFLOW-AWARE PROVIDER SELECTION =============
      if (providerOrder.primary === 'samai') {
        // CPACA: SAMAI primary
        console.log(`[sync-by-work-item] CPACA: Calling SAMAI as primary provider`);
        
        // Log PROVIDER_REQUEST trace step with request path (no host/secrets)
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'PROVIDER_REQUEST_START',
          provider: 'samai',
          success: true,
          message: `SAMAI request: /proceso/${normalizedRadicado}`,
          meta: { 
            request_path: `/proceso/${normalizedRadicado}`,
            request_method: 'GET',
            is_primary: true,
          },
        });
        
        fetchResult = await fetchFromSamai(normalizedRadicado, enabledProviders.has('samai'));
        
        // Log PROVIDER_RESPONSE trace step
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'PROVIDER_RESPONSE_RECEIVED',
          provider: 'samai',
          http_status: fetchResult.httpStatus || (fetchResult.ok ? 200 : 404),
          latency_ms: fetchResult.latencyMs || 0,
          success: fetchResult.ok,
          error_code: fetchResult.ok ? null : (fetchResult.isEmpty ? 'PROVIDER_404' : 'PROVIDER_ERROR'),
          message: fetchResult.error || (fetchResult.ok ? `Found ${fetchResult.actuaciones.length} actuaciones` : 'Not found'),
          meta: { 
            actuaciones_count: fetchResult.actuaciones.length,
            is_empty: fetchResult.isEmpty || false,
            request_path: `/proceso/${normalizedRadicado}`,
          },
        });
        
        result.provider_attempts.push({
          provider: 'samai',
          status: fetchResult.ok ? 'success' : (fetchResult.isEmpty ? 'not_found' : 'error'),
          latencyMs: fetchResult.latencyMs || 0,
          message: fetchResult.error,
          actuacionesCount: fetchResult.actuaciones.length,
        });
        
        // ============= CHECK IF SCRAPING WAS AUTO-INITIATED BY SAMAI =============
        // If scraping was initiated, DO NOT attempt CPNU fallback - return 202 immediately
        if (fetchResult.scrapingInitiated && fetchResult.scrapingJobId) {
          console.log(`[sync-by-work-item] SAMAI: Auto-scraping initiated, skipping CPNU fallback`);
          
          result.ok = false;
          result.provider_used = 'samai';
          result.scraping_initiated = true;
          result.scraping_job_id = fetchResult.scrapingJobId;
          result.scraping_poll_url = fetchResult.scrapingPollUrl;
          result.scraping_provider = 'samai';
          result.scraping_message = fetchResult.scrapingMessage || 
            `Record not found in SAMAI cache. Scraping initiated (job ${fetchResult.scrapingJobId}). Retry sync in 30-60 seconds.`;
          
          // Log SCRAPING_INITIATED trace step
          await logTrace(supabase, {
            trace_id: traceId,
            work_item_id,
            organization_id: workItem.organization_id,
            workflow_type: workItem.workflow_type,
            step: 'SCRAPING_INITIATED',
            provider: 'samai',
            http_status: null,
            latency_ms: fetchResult.latencyMs || null,
            success: true,
            error_code: null,
            message: `Scraping job created: ${fetchResult.scrapingJobId}`,
            meta: {
              job_id: fetchResult.scrapingJobId,
              poll_url: fetchResult.scrapingPollUrl,
              radicado_preview: workItem.radicado?.slice(0, 10) + '...',
            },
          });
          
          // Update work_item with SCRAPING status and metadata
          await supabase
            .from('work_items')
            .update({
              scrape_status: 'IN_PROGRESS',
              scrape_provider: 'samai',
              scrape_job_id: fetchResult.scrapingJobId,
              scrape_poll_url: fetchResult.scrapingPollUrl,
              last_scrape_initiated_at: new Date().toISOString(),
              last_checked_at: new Date().toISOString(),
            })
            .eq('id', work_item_id);
          
          // Enqueue delayed retry for SAMAI SCRAPING_TIMEOUT
          await enqueueScrapingRetry(supabase, {
            workItemId: work_item_id,
            organizationId: workItem.organization_id,
            radicado: workItem.radicado || '',
            workflowType: workItem.workflow_type,
            stage: (workItem as any).stage || null,
            provider: 'samai',
            kind: 'ACT_SCRAPE_RETRY',
            scrapingJobId: fetchResult.scrapingJobId,
            errorCode: 'SCRAPING_TIMEOUT',
            errorMessage: 'SAMAI scraping initiated, retry scheduled',
          });

          result.trace_id = traceId;
          result.code = 'SCRAPING_TIMEOUT_RETRY_SCHEDULED';
          return jsonResponse(result, 202);
        }
        
        // CPNU fallback for CPACA — ONLY on EMPTY / NOT_FOUND (mirror of tutela rule).
        // Ratificado por el Doctor 2026-07-15 (caso 05001333301520260011300):
        // transient errors (timeout/5xx) NO disparan fallback — SAMAI se reintenta.
        if (!fetchResult.ok && fetchResult.isEmpty && providerOrder.fallbackEnabled && providerOrder.fallback === 'cpnu') {
          console.log(`[sync-by-work-item] SAMAI returned EMPTY/NOT_FOUND (no scraping), trying CPNU fallback`);
          result.warnings.push(`SAMAI (primary) empty: ${fetchResult.error ?? 'no data'}`);
          
          const cpnuResult = await fetchFromCpnu(normalizedRadicado, force_refresh, cpnuFreshnessCtx, allow_buscar, enabledProviders.has('cpnu'));
          stampCpnuBuscarMeta(result, cpnuResult);
          
          result.provider_attempts.push({
            provider: 'cpnu',
            status: cpnuResult.ok ? 'success' : (cpnuResult.isEmpty ? 'not_found' : 'error'),
            latencyMs: cpnuResult.latencyMs || 0,
            message: cpnuResult.error,
            actuacionesCount: cpnuResult.actuaciones.length,
          });
          
          if (cpnuResult.ok) {
            fetchResult = cpnuResult;
            result.provider_order_reason = 'cpaca_samai_empty_cpnu_fallback';
          } else {
            result.warnings.push(`CPNU fallback: ${cpnuResult.error}`);
          }
        } else if (!fetchResult.ok && !fetchResult.isEmpty && !fetchResult.scrapingInitiated) {
          // SAMAI transient error — do NOT cascade to CPNU. Retry SAMAI on next tick.
          result.provider_attempts.push({
            provider: 'cpnu',
            status: 'skipped',
            latencyMs: 0,
            message: 'CPNU fallback skipped — SAMAI transient error (fallback only on empty/not_found)',
          });
        } else if (!fetchResult.ok && !providerOrder.fallbackEnabled && !fetchResult.scrapingInitiated) {
          // Log that CPNU fallback is disabled for CPACA (only if no scraping was triggered)
          result.provider_attempts.push({
            provider: 'cpnu',
            status: 'skipped',
            latencyMs: 0,
            message: 'CPNU fallback disabled for CPACA workflow',
          });
        }
        
      } else {
        // ============= CGP/LABORAL: CPNU PRIMARY, NO FALLBACK TO SAMAI =============
        // Civil, labor, and family processes in CPNU are NOT in SAMAI
        // Attempting SAMAI fallback is technically useless and generates noise
        console.log(`[sync-by-work-item] ${workItem.workflow_type}: Calling CPNU as PRIMARY provider (NO SAMAI fallback)`);
        
        // Log PROVIDER_REQUEST trace step
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'PROVIDER_REQUEST_START',
          provider: 'cpnu',
          success: true,
          message: `CPNU request: /snapshot?numero_radicacion=${normalizedRadicado}`,
          meta: { 
            request_path: `/snapshot?numero_radicacion=${normalizedRadicado}`,
            request_method: 'GET',
            is_primary: true,
            fallback_enabled: false, // Explicitly NO fallback for CGP/LABORAL
          },
        });
        
        fetchResult = await fetchFromCpnu(normalizedRadicado, force_refresh, cpnuFreshnessCtx, allow_buscar, enabledProviders.has('cpnu'));
        stampCpnuBuscarMeta(result, fetchResult);
        const cpnuOutcome = cpnuNonDataOutcome(fetchResult);
        
        // Log PROVIDER_RESPONSE trace step
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'PROVIDER_RESPONSE_RECEIVED',
          provider: 'cpnu',
          http_status: fetchResult.httpStatus ?? null,
          latency_ms: fetchResult.latencyMs || 0,
          success: fetchResult.ok,
          error_code: fetchResult.ok ? null : classifyProviderError(fetchResult, 'PROVIDER_ERROR'),
          message: fetchResult.error || (fetchResult.ok ? `Found ${fetchResult.actuaciones.length} actuaciones` : 'Not found'),
          meta: { 
            actuaciones_count: fetchResult.actuaciones.length,
            is_empty: fetchResult.isEmpty || false,
            request_path: `/snapshot?numero_radicacion=${normalizedRadicado}`,
          },
        });
        
        result.provider_attempts.push({
          provider: 'cpnu',
          status: cpnuOutcome?.attempt ?? (fetchResult.ok ? 'success' : (fetchResult.isEmpty ? 'not_found' : 'error')),
          latencyMs: fetchResult.latencyMs || 0,
          message: fetchResult.error,
          actuacionesCount: fetchResult.actuaciones.length,
        });
        
        // ============= CHECK IF SCRAPING WAS AUTO-INITIATED BY CPNU =============
        // If scraping was initiated, return 202 immediately (NO fallback)
        if (fetchResult.scrapingInitiated && fetchResult.scrapingJobId) {
          console.log(`[sync-by-work-item] CPNU: Auto-scraping initiated. Returning 202 (NO SAMAI fallback for ${workItem.workflow_type})`);
          
          result.ok = false;
          result.provider_used = 'cpnu';
          result.scraping_initiated = true;
          result.scraping_job_id = fetchResult.scrapingJobId;
          result.scraping_poll_url = fetchResult.scrapingPollUrl;
          result.scraping_provider = 'cpnu';
          result.scraping_message = fetchResult.scrapingMessage || 
            `Record not found in CPNU cache. Scraping initiated (job ${fetchResult.scrapingJobId}). Retry sync in 30-60 seconds.`;
          
          // Log SCRAPING_INITIATED trace step
          await logTrace(supabase, {
            trace_id: traceId,
            work_item_id,
            organization_id: workItem.organization_id,
            workflow_type: workItem.workflow_type,
            step: 'SCRAPING_INITIATED',
            provider: 'cpnu',
            http_status: null,
            latency_ms: fetchResult.latencyMs || null,
            success: true,
            error_code: null,
            message: `Scraping job created: ${fetchResult.scrapingJobId}`,
            meta: {
              job_id: fetchResult.scrapingJobId,
              poll_url: fetchResult.scrapingPollUrl,
              radicado_preview: workItem.radicado?.slice(0, 10) + '...',
              workflow_type: workItem.workflow_type,
              fallback_attempted: false, // Explicit: NO SAMAI fallback
            },
          });
          
          // Update work_item with SCRAPING status and metadata
          await supabase
            .from('work_items')
            .update({
              scrape_status: 'IN_PROGRESS',
              scrape_provider: 'cpnu',
              scrape_job_id: fetchResult.scrapingJobId,
              scrape_poll_url: fetchResult.scrapingPollUrl,
              last_scrape_initiated_at: new Date().toISOString(),
              last_checked_at: new Date().toISOString(),
            })
            .eq('id', work_item_id);
          
          // Enqueue delayed retry for SCRAPING_TIMEOUT
          await enqueueScrapingRetry(supabase, {
            workItemId: work_item_id,
            organizationId: workItem.organization_id,
            radicado: workItem.radicado || '',
            workflowType: workItem.workflow_type,
            stage: (workItem as any).stage || null,
            provider: 'cpnu',
            kind: 'ACT_SCRAPE_RETRY',
            scrapingJobId: fetchResult.scrapingJobId,
            errorCode: 'SCRAPING_TIMEOUT',
            errorMessage: fetchResult.scrapingMessage || 'Scraping initiated, retry scheduled',
          });

          result.trace_id = traceId;
          result.code = 'SCRAPING_TIMEOUT_RETRY_SCHEDULED';
          return jsonResponse(result, 202);
        }
        
        // ============= CGP/LABORAL: NO SAMAI FALLBACK =============
        // If CPNU fails with an error (not 404/scraping), return 502 immediately
        if (!fetchResult.ok && !fetchResult.scrapingInitiated && !cpnuOutcome) {
          // Check if it's an empty result (404) vs actual error
          if (fetchResult.isEmpty) {
            // 404 without scraping initiated - this shouldn't happen normally
            // (auto-scraping should have triggered), but handle gracefully
            console.log(`[sync-by-work-item] CPNU: Record not found (NO SAMAI fallback for ${workItem.workflow_type})`);
            result.warnings.push(`CPNU: ${fetchResult.error || 'Not found'}`);
            // Log that SAMAI fallback is NOT attempted
            result.provider_attempts.push({
              provider: 'samai',
              status: 'skipped',
              latencyMs: 0,
              message: `SAMAI fallback disabled for ${workItem.workflow_type} - civil/labor processes are NOT in SAMAI`,
            });
          } else {
            // Actual CPNU error (timeout, 5xx, network error)
            console.error(`[sync-by-work-item] ❌ CPNU failed for ${workItem.workflow_type} (NO SAMAI fallback)`, {
              work_item_id,
              workflow_type: workItem.workflow_type,
              radicado: workItem.radicado?.slice(0, 10) + '...',
              error_message: fetchResult.error,
              http_status: fetchResult.httpStatus,
            });
            
            // Log SYNC_FAILED with explicit no-fallback note
            await logTrace(supabase, {
              trace_id: traceId,
              work_item_id,
              organization_id: workItem.organization_id,
              workflow_type: workItem.workflow_type,
              step: 'SYNC_FAILED',
              provider: 'cpnu',
              http_status: fetchResult.httpStatus || null,
              latency_ms: fetchResult.latencyMs || null,
              success: false,
              error_code: 'CPNU_SYNC_FAILED',
              message: `CPNU failed: ${fetchResult.error}. NO fallback configured for ${workItem.workflow_type}.`,
              meta: {
                radicado_preview: workItem.radicado?.slice(0, 10) + '...',
                fallback_attempted: false,
                reason: 'CGP/LABORAL workflows use CPNU only - SAMAI does not have civil/labor cases',
              },
            });
            
            // Update work_item status to FAILED
            await supabase
              .from('work_items')
              .update({
                scrape_status: 'FAILED',
                last_checked_at: new Date().toISOString(),
              })
              .eq('id', work_item_id);
            
            // Return 502 with clear error message
            return jsonResponse({
              ok: false,
              code: 'CPNU_SYNC_FAILED',
              message: `CPNU provider failed and no fallback is configured for ${workItem.workflow_type}. Error: ${fetchResult.error}`,
              provider: 'cpnu',
              provider_attempts: result.provider_attempts,
              work_item_id,
              workflow_type: workItem.workflow_type,
              trace_id: traceId,
            }, 502);
          }
        }
      }
    }
    } // end else (legacy inline path)

    // BUG FIX 2.2: Intercept "isEmpty" results BEFORE the failure handler.
    // When a provider (e.g. CPNU) returns ok:false + isEmpty:true, it means the scraper
    // ran successfully but found zero actuaciones. This is NOT a failure — it's a valid
    // empty result (common for newly filed cases or intermittent scraper gaps).
    // Redirect to the empty-handling path (line ~2470) by normalizing the fetchResult.
    if (fetchResult && !fetchResult.ok && fetchResult.isEmpty && fetchResult.httpStatus !== 404 && !fetchResult.scrapingInitiated && !cpnuNonDataOutcome(fetchResult)) {
      console.log(`[sync-by-work-item] Provider ${fetchResult.provider} returned isEmpty=true — treating as valid empty result, not error`);
      // Normalize: set ok=true so it falls through to the empty actuaciones handler below
      fetchResult.ok = true;
      fetchResult.actuaciones = fetchResult.actuaciones || [];
    }

    // ============= TUTELA ACTUACIONES CASCADE (constitutional jurisdiction) =============
    // Tutela may be resolved by ordinary judges (CPNU) OR administrative judges (SAMAI).
    // When the CPNU primary responded correctly with NO results, fall back to SAMAI.
    // Fallback is triggered ONLY on empty/not-found — NEVER on transient error
    // (transient errors must be retried by the retry queue against the primary).
    if (
      !isCpnuReadOnly &&
      workItem.workflow_type === 'TUTELA' &&
      fetchResult &&
      fetchResult.ok &&
      (!fetchResult.actuaciones || fetchResult.actuaciones.length === 0) &&
      !fetchResult.scrapingInitiated &&
      providerOrder.primary === 'cpnu'
    ) {
      console.log(`[sync-by-work-item] TUTELA cascade: CPNU returned empty for ${workItem.radicado} — falling back to SAMAI`);
      await logTrace(supabase, {
        trace_id: traceId,
        work_item_id,
        organization_id: workItem.organization_id,
        workflow_type: workItem.workflow_type,
        step: 'PROVIDER_REQUEST_START',
        provider: 'samai',
        success: true,
        message: `TUTELA fallback: /proceso/${normalizeRadicado(workItem.radicado!)} (primary CPNU empty)`,
        meta: { is_fallback: true, provider_primary: 'cpnu', provider_fallback: 'samai', request_path: `/proceso/${normalizeRadicado(workItem.radicado!)}` },
      });
      const samaiFallback = await fetchFromSamai(normalizeRadicado(workItem.radicado!), enabledProviders.has('samai'));
      result.provider_attempts.push({
        provider: 'samai',
        status: samaiFallback.ok ? 'success' : (samaiFallback.isEmpty ? 'not_found' : 'error'),
        latencyMs: samaiFallback.latencyMs || 0,
        message: samaiFallback.error,
        actuacionesCount: samaiFallback.actuaciones?.length || 0,
      });
      await logTrace(supabase, {
        trace_id: traceId,
        work_item_id,
        organization_id: workItem.organization_id,
        workflow_type: workItem.workflow_type,
        step: 'PROVIDER_RESPONSE_RECEIVED',
        provider: 'samai',
        http_status: samaiFallback.httpStatus || (samaiFallback.ok ? 200 : 404),
        latency_ms: samaiFallback.latencyMs || 0,
        success: samaiFallback.ok,
        error_code: samaiFallback.ok ? 'FALLBACK_USED' : (samaiFallback.isEmpty ? 'PROVIDER_404' : 'PROVIDER_ERROR'),
        message: samaiFallback.ok
          ? `TUTELA fallback SAMAI returned ${samaiFallback.actuaciones.length} actuaciones`
          : (samaiFallback.error || 'SAMAI empty'),
        meta: { is_fallback: true, provider_primary: 'cpnu', provider_fallback: 'samai', actuaciones_count: samaiFallback.actuaciones?.length || 0 },
      });
      if (samaiFallback.ok && samaiFallback.actuaciones && samaiFallback.actuaciones.length > 0) {
        // Adopt SAMAI as the effective provider for downstream persistence.
        fetchResult = samaiFallback;
        result.provider_used = 'samai';
        result.provider_order_reason = 'tutela_cpnu_empty_samai_fallback';
      }
    }

    // These responses diagnose what is available, without proving a complete
    // read of actuaciones. Keep source time only when supplied by the adapter.
    const cpnuOutcome = cpnuNonDataOutcome(fetchResult);
    const restrictedProvider = !fetchResult?.ok && !fetchResult?.scrapingInitiated
      ? restrictedAnswerProvider(result.provider_attempts) : null;
    if (cpnuOutcome || restrictedProvider) {
      const code = cpnuOutcome?.code ?? 'PROCESO_PRIVADO';
      result.ok = false;
      result.partial = true;
      result.source_complete = false;
      result.provider_used = cpnuOutcome ? fetchResult!.provider : restrictedProvider;
      result.source_observed_at = fetchResult?.provider === result.provider_used ? fetchResult?.sourceObservedAt : undefined;
      result.trace_id = traceId;
      result.code = code;
      const { error } = await supabase.from('work_items').update({
        scrape_status: 'PARTIAL_SUCCESS', last_error_code: code,
        last_checked_at: new Date().toISOString(),
        ...(code === 'PROVIDER_NOT_FOUND' || code === 'PROCESO_PRIVADO'
          ? { provider_reachable: true, consecutive_failures: 0 } : {}),
      }).eq('id', work_item_id);
      if (error) throw error;
      return jsonResponse(result);
    }

    if (storedActsRequested && fetchResult?.ok && !delivery) {
      const now = Date.now();
      const observed = Date.parse(fetchResult.sourceObservedAt ?? '');
      const day = (ms: number) => new Date(ms - 5 * 3600_000).toISOString().slice(0, 10);
      if (!Number.isFinite(observed) || observed > now || day(observed) !== day(now)) {
        return jsonResponse({
          ...result, provider_used: fetchResult.provider, source_complete: false,
          source_observed_at: fetchResult.sourceObservedAt, code: 'PENDING_UPSTREAM',
          errors: ['La lectura almacenada no acredita una observación de fuente del día de Bogotá.'],
        });
      }
    }

    // Handle fetch failure - with enhanced diagnostics and auto-scraping
    if (!fetchResult || !fetchResult.ok) {
      const errorCode = fetchResult?.isEmpty ? 'PROVIDER_NOT_FOUND' : classifyProviderError(fetchResult, 'PROVIDER_ERROR');
      const providerUsed = fetchResult?.provider || providerOrder.primary;
      
      result.errors.push(fetchResult?.error || 'All providers failed to fetch data');
      result.code = errorCode;
      result.provider_used = providerUsed;
      
      // ============= CHECK IF SCRAPING WAS AUTO-INITIATED =============
      if (fetchResult?.scrapingInitiated && fetchResult.scrapingJobId) {
        console.log(`[sync-by-work-item] Auto-scraping initiated: jobId=${fetchResult.scrapingJobId}`);
        
        // Populate scraping fields in result
        result.scraping_initiated = true;
        result.scraping_job_id = fetchResult.scrapingJobId;
        result.scraping_poll_url = fetchResult.scrapingPollUrl;
        result.scraping_provider = providerUsed;
        result.scraping_message = fetchResult.scrapingMessage || 
          `Record not found in cache. Scraping initiated (job ${fetchResult.scrapingJobId}). Retry sync in 30-60 seconds.`;
        
        // Log SCRAPING_INITIATED trace step
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'SCRAPING_INITIATED',
          provider: providerUsed,
          http_status: null,
          latency_ms: null,
          success: true,
          error_code: null,
          message: `Scraping job created: ${fetchResult.scrapingJobId}`,
          meta: {
            job_id: fetchResult.scrapingJobId,
            poll_url: fetchResult.scrapingPollUrl,
            radicado_preview: workItem.radicado?.slice(0, 10) + '...',
          },
        });
        
        // Update work_item with SCRAPING status and metadata
        await supabase
          .from('work_items')
          .update({
            scrape_status: 'IN_PROGRESS',
            scrape_provider: providerUsed,
            scrape_job_id: fetchResult.scrapingJobId,
            scrape_poll_url: fetchResult.scrapingPollUrl,
            last_scrape_initiated_at: new Date().toISOString(),
            last_checked_at: new Date().toISOString(),
          })
          .eq('id', work_item_id);
        
        // Enqueue delayed retry for SCRAPING_TIMEOUT (generic path)
        await enqueueScrapingRetry(supabase, {
          workItemId: work_item_id,
          organizationId: workItem.organization_id,
          radicado: workItem.radicado || '',
          workflowType: workItem.workflow_type,
          stage: (workItem as any).stage || null,
          provider: providerUsed,
          kind: 'ACT_SCRAPE_RETRY',
          scrapingJobId: fetchResult.scrapingJobId,
          errorCode: 'SCRAPING_TIMEOUT',
          errorMessage: fetchResult.scrapingMessage || 'Scraping initiated, retry scheduled',
        });

        // Return with scraping info - use 202 Accepted to indicate async processing
        result.ok = false; // Still "failed" to get data, but scraping is happening
        result.trace_id = traceId;
        result.code = 'SCRAPING_TIMEOUT_RETRY_SCHEDULED';
        return jsonResponse(result, 202);
      }
      
      // Log SYNC_FAILED trace step with diagnostics (no scraping)
      await logTrace(supabase, {
        trace_id: traceId,
        work_item_id,
        organization_id: workItem.organization_id,
        workflow_type: workItem.workflow_type,
        step: 'SYNC_FAILED',
        provider: providerUsed,
        http_status: fetchResult?.httpStatus || null,
        latency_ms: fetchResult?.latencyMs || null,
        success: false,
        error_code: errorCode,
        message: `${providerUsed.toUpperCase()}: ${fetchResult?.error || 'Provider failed'}`,
        meta: {
          radicado_preview: workItem.radicado?.slice(0, 10) + '...',
          provider_attempts: result.provider_attempts.length,
          request_path: `/snapshot?numero_radicacion=${normalizeRadicado(workItem.radicado || '')}`,
        },
      });
      
      // Update scrape status to FAILED + track consecutive failures & 404s
      // CRITICAL: Only increment consecutive_404_count on strict 404-type signals.
      // SCRAPING_TIMEOUT, empty cache, and rate limits must NOT inflate this counter,
      // as it drives auto-demonitoring decisions.
      const classifiedErrorCode = classifyProviderError(fetchResult, errorCode);
      const STRICT_404_CODES = ['PROVIDER_404', 'RECORD_NOT_FOUND', 'PROVIDER_NOT_FOUND', 'UPSTREAM_ROUTE_MISSING', 'PROVIDER_ROUTE_NOT_FOUND'];
      const isStrict404 = STRICT_404_CODES.includes(classifiedErrorCode) || errorCode === 'PROVIDER_NOT_FOUND';
      
      // Fetch current counters for increment
      const { data: currentItem } = await supabase
        .from('work_items')
        .select('consecutive_404_count, consecutive_failures')
        .eq('id', work_item_id)
        .single();
      
      const update404Payload: Record<string, unknown> = {
        scrape_status: 'FAILED',
        last_checked_at: new Date().toISOString(),
        last_error_code: classifiedErrorCode,
        last_error_at: new Date().toISOString(),
        consecutive_failures: ((currentItem as any)?.consecutive_failures || 0) + 1,
      };
      if (isStrict404) {
        update404Payload.consecutive_404_count = ((currentItem as any)?.consecutive_404_count || 0) + 1;
        update404Payload.provider_reachable = false;
      }
      await supabase
        .from('work_items')
        .update(update404Payload)
        .eq('id', work_item_id);
      
      result.trace_id = traceId;
      return jsonResponse(result);
    }

    result.provider_used = fetchResult.provider;
    result.source_observed_at = fetchResult.sourceObservedAt;
    console.log(`[sync-by-work-item] Provider ${fetchResult.provider} returned ${fetchResult.actuaciones.length} actuaciones`);

    // Keep the aggregate outcome and the SAMAI enrollment independent. The
    // wrapper counts inserted rows once. This evidence event only certifies
    // the CPNU scope, including replays where every row was already present.
    const recordStoredCpnu = async (feed: FetchResult) => {
      if (!preserveTutelaSummary || feed.provider !== 'cpnu' || result.provider_order_reason !== 'stored_cpnu' ||
          result.source_query_attempted !== false || result.cpnu_buscar_used || result.cpnu_buscar_deferred ||
          result.errors.length || result.partial || result.persistence_unknown?.length || !result.ok) return;
      const metadata = storedTutelaCpnuReceipt({
        trace: traceId, observed: feed.sourceObservedAt, complete: feed.sourceReadComplete,
        attempts: result.provider_attempts, count: feed.actuaciones.length, refs: batchRows,
      });
      if (metadata) afterUnion({
        work_item_id, organization_id: workItem.organization_id, operation: 'acts', provider: 'cpnu',
        function_name: 'sync-by-work-item', adapter_version: 'cpnu-stored-receipt-v1',
        status: batchRows.length ? 'success' : 'empty', started_at: new Date(syncStartTime).toISOString(),
        metadata,
      });
    };
    const storedCpnuMatch = (row: { hash_fingerprint?: string | null }, act: ActuacionRaw) =>
      preserveTutelaSummary && storedTutelaCpnuMatch(row, act, normalizeRadicado(workItem.radicado || ''));

    // Handle empty actuaciones — settled empty, but NOT an error.
    // Provider responded correctly but returned zero records.
    // BUG FIX 2.2: This is expected for newly filed cases. Treat as ok=true with status 'empty'.
    // This is non-transient (no retry needed) and non-404 (no demonitor).
    if (fetchResult.actuaciones.length === 0) {
      const incompleteEmpty = fetchResult.sourceReadComplete === false || result.provider_attempts.some(a => ['error', 'timeout', 'not_found', 'restricted', 'skipped'].includes(a.status));
      result.ok = !incompleteEmpty;
      result.partial = incompleteEmpty;
      result.code = incompleteEmpty ? 'PARTIAL_SOURCE' : 'PROVIDER_EMPTY_RESULT';
      result.warnings.push(incompleteEmpty
        ? 'La consulta quedó parcial; las fuentes no devolvieron actuaciones verificadas.'
        : 'La consulta finalizó sin actuaciones reportadas por la fuente.');
      
      // Fetch current consecutive_failures for increment
      const { data: currentItemEmpty } = await supabase
        .from('work_items')
        .select('consecutive_failures')
        .eq('id', work_item_id)
        .single();
      
      const { error: emptyUpdateError } = preserveTutelaSummary ? { error: null } : await supabase
        .from('work_items')
        .update({
          ...emptyReadPersistence(incompleteEmpty, currentItemEmpty?.consecutive_failures),
          last_crawled_at: new Date().toISOString(),
          last_checked_at: new Date().toISOString(),
          provider_reachable: true,
        })
        .eq('id', work_item_id);
      if (emptyUpdateError) throw emptyUpdateError;
      if (!incompleteEmpty) {
        if (!preserveTutelaSummary) {
          await recordEmptyInitialCompletion(supabase, work_item_id, fetchResult.sourceObservedAt);
          await sealReadOutcome(supabase, work_item_id, fetchResult, result.provider_attempts, false, true);
        }
        result.source_complete = true;
        if (preserveTutelaSummary) await recordStoredCpnu(fetchResult);
      }
      
      // Log trace for forensics
      await logTrace(supabase, {
        trace_id: traceId,
        work_item_id,
        organization_id: workItem.organization_id,
        workflow_type: workItem.workflow_type,
        step: 'SYNC_EMPTY',
        provider: fetchResult.provider,
        http_status: fetchResult.httpStatus || 200,
        latency_ms: fetchResult.latencyMs || null,
        success: !incompleteEmpty,
        error_code: result.code,
        message: `Provider ${fetchResult.provider} returned valid response with 0 actuaciones`,
        meta: { radicado_preview: workItem.radicado?.slice(0, 10) + '...' },
      });
      
      result.trace_id = traceId;
      return jsonResponse(result);
    }

    // ============= INGEST ACTUACIONES WITH DEDUPLICATION =============
    // FIX: Calculate latestDate from ALL fetched data, not just inserted rows
    // This ensures latest_event_date reflects the provider's actual newest event
    let latestDate: string | null = null;
    const attemptedFingerprints: string[] = []; // Track fingerprints for post-insert verification

    // ── Iteration 12: persistence truth ledger ──
    // Every parsed row must land in exactly one bucket. Rows that a guard trigger
    // rejects, or that collide with a structural dedupe index, used to vanish from
    // every counter (the RPC swallowed them into `errors`), which produced phantom
    // PERSIST_MISMATCH runs and "0 novedades" reports while data was actually fine.
    const persistLedger: FailureLedger = {
      parsed: 0,
      inserted: 0,
      updated: 0,
      skippedDuplicate: 0,
      skippedStructural: 0,
      rejected: 0,
      errored: 0,
      outcomes: [] as Array<Record<string, unknown>>,
    };
    failureLedger = persistLedger;
    failureOrganizationId = workItem.organization_id;
    failurePhase = 'LOAD_IDENTITY_CANDIDATES';

    // ============= SEMANTIC DEDUP: Load existing (date+description) pairs ONCE =============
    // This prevents SAMAI duplicates where the same court event produces slightly different
    // annotation text across scraping runs, resulting in different fingerprints.
    // ITER70 rev.3 — complete paginated read; any error aborts the sync
    // explicitly (identity resolution must never run on a partial set).
    const existingActsForDedup: any[] = delta?await readCandidates(supabase,workItem,delta):
      await loadAllActiveActIdentities(supabase, work_item_id);
    // Map keyed by semantic tuple so we can UPDATE existing rows when the
    // provider now delivers a longer/better anotacion than what we stored.
    const existingSemanticMap = new Map<string, {
      id: string;
      raw_data: Record<string, unknown> | null;
      description: string | null;
      hash_fingerprint: string | null;
      source: string | null;
      documentos: unknown;
      documentos_observados_en: string | null;
    }>();
    for (const a of existingActsForDedup || []) {
      const descOnly = (a.description || '').split(' - ')[0].toUpperCase().trim();
      const fechaReg = (a as any).fecha_registro_source || '';
      // ITER59 — the stream is part of the semantic key: the same title on the
      // same day at the origin court and at the superior are two facts.
      const recurso = (a as any).recurso_consecutivo || '00';
      const key = `${a.act_date || ''}|${descOnly}|${fechaReg}|${recurso}`;
      // Prefer the row that already has an anotacion so we don't overwrite it later.
      const prev = existingSemanticMap.get(key);
      const currAnot = String(((a as any).raw_data?.anotacion) || '');
      const prevAnot = prev ? String((prev.raw_data as any)?.anotacion || '') : '';
      if (!prev || currAnot.length > prevAnot.length) {
        existingSemanticMap.set(key, {
          id: (a as any).id,
          raw_data: (a as any).raw_data ?? null,
          description: a.description,
          hash_fingerprint: (a as any).hash_fingerprint ?? null,
          source: (a as any).source ?? null,
          documentos: (a as any).documentos ?? null,
          documentos_observados_en: (a as any).documentos_observados_en ?? null,
        });
      }
    }
    const existingSemanticSet = new Set(existingSemanticMap.keys());
    console.log(`[sync-by-work-item] Loaded ${existingSemanticSet.size} existing (date+desc+fechaReg) tuples for semantic dedup`);

    // ITER70 rev.2 — every stored act is an identity candidate (v1 prefix or
    // semantic key); resolution happens in _shared/actOriginIdentity.ts.
    const knownActRows: CandidateRow[] = (existingActsForDedup || []).map((a: any) => toActIdentityCandidate(a));

    const failedEnrichmentIds = new Set<string>();
    const hearingReviews: HearingReview[] = [];
    let verifiedHearingRowsPromise: Promise<VerifiedHearingEvidence[]> | undefined;

    // Called only with a confirmed persisted row.
    const applyPersistedHearing = async (persisted: any): Promise<void> => {
        // ============= AUTO-EXTRACT HEARINGS FROM ACT =============
        // Errors remain visible in the sync result. Upsert into the
        // CANONICAL work_item_hearings table (what the UI reads via
        // useWorkItemHearingsV2). The legacy `hearings` table is deprecated.
        try {
          const { extractHearingsFromAct, isSuspensionAct } = await import("../_shared/hearingExtractor.ts");
          const candidates = extractHearingsFromAct({
            act_type: persisted.raw_data?.actuacion || persisted.description?.split(' - ')[0] || null,
            description: String(persisted.raw_data?.anotacion || persisted.description || ''),
          });
          for (const candidate of candidates) {
            if (candidate.time_inferred) {
              verifiedHearingRowsPromise ??= (async () => {
                const { data, error } = await supabase.from('work_item_hearings')
                  .select('source_act_id,scheduled_at,time_inferred')
                  .eq('work_item_id', work_item_id).eq('time_inferred', false);
                if (error) throw new Error(error.message);
                return (data ?? []) as VerifiedHearingEvidence[];
              })();
              if (hearingAlreadyResolved(await verifiedHearingRowsPromise, persisted.id, candidate.local_date)) continue;
              const review: HearingReview = { reason:'HEARING_TIME_UNVERIFIED', source_act_id:persisted.id, candidate_date:candidate.local_date };
              hearingReviews.push(review);
              result.errors.push(hearingReviewNote(review));
              continue;
            }
            const isFuture = new Date(candidate.starts_at_iso) > new Date();
            const discovery = isFuture ? 'NOVEDAD' : 'HISTORICO_DETECTADO';
            // work_item_hearings.status enum: planned|scheduled|held|postponed|cancelled
            // A past scheduled date does not prove celebration. Nor does a new
            // future session identify an older hearing to cancel or postpone.
            const status = isFuture && !candidate.time_inferred ? 'scheduled' : 'planned';
            const { data: existingH, error: lookupError } = await supabase
              .from('work_item_hearings')
              .select('id')
              .eq('work_item_id', work_item_id)
              .eq('scheduled_at', candidate.starts_at_iso)
              .maybeSingle();
            if (lookupError) throw new Error(lookupError.message);
            if (!existingH) {
              const { error: insertError } = await supabase.from('work_item_hearings').insert({
                organization_id: workItem.organization_id,
                work_item_id,
                custom_name: candidate.title,
                scheduled_at: candidate.starts_at_iso,
                auto_detected: true,
                status,
                source_act_id: persisted.id,
                extraction_method: 'act_regex_v2',
                time_inferred: candidate.time_inferred,
                discovery_type: discovery,
              });
              if (insertError) throw new Error(insertError.message);

            }
          }
          if (!candidates.length && isSuspensionAct(persisted.description, String(persisted.raw_data?.anotacion || ''))) {
            const review: HearingReview = { reason:'HEARING_SUSPENSION_TARGET_UNVERIFIED', source_act_id:persisted.id };
            hearingReviews.push(review);
            result.errors.push(hearingReviewNote(review));
          }
        } catch (hErr) {
          result.errors.push(`Persisted act hearing effect failed: ${(hErr as Error).message}`);
        }

    };

    for (const act of fetchResult.actuaciones) {
      failurePhase = 'ACT_PERSISTENCE';
      if (act.indice_posicional) {
        const reason = 'CPNU_ACT_ID_MISSING';
        persistLedger.parsed++;
        persistLedger.errored++;
        persistLedger.outcomes.push({ bucket: 'ERROR', reason });
        if (!result.errors.includes(reason)) result.errors.push(reason);
        continue;
      }
      const actDate = parseColombianDate(act.fecha);
      
      // IMPORTANT: Track latest date from ALL fetched actuaciones (for metadata update)
      // This happens BEFORE deduplication so we report the true latest event date
      if (actDate && occurredByToday(actDate) && (!latestDate || actDate > latestDate)) {
        latestDate = actDate;
      }

      // ── RECOVERY: lift anotacion from the passthrough raw feed item when
      //    the strict normalizer alias list missed it (defensive fallback). ──
      if (!act.anotacion || !String(act.anotacion).trim()) {
        const rd = (act as any).raw_data as Record<string, unknown> | undefined;
        if (rd && typeof rd === 'object') {
          const candidate = (
            (rd as any).anotacion ??
            (rd as any).anotacion_completa ??
            (rd as any).detalle ??
            (rd as any).descripcion ??
            (rd as any)['Anotación'] ??
            (rd as any)['Anotacion'] ??
            (rd as any)['Docum. a notif.'] ??
            (rd as any).docum_a_notif ??
            ''
          );
          const lifted = typeof candidate === 'string' ? candidate.trim() : String(candidate ?? '').trim();
          if (lifted) {
            (act as any).anotacion = lifted;
            console.log(`[sync-by-work-item] 🔧 SAMAI anotacion recovered from raw_data (${lifted.length} chars)`);
          }
        }
      }

      // Include indice in fingerprint to prevent collisions for same-day actuaciones
      // FIX 1.2: Include provider source in fingerprint to prevent cross-provider collisions
      // For consolidated TUTELA records, use the actual source of the "best" record
      const actSourceForFingerprint = (act as any)._source || fetchResult.provider;
      // FANOUT/TUTELA: exclude source from fingerprint for cross-provider dedup
      const isFanoutWorkflow = workItem.workflow_type === 'TUTELA';
      const partyHint = (act as any)?.parte
        ?? (act as any)?.raw_data?.parte
        ?? null;
      // ITER59 — which provider stream produced this act. A recurso stream
      // (…01) belongs to the SAME work item but is a distinct fact: the
      // superior's "Fijacion Estado" is not the origin court's.
      const linkage = resolveProviderLinkage(act as any, workItem.radicado ?? null);
      const v1Fingerprint = generateFingerprint(work_item_id, act.fecha, act.actuacion, act.indice, actSourceForFingerprint, isFanoutWorkflow, act.fecha_registro, act.anotacion, act.instancia, partyHint, linkage.consecutivo);
      let fingerprint = v1Fingerprint;

      // ITER70 rev.2 — identity resolution by origin EQUIVALENCE across every
      // row that shares the v1 prefix (v1, v1_o*) or the semantic key. Stored
      // fingerprints are never re-keyed; a versioned one is minted only on
      // INSERT of a genuinely different origin.
      const incomingOrigin = extractActOrigin({ indice: act.indice, anotacion: act.anotacion });
      const fechaRegistroVal = act.fecha_registro || '';
      const semanticKey = `${actDate || ''}|${(act.actuacion || '').toUpperCase().trim()}|${fechaRegistroVal}|${linkage.consecutivo ?? '00'}`;
      const decision = resolveActIdentity({
        v1: v1Fingerprint,
        provider: (act as any)._source || fetchResult.provider,
        semanticKey,
        incoming: incomingOrigin,
        evidence: `${act.actuacion}${act.anotacion ? ' - ' + act.anotacion : ''}`,
        rows: knownActRows,
      });

      const historical=delivery ? assessDeliveryRow(delivery,act,knownActRows,decision,linkage.consecutivo??'00') : null;
      if(delta){
        const prior=existingActsForDedup.filter(row=>sameNative(row,act,delta!.source));
        if(prior.length>1 || (delta.source==='samai' && prior.length===1 && conflictingFiling(prior[0],act)) ||
          (prior.length && (decision.kind!=='match'||prior[0].id!==decision.row.id)) ||
          (decision.kind==='match' && !prior.length)){
          persistLedger.parsed++;persistLedger.rejected++;result.errors.push('DELTA_NATIVE_IDENTITY_REVIEW');
          continue;
        }
      }
      if (historical && historical.kind!=='insert') {
        persistLedger.parsed++;
        if (historical.kind==='existing') {
          result.skipped_count++;
          persistLedger.skippedDuplicate++;
          persistLedger.outcomes.push({bucket:'SKIPPED_DUPLICATE',reason:historical.entry.outcome});
        } else {
          persistLedger.rejected++;
          persistLedger.outcomes.push({bucket:'REJECTED',reason:historical.entry.outcome});
        }
        // No enrichment, stage, hearing or notification replay for old rows.
        continue;
      }

      if (decision.kind === 'match') {
        try {
          const persisted = await enrichPersistedAct(supabase, work_item_id, decision.row.id, {
            ...act,
            actuacion: act.actuacion,
            anotacion: act.anotacion ?? null,
            anexos: act.anexos,
            indice: act.indice,
            _idProceso: originProcessId(act),
            _stored_fingerprint:decision.row.hash_fingerprint,
            documentos: normalizeActDocumentos((act as any).documentos),
          }, { provider: (act as any)._source || fetchResult.provider, repair: HISTORICAL_REPAIR_SCOPE });
          Object.assign(decision.row, compactActIdentityRow(persisted));
          result.skipped_count++;
          persistLedger.parsed++;
          persistLedger.skippedDuplicate++;
          persistLedger.outcomes.push({ bucket: 'SKIPPED_DUPLICATE', fingerprint: persisted.hash_fingerprint, reason: 'existing origin confirmed after enrichment' });
          await applyPersistedHearing(persisted);
          if (batchClaim || delta || storedCpnuMatch(persisted, act)) batchRows.push({ id: persisted.id, fingerprint: persisted.hash_fingerprint });
        } catch (error) {
          failedEnrichmentIds.add(decision.row.id);
          persistLedger.parsed++;
          persistLedger.errored++;
          persistLedger.outcomes.push({ bucket: 'ERROR', fingerprint: decision.row.hash_fingerprint, reason: (error as Error).message });
          result.errors.push(`Act enrichment failed: ${(error as Error).message}`);
          if (error instanceof ActLoadError && error.sqlState === '57014') {
            result.code = 'PERSISTENCE_FAILED';
            // The cancelled statement was rolled back. Stop before any more
            // writes, and preserve both completed rows and the unprocessed tail.
            result.persistence_summary = {
              parsed: persistLedger.parsed, inserted: persistLedger.inserted, updated: persistLedger.updated,
              skipped_duplicate: persistLedger.skippedDuplicate, skipped_structural: persistLedger.skippedStructural,
              rejected: persistLedger.rejected, errored: persistLedger.errored,
              unaccounted: persistLedger.parsed - persistLedger.inserted - persistLedger.updated
                - persistLedger.skippedDuplicate - persistLedger.skippedStructural - persistLedger.rejected - persistLedger.errored,
              not_processed: fetchResult.actuaciones.length - persistLedger.parsed,
            };
            throw error;
          }
          if (error instanceof ActLoadError && error.persistenceUnknown) {
            result.persistence_unknown ??= [];
            result.persistence_unknown.push({ fingerprint: decision.row.hash_fingerprint, reason: error.message });
            result.code = 'PERSISTENCE_UNKNOWN';
            // The gateway may have lost the response after a committed write.
            // Reload all candidates in the next run before processing another act.
            throw error;
          }
        }
        continue;
      }

      fingerprint = decision.fingerprint;
      if (decision.reason === 'origin_conflict') {
        console.log(`[sync-by-work-item] ORIGIN CONFLICT "${act.actuacion}" ${actDate}: ${incomingOrigin.key} is a distinct act → ${fingerprint}`);
      }

      // Build description from actuacion + anotacion
      const description = `${act.actuacion}${act.anotacion ? ' - ' + act.anotacion : ''}`;
      const eventSummary = description.slice(0, 500);
      
      // BUG FIX: Insert into 'work_item_acts' (canonical table) instead of legacy 'actuaciones'
      // The UI reads from work_item_acts, not actuaciones
      // FIX 2.2: Derive date_confidence from date_source
      const dateSource = actDate ? 'api_explicit' : 'inferred_sync';
      const dateConfidenceMap: Record<string, string> = {
        api_explicit: 'high',
        parsed_filename: 'medium',
        parsed_annotation: 'medium',
        parsed_title: 'medium',
        inferred_sync: 'low',
      };
      const dateConfidence = dateConfidenceMap[dateSource] || 'low';

      // FIX 2.3: Set raw_schema_version for future data migrations
      // For consolidated multi-source records, use the actual source of the "best" actuacion
      const actSource = (act as any)._source || fetchResult.provider;
      const rawSchemaVersion = actSource === 'cpnu' ? 'cpnu_v2' : 
                                actSource === 'samai' ? 'samai_2026_02' : 
                                `${actSource}_v1`;

      // Build raw_data with cross-provider enrichment (TUTELA smart consolidation)
      const rawDataPayload: Record<string, unknown> = {
        actuacion: act.actuacion,
        anotacion: act.anotacion,
        fecha_registro: act.fecha_registro,
        estado: act.estado,
        anexos: act.anexos,
        indice: act.indice,
        documentos: act.documentos,
        anexos_observacion: act.anexos_observacion,
        instancia: act.instancia,
        fecha_inicia_termino: act.fecha_inicia_termino,
        fecha_finaliza_termino: act.fecha_finaliza_termino,
        // ITER70 — origin identity + explicit per-act attachment inventory.
        origen_clave: incomingOrigin.key,
        origen_indice: incomingOrigin.indice,
        origen_solicitud: incomingOrigin.solicitud,
        origen_radicada_en: incomingOrigin.radicada_en,
        // Provider process provenance (CPNU idProceso) — kept verbatim when sent.
        _idProceso: originProcessId(act),
        anexos_inventario: buildAnexosInventario({
          anexos: act.anexos,
          anotacion: act.anotacion,
          documentos: normalizeActDocumentos((act as any).documentos),
        }),
      };
      if(batchClaim && (act as any).raw_data?.raw_inventory_ref) {
        rawDataPayload.raw_inventory_ref=(act as any).raw_data.raw_inventory_ref;
        rawDataPayload.source_act_id=(act as any).raw_data.source_act_id;
        rawDataPayload.source_row_version=(act as any).raw_data.source_row_version;
      }

      // ITER55 A1 — provider run provenance travels verbatim in raw_data;
      // the BEFORE INSERT trigger derives ingest_run_mode from it and only
      // falls back to the 30-minute window when it is absent.
      {
        const prov = extractRunProvenance(act);
        rawDataPayload.run_type = prov.run_type;
        rawDataPayload.previous_scan_at = prov.previous_scan_at;
        rawDataPayload.provider_observed_at = prov.provider_observed_at;
      }
      
      // Embed cross-provider data if this is a consolidated TUTELA record
      const consolidatedSources = (act as any)._consolidated_sources as string[] | undefined;
      const crossProviderData = (act as any)._cross_provider_data as Record<string, unknown> | undefined;
      if (consolidatedSources && consolidatedSources.length > 1) {
        rawDataPayload._sources = consolidatedSources;
      }
      if (crossProviderData) {
        Object.assign(rawDataPayload, crossProviderData);
      }

      // Determine source_platform from the actual source of the best record.
      // Canonical lowercase labels — legacy uppercase ('CPNU','SAMAI','TUTELAS')
      // was normalized to lowercase across the pipeline (see 2026-07-13 sweep).
      const sourcePlatformMap: Record<string, string> = {
        'cpnu': 'cpnu', 'samai': 'samai', 'tutelas': 'cpnu', 'tutelas-api': 'cpnu',
      };

      // ── Upsert via RPC with explicit sources[] array merge ──
      // Uses ON CONFLICT (work_item_id, hash_fingerprint) DO UPDATE SET sources = array_union(...)
      // This ensures cross-provider provenance is additively preserved.
      const { data: rpcResult, error: insertError } = await supabase.rpc('rpc_upsert_work_item_acts', {
        records: JSON.stringify([{
          owner_id: workItem.owner_id,
          organization_id: workItem.organization_id,
          work_item_id,
          workflow_type: workItem.workflow_type,
          description: description,
          act_date: actDate,
          act_date_raw: act.fecha,
          event_date: actDate,
          event_summary: eventSummary,
          source: actSource,
          source_platform: sourcePlatformMap[actSource] || actSource,
          sources: consolidatedSources && consolidatedSources.length > 1 ? consolidatedSources : [actSource],
          hash_fingerprint: fingerprint,
          scrape_date: delivery ? new Date(Date.parse(delivery.observed)-18000000).toISOString().slice(0,10)
            : new Date().toISOString().split('T')[0],
          // ITER60 — act-level despacho first: a second-instance act is
          // produced by the superior, not by the work item's origin despacho.
          despacho: act.nombre_despacho || linkage.despacho || fetchResult.caseMetadata?.despacho || null,
          date_source: dateSource,
          date_confidence: dateConfidence,
          raw_schema_version: rawSchemaVersion,
          instancia: act.instancia || null,
          source_radicado: linkage.radicacion,
          recurso_consecutivo: linkage.consecutivo ?? '00',
          instancia_grado: linkage.instancia,
          fecha_registro_source: act.fecha_registro || null,
          inicia_termino: act.fecha_inicia_termino || null,
          // ITER60 — CPNU act-level documents (null = not observed, [] = none).
          documentos: normalizeActDocumentos((act as any).documentos),
          documentos_observados_en: resolveDocumentosObservadosEn(
            (act as any).documentos,
            (act as any).documentos_observados_en,
          ),
          raw_data: rawDataPayload,
        }]),
      });

      if (insertError) {
        if (delivery) throw new ActLoadError('SAMAI historical upsert was not acknowledged', true, insertError.code);
        console.error(`[sync-by-work-item] RPC upsert error:`, insertError);
        result.errors.push(`Failed to upsert actuacion: ${insertError.message}`);
        persistLedger.parsed++;
        persistLedger.errored++;
        persistLedger.outcomes.push({
          bucket: 'ERROR',
          title: description,
          fingerprint,
          reason: insertError.message,
        });
      } else {
        const counts = rpcResult as {
          inserted_count: number;
          updated_count: number;
          skipped_count: number;
          parsed_count?: number;
          structural_count?: number;
          rejected_count?: number;
          error_count?: number;
          errors: string[];
          outcomes?: Array<Record<string, unknown>>;
        };

        // Ledger accounting — one bucket per parsed row, no silent drops.
        persistLedger.parsed += counts.parsed_count ?? 1;
        persistLedger.inserted += counts.inserted_count || 0;
        persistLedger.updated += counts.updated_count || 0;
        persistLedger.skippedStructural += counts.structural_count || 0;
        persistLedger.skippedDuplicate +=
          Math.max(0, (counts.skipped_count || 0) - (counts.structural_count || 0));
        persistLedger.rejected += counts.rejected_count || 0;
        persistLedger.errored += counts.error_count || 0;
        if (Array.isArray(counts.outcomes)) {
          persistLedger.outcomes.push(...counts.outcomes);
        }
        if ((counts.rejected_count || 0) > 0 || (counts.error_count || 0) > 0) {
          console.warn(
            `[sync-by-work-item] PERSIST_BUCKET rejected=${counts.rejected_count || 0} error=${counts.error_count || 0} fp=${fingerprint.slice(0, 12)} :: ${(counts.errors || []).join('; ').slice(0, 300)}`,
          );
        }

        // A conflict on idx_acts_dedupe_structural proves an active row with
        // the same canonical structural key already exists (typically a legacy
        // short fingerprint the JS identity pass did not pair). Resolve that
        // exact row read-only; if exactly one matches, account the parsed row
        // as a duplicate of it. Stored fingerprints are never re-keyed.
        let structuralTwinFp: string | null = null;
        if (!((counts.inserted_count || 0) > 0 || (counts.updated_count || 0) > 0) && (counts.error_count || 0) === 1 &&
            (counts.rejected_count || 0) === 0 && Array.isArray(counts.outcomes) &&
            counts.outcomes.length === 1 && String(counts.outcomes[0]?.reason ?? '').includes('idx_acts_dedupe_structural')) {
          const norm = (t: unknown) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          const { data: twins, error: twinErr } = await supabase.from('work_item_acts')
            .select('hash_fingerprint, description').eq('work_item_id', work_item_id).eq('is_archived', false)
            .eq('act_date', actDate);
          // Same canonicalization as the unique index (DB functions).
          const canon = async (t: unknown): Promise<string | null> => {
            const { data: stripped, error: e1 } = await supabase.rpc('canon_strip_title_noise', { p_raw: String(t ?? '') });
            if (e1) return null;
            const { data: n, error: e2 } = await supabase.rpc('canon_normalize_title', { p_raw: stripped });
            return e2 ? null : String(n ?? '');
          };
          const target = await canon(description);
          const matches: any[] = [];
          if (target !== null) {
            for (const r of twins ?? []) {
              if (norm(r.description) === norm(description) || (await canon(r.description)) === target) matches.push(r);
            }
          }
          if (!twinErr && matches.length === 1) {
            structuralTwinFp = matches[0].hash_fingerprint;
            persistLedger.errored -= 1;
            persistLedger.skippedDuplicate += 1;
            persistLedger.outcomes.pop();
            persistLedger.outcomes.push({ bucket: 'SKIPPED_DUPLICATE', fingerprint: structuralTwinFp, reason: 'structural twin of stored act' });
            counts.error_count = 0;
            counts.errors = [];
            counts.outcomes = [{ bucket: 'SKIPPED_DUPLICATE', fingerprint: structuralTwinFp }];
          } else {
            const last = persistLedger.outcomes[persistLedger.outcomes.length - 1];
            if (last) last.reason = `${String(last.reason ?? '')} [twin_check date=${actDate ?? 'null'} candidates=${(twins ?? []).length} matches=${matches.length} err=${twinErr ? 'y' : 'n'}]`;
          }
        } else if ((counts.error_count || 0) > 0 && Array.isArray(counts.outcomes)) {
          const last = persistLedger.outcomes[persistLedger.outcomes.length - 1];
          if (last && String(last.reason ?? '').includes('idx_acts_dedupe_structural')) {
            last.reason = `${String(last.reason)} [twin_check skipped outcomes=${counts.outcomes.length} errors=${counts.error_count}]`;
          }
        }

        // ITER70 rev.3 — intra-batch candidate registered ONLY after a confirmed
        // write, with the REAL row id read back by fingerprint.
        let persistedAct: Awaited<ReturnType<typeof resolvePersistedAct>> = null;
        const confirmedWrite = (counts.inserted_count || 0) > 0 || (counts.updated_count || 0) > 0;
        const claimsDuplicate = Array.isArray(counts.outcomes) && counts.outcomes.some((o) => ['ENRICHED', 'SKIPPED_DUPLICATE'].includes(String(o.bucket)));
        const rowFailed = !confirmedWrite && ((counts.error_count || 0) > 0 || (counts.rejected_count || 0) > 0);
        if (confirmedWrite || claimsDuplicate) {
          try {
            const boundedReadBack = batchClaim && (act as any).raw_data?.raw_inventory_ref
              ? { ...act,anexos:act.anexos,indice:act.indice,fecha:actDate,anotacion:act.anotacion??null,
                  documentos:normalizeActDocumentos((act as any).documentos) } : undefined;
            const persisted = await resolvePersistedAct(supabase, work_item_id, structuralTwinFp ?? fingerprint,
              delivery ? undefined : boundedReadBack);
            if (persisted) {
              persistedAct = persisted;
              knownActRows.push(toActIdentityCandidate(compactActIdentityRow(persisted), semanticKey));
            } else {
              throw new ActLoadError(`Persisted act not found on read-back (fp ${fingerprint.slice(0, 12)}); batch aborted`);
            }
          } catch (rbErr) {
            result.errors.push((rbErr as Error).message);
            result.persistence_unknown ??= [];
            result.persistence_unknown.push({ fingerprint, reason: (rbErr as Error).message });
            result.code = 'PERSISTENCE_UNKNOWN';
            // The write may already be committed. Never resolve the next origin
            // against an incomplete candidate set; the next run reloads all rows.
            throw new ActLoadError(`persistence_unknown: ${(rbErr as Error).message}`);
          }
        }

        if (rowFailed) {
          // Not a success and not a normal duplicate skip.
          result.errors.push(`Act not persisted (fp ${fingerprint.slice(0, 12)}): ${(counts.errors || []).join('; ').slice(0, 300) || 'rejected/error'}`);
        } else if (counts.inserted_count > 0) {
          result.inserted_count++;
          attemptedFingerprints.push(fingerprint);
        } else if (counts.updated_count > 0) {
          // Provenance was merged (sources[] updated) — count as "updated" not "inserted"
          result.skipped_count++;
          console.log(`[sync-by-work-item] ♻️ Provenance merged for existing act (fingerprint: ${fingerprint.slice(0,12)}...)`);
        } else {
          result.skipped_count++;
        }
        if (!rowFailed && counts.errors && counts.errors.length > 0) {
          result.errors.push(...counts.errors);
        }
        // Note: latestDate is now calculated from ALL fetched actuaciones (before insert loop)
        // to ensure we report the true latest event even for deduped records
        
        // A structural skip/rejection is not proof that this request persisted.
        if (!persistedAct) continue;
        if (historical) {
          if (!persistedAct.hash_fingerprint || persistedAct.source!=='samai' || structuralTwinFp ||
              persistedAct.raw_data?.source_act_id!==historical.entry.source_act_id) {
            historical.entry.outcome='PERSISTED_IDENTITY_CONFLICT';
            continue;
          }
          historical.entry.id=persistedAct.id;
          historical.entry.fingerprint=persistedAct.hash_fingerprint;
          historical.entry.outcome=counts.inserted_count>0?'INSERTED':'EXISTING_IDENTITY';
          if (!counts.inserted_count) continue;
        }
        if ((batchClaim || delta || storedCpnuMatch(persistedAct, act)) && persistedAct.hash_fingerprint) {
          batchRows.push({ id: persistedAct.id, fingerprint: persistedAct.hash_fingerprint });
        }
        await applyPersistedHearing(persistedAct);

        // ============= DETECT SIGNIFICANT EVENTS & CREATE ALERTS =============
        const significantEvent = rowFailed ? null : detectSignificantEvent(act.actuacion, act.anotacion || '');
        if (significantEvent) {
          // Use the event type in the fingerprint (not the whole object)
          const alertFingerprint = `alert_${work_item_id.slice(0, 8)}_${significantEvent.type}_${actDate || 'no-date'}`;
          
          // Check for existing alert with same fingerprint
          const { data: existingAlert } = await supabase
            .from('alert_instances')
            .select('id')
            .eq('entity_id', work_item_id)
            .eq('fingerprint', alertFingerprint)
            .maybeSingle();
          
          if (!existingAlert) {
            const { error: alertError } = await supabase
              .from('alert_instances')
              .insert({
                owner_id: workItem.owner_id,
                organization_id: workItem.organization_id,
                entity_id: work_item_id,
                entity_type: 'WORK_ITEM',
                severity: significantEvent.severity,
                title: significantEvent.title,
                message: `${act.actuacion}${act.anotacion ? ' - ' + act.anotacion : ''}`.slice(0, 500),
                status: 'PENDING', // Must be: PENDING, SENT, ACKNOWLEDGED, RESOLVED, CANCELLED, DISMISSED
                // NULL-GUARD FIX: must set canonical alert_type so the email
                // dispatcher (filters on ACTUACION_NUEVA / ESTADO_NUEVO etc.)
                // can pick this row up. Without it, the alert is silently
                // skipped. See _shared/alertTypeConstants.ts.
                alert_type: 'ACTUACION_NUEVA',
                alert_source: fetchResult.provider || 'unknown',
                fingerprint: alertFingerprint,
                payload: {
                  event_type: significantEvent.type,
                  cautelar_classification: classifyCautelarEvent(act.actuacion, act.anotacion || ''),
                  event_date: actDate,
                  provider: fetchResult.provider,
                },
              });
            
            if (alertError) {
              console.warn(`[sync-by-work-item] Failed to create alert for ${significantEvent.type}:`, alertError.message);
            } else {
              console.log(`[sync-by-work-item] Created alert for ${significantEvent.type}`);
            }
          }
        }

        // ============= STAGE INFERENCE (with daily rate limiting) =============
        // CRITICAL: Never auto-apply stages. All suggestions require explicit user approval.
        
        // Check if inference is enabled for this work item
        if (batchClaim || workItem.stage_inference_enabled === false) {
          console.log(`[sync-by-work-item] Stage inference disabled for work item ${work_item_id}`);
        } else {
          // Check daily rate limit (once per work item per day)
          const { data: rateLimitCheck } = await supabase
            .rpc('check_inference_rate_limit', { 
              p_work_item_id: work_item_id,
              p_timezone: 'America/Bogota'
            });
          
          const canRunInference = rateLimitCheck?.can_run === true;
          
          if (!canRunInference) {
            console.log(`[sync-by-work-item] Inference rate limit reached for work item ${work_item_id} (last run: ${rateLimitCheck?.last_run_date})`);
          } else {
            const stageSuggestion = inferStageFromActuacion(
              workItem.workflow_type,
              act.actuacion,
              act.anotacion || ''
            );
            
            if (stageSuggestion && stageSuggestion.confidence >= 0.7) {
              // ITER19 B1–B4: the DB is the single gate. `upsert_standing_stage_suggestion`
              // applies the monotonic guard, the no-op guard and latest-event-wins, and
              // returns NULL when the suggestion is suppressed. Never auto-applied.
              const eventDate = (act.fechaActuacion || act.fecha_actuacion || act.fecha || null) as string | null;
              const eventText = `${act.actuacion ?? ''} ${act.anotacion ?? ''}`.trim();
              const suggestionFingerprint = `stage_${work_item_id.slice(0, 8)}_${stageSuggestion.suggestedStage}_${(eventDate ?? new Date().toISOString()).slice(0, 10)}`;

              const { data: suggestionId, error: suggestionError } = await supabase.rpc(
                'upsert_standing_stage_suggestion',
                {
                  p_work_item_id: work_item_id,
                  p_suggested_stage: stageSuggestion.suggestedStage,
                  p_confidence: stageSuggestion.confidence,
                  p_reason: stageSuggestion.reason,
                  p_source_type: 'ACTUACION',
                  p_event_fingerprint: suggestionFingerprint,
                  p_event_date: eventDate ? String(eventDate).slice(0, 10) : null,
                  p_event_text: eventText || null,
                },
              );

              if (suggestionError) {
                console.warn(`[sync-by-work-item] Failed to create stage suggestion:`, suggestionError.message);
              } else if (!suggestionId) {
                console.log(`[sync-by-work-item] Stage suggestion suppressed by guard (${stageSuggestion.suggestedStage})`);
              } else {
                console.log(`[sync-by-work-item] Standing PENDING stage suggestion: ${stageSuggestion.suggestedStage} (confidence: ${stageSuggestion.confidence}) - requires user approval`);
                await supabase.rpc('record_inference_run', {
                  p_work_item_id: work_item_id,
                  p_timezone: 'America/Bogota',
                });
              }
            }
          }
        }
      }
    }

    result.latest_event_date = latestDate;

    if (delivery) {
      const receipt=await finishDelivery(supabase,work_item_id,delivery,result.inserted_count,traceId,result.errors,hearingReviews);
      return jsonResponse(receipt, receipt.ok ? 200 : 409);
    }
    if(delta){
      const hearingOnly=exclusivelyHearingReview(result.errors,hearingReviews);
      const confirmed=(!result.errors.length||hearingOnly)&&persistenceIsComplete(persistLedger)&&
        await acknowledgeChanges(supabase,workItem,delta,batchRows);
      if(!confirmed)return jsonResponse({...result,ok:false,partial:true,source_complete:false,
        persistencia_completa:false,code:'DELTA_PERSISTENCE_UNCONFIRMED'},200);
      if(hearingOnly){
        const delivered=!delta.pending && (workItem.workflow_type!=='TUTELA'||unionConfirmed) &&
          delta.page.next===delta.page.head;
        result.hearing_document_review={count:hearingReviews.length,references:hearingReviews.slice(0,25),
          only_unresolved_effect:delivered};
        if(delivered)return jsonResponse({...result,ok:false,partial:true,source_complete:true,
          persistencia_completa:true,source_query_attempted:false,code:'POST_INGEST_EFFECTS_PENDING',
          source_run_id:delta.run,delta_revision:delta.page.head,changed_rows:batchRows.length},200);
      }
      if(workItem.workflow_type==='TUTELA'&&!unionConfirmed)await recordTutelaSource(delta,batchRows.length);
      if(delta.pending || (workItem.workflow_type==='TUTELA'&&!unionConfirmed) || delta.page.next!==delta.page.head) return jsonResponse({...result,ok:false,partial:true,
        source_complete:false,persistencia_completa:false,result_code:'PENDING_UPSTREAM',
        code:workItem.workflow_type==='TUTELA'?'TUTELA_UNION_PENDING':delta.pending?'DELTA_BASELINE_UNVERIFIED':'DELTA_MORE_CHANGES',
        source_query_attempted:false,delta_revision:delta.page.next,delta_page_persisted:true,
        source_run_id:delta.run,changed_rows:batchRows.length},200);
      await sealReadOutcome(supabase,work_item_id,unionObserved?
        {...fetchResult,sourceObservedAt:unionObserved}:fetchResult,result.provider_attempts,false,true);
      return jsonResponse({...result,ok:true,source_complete:true,persistencia_completa:true,
        result_code:'SUCCESS_WITH_DATA',code:'DELTA_CONFIRMED',source_query_attempted:false,
        providers_confirmed:unionConfirmed?['cpnu','samai']:[delta.source],
        delta_revision:delta.page.head,source_run_id:delta.run,changed_rows:batchRows.length},200);
    }
    if (batchClaim) {
      const ids = batchRows.map(row => row.id);
      const complete = persistenceIsComplete(persistLedger) && ids.length === fetchResult.actuaciones.length &&
        new Set(ids).size === ids.length;
      const { data: persisted, error: readError } = await supabase.from('work_item_acts').select('id,hash_fingerprint')
        .eq('work_item_id', work_item_id).eq('is_archived', false).in('id', ids);
      const byId = new Map((persisted ?? []).map((row: {id: string; hash_fingerprint: string}) => [row.id, row.hash_fingerprint]));
      const verified = complete && !readError && batchRows.every(row => byId.get(row.id) === row.fingerprint);
      const effectsOnly=hearingReviews.length>0 && exclusivelyHearingReview(result.errors,hearingReviews);
      const ok = verified && (result.errors.length === 0 || effectsOnly);
      const receipt = { ok, verified, batch_count: fetchResult.actuaciones.length, inserted: result.inserted_count,
        skipped: result.skipped_count, observed: fetchResult.sourceObservedAt, trace: traceId, refs: batchRows,
        errors:effectsOnly?[]:result.errors,effect_errors:effectsOnly?result.errors:[],hearing_reviews:hearingReviews };
      const checkpoint = { ...batchClaim.value, state: ok ? 'done' : 'failed', receipt:{...receipt,
        native_refs:batchClaim.value.native_refs??null,inventory_refs:batchClaim.value.inventory_refs??null} };
      if (ok) delete (checkpoint as Record<string, unknown>).rows;
      const { data: finished, error: finishError } = await supabase.from('cron_state')
        .update({ value: checkpoint, updated_at: new Date().toISOString() })
        .eq('key', batchClaim.key).eq('value->>lease', batchClaim.lease).select('key').maybeSingle();
      if (finishError || !finished) return errorResponse('PERSISTENCE_UNKNOWN', 'El recibo del lote no quedó confirmado.', 503, traceId);
      if (ok && Number(batchClaim.value.page)===Number(batchClaim.value.pages)-1 && Object.prototype.hasOwnProperty.call(batchClaim.value,'cycle_token')) {
        const {data:finalized,error:finalError}=await supabase.rpc('finalize_samai_stored_recovery',{
          _work_item_id:work_item_id,_run:batchClaim.value.run,_cycle_token:batchClaim.value.cycle_token,
        });
        if (finalError || !finalized) return errorResponse('SAMAI_RECOVERY_NOT_FINALIZED',
          'El último lote está guardado; falta acreditar la finalización global.',409,traceId);
        return jsonResponse({...finalized,batch_count:receipt.batch_count});
      }
      if(ok && implicitSamaiBatch) return jsonResponse({ok:false,pending_upstream:true,code:'SAMAI_STORED_BATCH_PENDING',
        provider_used:'samai',source_complete:true,persistencia_completa:false,source_observed_at:fetchResult.sourceObservedAt,
        source_query_attempted:false,samai_batch_recovery:{run:batchClaim.value.run,prepared_at:batchClaim.value.prepared_at,
          verified_pages:Number(batchClaim.value.page)+1,expected_pages:batchClaim.value.pages}});
      return jsonResponse({ ok, batch_count: receipt.batch_count, inserted_count: receipt.inserted,
        skipped_count: receipt.skipped, verified, trace_id: traceId, source_query_attempted: false, errors: receipt.errors }, ok ? 200 : 409);
    }

    // ============= HEARING BACKFILL PASS OVER work_item_acts =============
    // The extractor above runs per fetched act, but when the upstream provider
    // is degraded (returns 0 acts) or the hearing act was persisted before the
    // extractor was integrated, hearings can be missing from work_item_hearings.
    // Run one idempotent sweep over already-persisted acts for this WI so the
    // canonical hearings table converges regardless of provider health.
    try {
      const { extractHearingsFromAct: _bfExtract } = await import("../_shared/hearingExtractor.ts");
      const { data: _dbActs, error: _readError } = await supabase
        .from('work_item_acts')
        .select('id, act_type, description, raw_data')
        .eq('work_item_id', work_item_id)
        .or('act_type.ilike.%audiencia%,act_type.ilike.%diligencia%,description.ilike.%audiencia%,description.ilike.%fija fecha%,description.ilike.%señala fecha%,description.ilike.%senala fecha%')
        .limit(500);
      if (_readError) throw new Error(_readError.message);
      let _bfInserted = 0;
      for (const _a of (_dbActs || [])) {
        if (failedEnrichmentIds.has(_a.id)) continue;
        const _raw = _a.raw_data as Record<string, unknown> | null;
        for (const _c of _bfExtract({ act_type: _a.act_type || null, description: `${_a.description || ''} ${String(_raw?.anotacion || '')}` })) {
        if (_c.time_inferred) continue;
        const { data: _exists, error: _lookupError } = await supabase
          .from('work_item_hearings')
          .select('id')
          .eq('work_item_id', work_item_id)
          .eq('scheduled_at', _c.starts_at_iso)
          .maybeSingle();
        if (_lookupError) throw new Error(_lookupError.message);
        if (_exists) continue;
        const _isFut = new Date(_c.starts_at_iso) > new Date();
        const { error: _insertError } = await supabase.from('work_item_hearings').insert({
          organization_id: workItem.organization_id,
          work_item_id,
          custom_name: _c.title,
          scheduled_at: _c.starts_at_iso,
          auto_detected: true,
          status: _isFut && !_c.time_inferred ? 'scheduled' : 'planned',
          source_act_id: _a.id,
          extraction_method: 'act_regex_v2',
          time_inferred: _c.time_inferred,
          discovery_type: _isFut ? 'NOVEDAD' : 'HISTORICO_DETECTADO',
        });
        if (_insertError) throw new Error(_insertError.message);
        _bfInserted++;
        }
      }
      if (_bfInserted > 0) {
        console.log(`[sync-by-work-item] 🎯 Hearing backfill sweep inserted ${_bfInserted} hearing(s) from work_item_acts for WI ${work_item_id}`);
      }
    } catch (_bfErr) {
      result.errors.push(`Hearing backfill failed: ${(_bfErr as Error).message}`);
      console.warn('[sync-by-work-item] hearing backfill sweep error:', (_bfErr as Error).message);
    }

    // ============= UPDATE WORK ITEM METADATA =============
    failurePhase = 'POST_INGEST_EFFECTS';
    // Strategy: ALWAYS UPDATE work_item with latest provider data (overwrite)
    // This ensures metadata stays fresh on each sync
    // ── Layer 2A: Sync Integrity Check ──
    // Build provider results map for integrity validation
    const integrityProviderResults: Record<string, { called: boolean; statusCode: number; recordsReceived: number; recordsUpserted: number; status: string; error?: string }> = {};
    for (const attempt of result.provider_attempts) {
      integrityProviderResults[attempt.provider] = {
        called: true,
        statusCode: attempt.status === 'success' ? 200 : (attempt.status === 'timeout' ? 0 : 500),
        recordsReceived: attempt.actuacionesCount || 0,
        recordsUpserted: result.inserted_count, // approximation for primary provider
        status: attempt.status === 'success' ? 'SUCCESS' : (attempt.status === 'empty' ? 'EMPTY' : (attempt.status === 'timeout' ? 'TIMEOUT' : 'ERROR')),
        error: attempt.message || undefined,
      };
    }

    // Validate sync integrity before setting last_synced_at
    const anyProviderSucceeded = result.provider_attempts.some(a => a.status === 'success' || a.status === 'empty');
    const allProvidersFailed = result.provider_attempts.length > 0 && result.provider_attempts.every(a => a.status === 'error' || a.status === 'timeout');
    const anyProviderIncomplete = fetchResult.sourceReadComplete === false || result.provider_attempts.some(a => ['error', 'timeout', 'not_found', 'restricted', 'skipped'].includes(a.status));

    const persistenceFailed = !persistenceIsComplete(persistLedger);
    if (persistenceFailed) {
      result.code = 'PERSISTENCE_FAILED';
      // Sanitized trace: counts and non-persisted buckets only (no payloads).
      (result as any).persistence_summary = {
        parsed: persistLedger.parsed, inserted: persistLedger.inserted, updated: persistLedger.updated,
        skipped_duplicate: persistLedger.skippedDuplicate, skipped_structural: persistLedger.skippedStructural,
        rejected: persistLedger.rejected, errored: persistLedger.errored,
        unaccounted: persistLedger.parsed - persistLedger.inserted - persistLedger.updated - persistLedger.skippedDuplicate
          - persistLedger.skippedStructural - persistLedger.rejected - persistLedger.errored,
        outcomes: persistLedger.outcomes
          .filter((o) => !['INSERTED', 'UPDATED', 'SKIPPED_DUPLICATE'].includes(String(o.bucket ?? '').toUpperCase()))
          .slice(0, 12)
          .map((o) => ({ bucket: o.bucket ?? null, fingerprint: o.fingerprint ?? null, reason: String(o.reason ?? '').slice(0, 240) })),
      };
    }
    // A CPNU snapshot flagged stale by the freshness gate whose live re-read was
    // deferred is NOT evidence of an up-to-date expediente: it must never be
    // stamped as SUCCESS nor advance last_synced_at (silent-failure guard).
    const staleSnapshotDeferred = result.cpnu_buscar_deferred === true && !result.cpnu_buscar_used;
    const syncOk = anyProviderSucceeded && !allProvidersFailed && !anyProviderIncomplete && !persistenceFailed && !staleSnapshotDeferred;
    if (!syncOk && anyProviderSucceeded) {
      result.partial = true;
      result.code ||= staleSnapshotDeferred ? 'CPNU_SNAPSHOT_STALE_DEFERRED' : 'PARTIAL_SOURCE';
    }
    const nowIso = new Date().toISOString();

    if (!syncOk) {
      console.warn(`[SYNC_INTEGRITY_FAIL] ${staleSnapshotDeferred ? 'CPNU_SNAPSHOT_STALE_DEFERRED' : (result.code || 'ALL_PROVIDERS_FAILED')} for work_item ${work_item_id}. last_synced_at will NOT advance.`, {
        providers: result.provider_attempts.map(a => ({ provider: a.provider, status: a.status })),
        correlationId: traceId,
      });
    }

    const updatePayload: Record<string, unknown> = {
      scrape_status: allProvidersFailed ? 'FAILED' : ((result.errors.length > 0 || staleSnapshotDeferred || persistenceFailed || anyProviderIncomplete) ? 'PARTIAL_SUCCESS' : 'IN_PROGRESS'),
      last_crawled_at: nowIso,
      last_checked_at: nowIso,
      last_attempted_sync_at: nowIso, // ALWAYS update attempt timestamp
      // CRITICAL INVARIANT: last_synced_at only advances on actual success
      // The feed's count is not an inventory count when a CPNU row lacks identity.
      ...(!fetchResult.actuaciones.some(act => act.indice_posicional)
        ? { total_actuaciones: fetchResult.actuaciones.length } : {}),
      scrape_provider: fetchResult.provider,
      // Reset failure counters only on success
      ...(syncOk ? {
        consecutive_404_count: 0,
        consecutive_failures: 0,
        last_error_code: null,
        provider_reachable: true,
      } : staleSnapshotDeferred ? {
        provider_reachable: true,
        last_error_code: 'CPNU_SNAPSHOT_STALE_DEFERRED',
      } : {
        provider_reachable: anyProviderSucceeded,
        last_error_code: result.code || 'ALL_PROVIDERS_FAILED',
      }),
    };

    if (latestDate) {
      updatePayload.last_action_date = latestDate;
    }

    // Update expediente_url if returned and not already set
    if (fetchResult.expedienteUrl && !workItem.expediente_url) {
      updatePayload.expediente_url = fetchResult.expedienteUrl;
    }

    // ============= EXTRACT SUJETOS PROCESALES (demandantes/demandados) =============
    // Uses canonicalizeRole from shared partyNormalization module
    if (fetchResult.sujetos && fetchResult.sujetos.length > 0) {
      const demandantes = fetchResult.sujetos
        .filter(s => canonicalizeRole(s.tipo) === 'DEMANDANTE')
        .map(s => s.nombre)
        .filter(Boolean)
        .join(' | ');
      
      const demandados = fetchResult.sujetos
        .filter(s => canonicalizeRole(s.tipo) === 'DEMANDADO')
        .map(s => s.nombre)
        .filter(Boolean)
        .join(' | ');
      
      const ministerioPublico = fetchResult.sujetos
        .filter(s => s.tipo.toLowerCase().includes('ministerio'))
        .map(s => s.nombre)
        .filter(Boolean)
        .join(' | ');

      if (demandantes) updatePayload.demandantes = demandantes;
      if (demandados) updatePayload.demandados = demandados;
      if (ministerioPublico) updatePayload.ministerio_publico = ministerioPublico;
      updatePayload.total_sujetos_procesales = fetchResult.sujetos.length;
      
      console.log(`[sync-by-work-item] Extracted ${fetchResult.sujetos.length} sujetos procesales from response`);
    } else if (fetchResult.caseMetadata?.total_sujetos && fetchResult.caseMetadata.total_sujetos > 0) {
      // Fallback: use total_sujetos from caseMetadata if sujetos array not available
      updatePayload.total_sujetos_procesales = fetchResult.caseMetadata.total_sujetos;
      console.log(`[sync-by-work-item] Using total_sujetos from caseMetadata: ${fetchResult.caseMetadata.total_sujetos}`);
    }

    // ============= UPDATE ALL CASE METADATA FROM PROVIDER =============
    if (fetchResult.caseMetadata) {
      const meta = fetchResult.caseMetadata;
      
      // Provider metadata cannot supersede a recorded current court. A
      // destination change needs evidence reconciliation, not origin metadata.
      if (meta.despacho && !workItem.authority_name) updatePayload.authority_name = meta.despacho;
      // Only set demandantes/demandados from caseMetadata if not already set from sujetos
      if (meta.demandante && !updatePayload.demandantes) updatePayload.demandantes = meta.demandante;
      if (meta.demandado && !updatePayload.demandados) updatePayload.demandados = meta.demandado;
      
      // SAMAI-specific metadata (update if present)
      if (meta.origen) updatePayload.origen = meta.origen;
      if (meta.ponente) updatePayload.ponente = meta.ponente;
      if (meta.clase_proceso) updatePayload.clase_proceso = meta.clase_proceso;
      if (meta.etapa) updatePayload.etapa = meta.etapa;
      if (meta.ubicacion) updatePayload.ubicacion_expediente = meta.ubicacion;
      if (meta.formato_expediente) updatePayload.formato_expediente = meta.formato_expediente;
      if (meta.tipo_proceso) updatePayload.tipo_proceso = meta.tipo_proceso;
      if (meta.subclase) updatePayload.subclase_proceso = meta.subclase;
      if (meta.recurso) updatePayload.tipo_recurso = meta.recurso;
      if (meta.naturaleza) updatePayload.naturaleza_proceso = meta.naturaleza;
      if (meta.asunto) updatePayload.asunto = meta.asunto;
      if (meta.medida_cautelar) updatePayload.medida_cautelar = meta.medida_cautelar;
      if (meta.ministerio_publico && !updatePayload.ministerio_publico) {
        updatePayload.ministerio_publico = meta.ministerio_publico;
      }
      
      // New SAMAI fields - Salas and tracking info
      if (meta.sala_conoce) updatePayload.samai_sala_conoce = meta.sala_conoce;
      if (meta.sala_decide) updatePayload.samai_sala_decide = meta.sala_decide;
      if (meta.veces_en_corporacion) updatePayload.samai_veces_en_corporacion = meta.veces_en_corporacion;
      if (meta.guid) updatePayload.samai_guid = meta.guid;
      if (meta.consultado_en) updatePayload.samai_consultado_en = meta.consultado_en;
      if (meta.fuente) updatePayload.samai_fuente = meta.fuente;
      
      // Parse and update important dates
      if (meta.fecha_radicado) {
        const parsedDate = parseColombianDate(meta.fecha_radicado);
        if (parsedDate) updatePayload.fecha_radicado = parsedDate;
      }
      if (meta.fecha_presenta_demanda) {
        const parsedDate = parseColombianDate(meta.fecha_presenta_demanda);
        if (parsedDate) updatePayload.fecha_presenta_demanda = parsedDate;
      }
      if (meta.fecha_para_sentencia) {
        const parsedDate = parseColombianDate(meta.fecha_para_sentencia);
        if (parsedDate) updatePayload.fecha_para_sentencia = parsedDate;
      }
      // fecha_sentencia can be text like "SIN SENTENCIA" or a date
      if (meta.fecha_sentencia) {
      updatePayload.fecha_sentencia = meta.fecha_sentencia;
      }

      // TUTELA-specific metadata columns
      if (meta.corte_status) updatePayload.corte_status = meta.corte_status;
      if (meta.sentencia_ref) updatePayload.sentencia_ref = meta.sentencia_ref;
      if (meta.tutela_code && !workItem.tutela_code) updatePayload.tutela_code = meta.tutela_code;
    }

    // ============= ITER29: CLASE DE PROCESO — PROVIDER CONTRACT =============
    // The class of a process is a PROVIDER FACT. Three guards apply:
    //   A — absence of the block never erases a stored class;
    //   B — an ineligible or disagreeing mapping is a suggestion, never a write;
    //   C — an unmapped class is logged, never guessed.
    try {
      const rawContract = fetchResult.caseMetadata?.clase_proveedor;
      {
        const contract = coerceClaseContract(rawContract);

        const { data: currentRow } = await supabase
          .from('work_items')
          .select('clase_proceso, subclase_proceso, workflow_type, workflow_type_source, organization_id')
          .eq('id', work_item_id)
          .maybeSingle();

        const { data: mapRows } = await supabase
          .from('clase_proceso_workflow_map')
          .select('pattern, workflow_type, label');

        const decision = decideClaseProcesoWrite({
          contract,
          current: (currentRow ?? {}) as Record<string, string | null>,
          map: (mapRows ?? []) as Array<{ pattern: string; workflow_type: string; label: string }>,
        });

        console.log(`[sync-by-work-item][clase] case=${decision.readCase} ${decision.explanation}`);

        // ITER43 — reserva sumarial is a state of the matter, not an incident.
        // We only ever write it from an explicit provider statement, and the
        // same call reverses it the moment the provider starts publishing.
        const privado = isProcesoPrivado(contract, (rawContract ?? null) as Record<string, unknown> | null);
        if (privado || contract.raw) {
          const { error: privacyErr } = await supabase.rpc('set_work_item_provider_privacy', {
            p_work_item_id: work_item_id,
            p_privado: privado,
            p_motivo: privado ? (contract.motivo_ausencia ?? 'PROCESO_PRIVADO') : null,
          });
          if (privacyErr) {
            console.warn('[sync-by-work-item][reserva] no se pudo registrar el estado de reserva:', privacyErr.message);
          } else if (privado) {
            console.log('[sync-by-work-item][reserva] proceso con reserva sumarial — silencio legítimo del proveedor');
          }
        }

        // ITER42 — the attempt itself is always recorded, whatever the outcome.
        // GUARD A (iii) still forbids touching the class on INCONCLUSIVE; these
        // two columns describe the READ, not the class, so no doctrine is bent.
        updatePayload.clase_proceso_last_read_case = decision.readCase;
        updatePayload.clase_proceso_last_attempt_at = new Date().toISOString();

        if (decision.readCase !== 'INCONCLUSIVE' && Object.keys(decision.patch).length > 0) {
          // Merge into the pending payload so the provider contract is the last
          // word on these columns within this sync.
          Object.assign(updatePayload, decision.patch);
        }

        // CAMBIO_CLASE_PROCESO → audit row, which surfaces as a CLASE timeline event.
        if (decision.readCase === 'PRESENT' && decision.claseChanged) {
          await supabase.from('work_item_clase_proceso_audit').insert({
            work_item_id,
            organization_id: (currentRow as { organization_id?: string | null } | null)?.organization_id ?? null,
            previous_clase: (currentRow as { clase_proceso?: string | null } | null)?.clase_proceso ?? null,
            new_clase: contract.clase_proceso,
            previous_subclase: (currentRow as { subclase_proceso?: string | null } | null)?.subclase_proceso ?? null,
            new_subclase: contract.subclase_proceso,
            previous_workflow_type: (currentRow as { workflow_type?: string | null } | null)?.workflow_type ?? null,
            new_workflow_type:
              decision.workflow.kind === 'APPLY'
                ? decision.workflow.workflow
                : (currentRow as { workflow_type?: string | null } | null)?.workflow_type ?? null,
            change_source:
              decision.workflow.kind === 'APPLY' ? 'PROVIDER_CONTRACT' : 'PROVIDER_CONTRACT_SUGGESTION',
            procedencia: contract.procedencia,
          });
        }

        // GUARD B — suggestion only. Nothing procedural moves.
        if (decision.workflow.kind === 'SUGGEST') {
          console.log(
            `[sync-by-work-item][clase] SUGGESTION ${decision.workflow.workflow} (${decision.workflow.label}) — ${decision.workflow.reason}`,
          );
          // ITER53/C1 — a re-read is not a change. The suggestion is only
          // historicised when the class itself moved; otherwise every sync
          // would write "X → X" into the procedural history.
          if (decision.claseChanged) {
            await supabase.from('work_item_clase_proceso_audit').insert({
            work_item_id,
            organization_id: (currentRow as { organization_id?: string | null } | null)?.organization_id ?? null,
            previous_clase: (currentRow as { clase_proceso?: string | null } | null)?.clase_proceso ?? null,
            new_clase: contract.clase_proceso,
            previous_workflow_type: (currentRow as { workflow_type?: string | null } | null)?.workflow_type ?? null,
            new_workflow_type: decision.workflow.workflow,
            change_source: 'PROVIDER_CLASS_SUGGESTION',
            procedencia: contract.procedencia,
            });
          }

          // ITER42 — a log is not an offer. The disagreement also becomes a
          // PENDING suggestion the lawyer can accept, which is the only path
          // that ever rewrites workflow_type (as MANUAL).
          const { data: existingSuggestion } = await supabase
            .from('work_item_workflow_suggestions')
            .select('id')
            .eq('work_item_id', work_item_id)
            .eq('suggested_workflow_type', decision.workflow.workflow)
            .eq('status', 'PENDING')
            .maybeSingle();

          if (!existingSuggestion) {
            await supabase.from('work_item_workflow_suggestions').insert({
              work_item_id,
              organization_id:
                (currentRow as { organization_id?: string | null } | null)?.organization_id ?? null,
              current_workflow_type:
                (currentRow as { workflow_type?: string | null } | null)?.workflow_type ?? null,
              suggested_workflow_type: decision.workflow.workflow,
              clase_proceso: contract.clase_proceso,
              label: decision.workflow.label,
              reason: decision.workflow.reason,
              procedencia: contract.procedencia,
              status: 'PENDING',
            });
          }
        }

        // GUARD C — grow the catalogue from real data.
        if (decision.unmappedClase) {
          const { data: existing } = await supabase
            .from('clase_proceso_unmapped_log')
            .select('id, occurrences')
            .ilike('clase_proceso', decision.unmappedClase)
            .maybeSingle();
          if (existing) {
            await supabase
              .from('clase_proceso_unmapped_log')
              .update({
                occurrences: ((existing as { occurrences: number }).occurrences ?? 0) + 1,
                last_seen_at: new Date().toISOString(),
              })
              .eq('id', (existing as { id: string }).id);
          } else {
            await supabase.from('clase_proceso_unmapped_log').insert({
              clase_proceso: decision.unmappedClase,
              radicado: workItem.radicado ?? null,
              work_item_id,
            });
          }
        }
      }
    } catch (claseErr) {
      // Never let class bookkeeping break a sync.
      console.warn('[sync-by-work-item][clase] failed:', claseErr);
    }

    // ============= PROVIDER SOURCES TRACKING (TUTELA) =============
    if (workItem.workflow_type === 'TUTELA' && result.provider_attempts.length > 0) {
      const providerSources: Record<string, Record<string, unknown>> = {};
      const syncTime = new Date().toISOString();
      
      for (const attempt of result.provider_attempts) {
        providerSources[attempt.provider] = {
          found: attempt.status === 'success',
          last_sync: syncTime,
          ...(attempt.actuacionesCount != null ? { actuaciones_count: attempt.actuacionesCount } : {}),
          ...(attempt.message && attempt.status !== 'success' ? { error: attempt.message } : {}),
        };
      }
      
      // ITER48 — corte_status now arrives from whichever real source reported it.
      const meta = fetchResult.caseMetadata || {};
      if (meta.corte_status) {
        for (const src of Object.values(providerSources)) {
          if (src && typeof src === 'object') (src as Record<string, unknown>).corte_status = meta.corte_status;
        }
      }
      
      updatePayload.provider_sources = providerSources;
    }

    const { error: itemUpdateError } = preserveTutelaSummary ? { error: null } : await supabase
      .from('work_items')
      .update(updatePayload)
      .eq('id', work_item_id);
    if (itemUpdateError) throw itemUpdateError;

    // ============= PUBLICACIONES SYNC =============
    // NOTE: Publicaciones sync is now handled entirely by sync-publicaciones-by-work-item.
    // This edge function (sync-by-work-item) focuses only on actuaciones from CPNU/SAMAI.
    // The UI should call sync-publicaciones-by-work-item separately for deadline tracking.
    if (['CGP', 'LABORAL'].includes(workItem.workflow_type) && workItem.radicado) {
      console.log(`[sync-by-work-item] ${workItem.workflow_type}: Publicaciones sync is handled by sync-publicaciones-by-work-item (call separately)`);
    }

    // ============= CASCADE: COURTHOUSE EMAIL RESOLUTION =============
    // If new despacho data arrived from the provider and differs from what we had,
    // trigger courthouse email resolution to auto-resolve/update the email.
    const newDespacho = fetchResult.caseMetadata?.despacho;
    const previousDespacho = workItem.authority_name;
    
    // Continuations only ingest the stored job result: no enrichment calls.
    if (newDespacho && !previousDespacho && !isStoredReadOnly) {
      try {
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
        const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
        
        console.log(`[sync-by-work-item] Despacho changed ("${previousDespacho}" → "${newDespacho}"), triggering courthouse resolution`);
        
        // Update raw_courthouse_input with new data
        await supabase
          .from('work_items')
          .update({
            raw_courthouse_input: {
              name: newDespacho,
              city: fetchResult.caseMetadata?.ciudad || workItem.authority_city || '',
              department: fetchResult.caseMetadata?.departamento || workItem.authority_department || '',
              source: 'sync-by-work-item',
            },
          } as any)
          .eq('id', work_item_id);

        // Invoke resolver (non-blocking)
        const resolveResponse = await fetch(
          `${supabaseUrl}/functions/v1/resolve-courthouse-email`,
          {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${supabaseServiceKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              work_item_id: work_item_id,
              courthouse_name: newDespacho,
              city: fetchResult.caseMetadata?.ciudad || workItem.authority_city || '',
              department: fetchResult.caseMetadata?.departamento || workItem.authority_department || '',
            }),
          }
        );
        const resolveResult = await resolveResponse.json();
        console.log(`[sync-by-work-item] Courthouse resolution:`, {
          ok: resolveResult.ok,
          method: resolveResult.method,
          needs_review: resolveResult.needs_review,
        });
      } catch (resolveErr) {
        // Non-blocking — courthouse resolution failure shouldn't block sync
        console.warn(`[sync-by-work-item] Courthouse resolution failed (non-blocking):`, resolveErr);
      }
    }

    // ============= EXTERNAL PROVIDER ENRICHMENT (data_kind-aware subchains) =============
    // This entry point certifies ACTUACIONES only. Estados have their own
    // durable monitor and independent outcome; never start them indirectly.
    if (!isStoredReadOnly) {
    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
      const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
      const adminDb = createClient(supabaseUrl, supabaseServiceKey, serverClientOptions);

      // Import coverage matrix for compatibility gating
      const { isProviderCompatible } = await import("../_shared/providerCoverageMatrix.ts");

      // Query global routes for this workflow
      const { data: globalRoutes, error: globalRoutesError } = await adminDb
        .from('provider_category_routes_global')
        .select('id, workflow, scope, route_kind, priority, provider_connector_id, enabled, is_authoritative, provider_connectors(id, name, key)')
        .eq('workflow', workItem.workflow_type)
        .eq('enabled', true)
        .order('priority');

      // Query org override routes
      const { data: orgRoutes, error: orgRoutesError } = await adminDb
        .from('provider_category_routes_org_override')
        .select('id, workflow, scope, route_kind, priority, provider_connector_id, enabled, is_authoritative, provider_connectors(id, name, key)')
        .eq('organization_id', workItem.organization_id)
        .eq('workflow', workItem.workflow_type)
        .eq('enabled', true)
        .order('priority');
      if (globalRoutesError || orgRoutesError) throw new Error('PROVIDER_ROUTE_LOOKUP_FAILED');

      // Use org overrides if available, otherwise global
      const activeRoutes = (orgRoutes && orgRoutes.length > 0) ? orgRoutes : (globalRoutes || []);

      if (activeRoutes.length > 0) {
        console.log(`[sync-by-work-item] External provider enrichment: ${activeRoutes.length} route(s) for ${workItem.workflow_type}`);

        // ── Execute subchains by data_kind ──
        const DATA_KINDS: ReadonlyArray<"ACTUACIONES" | "ESTADOS"> = ["ACTUACIONES"];
        for (const dataKind of DATA_KINDS) {
          // Filter routes applicable to this data_kind
          const scopeFilter = dataKind === "ACTUACIONES" ? "ACTS" : "PUBS";
          const applicableRoutes = activeRoutes.filter((route: any) => {
            const routeScope = route.scope || "BOTH";
            return routeScope === scopeFilter || routeScope === "BOTH";
          });

          if (applicableRoutes.length === 0) continue;

          console.log(`[sync-by-work-item] Subchain ${dataKind}: ${applicableRoutes.length} route(s)`);

          for (let routeIdx = 0; routeIdx < applicableRoutes.length; routeIdx++) {
            const route = applicableRoutes[routeIdx];
            const connectorId = route.provider_connector_id;
            const connectorInfo = (route as any).provider_connectors;
            const connectorName = connectorInfo?.name || connectorId?.slice(0, 8);
            const connectorKey = connectorInfo?.key || connectorName;
            if (!enabledProviders.has(String(connectorKey).toLowerCase())) {
              console.log(`[sync-by-work-item] SKIP disabled or unenrolled provider ${connectorKey}`);
              continue;
            }
            const providerOrder = routeIdx;
            const providerOrderReason = route.route_kind === "PRIMARY"
              ? `PRIMARY (priority=${route.priority})`
              : `FALLBACK (priority=${route.priority})`;

            // ── Compatibility gate ──
            const compat = isProviderCompatible(connectorKey, workItem.workflow_type, dataKind);
            if (!compat.compatible) {
              console.log(`[sync-by-work-item] SKIP ${connectorName} for ${dataKind}: ${compat.reason}`);
              await logTrace(supabase, {
                trace_id: traceId,
                work_item_id,
                organization_id: workItem.organization_id,
                workflow_type: workItem.workflow_type,
                step: 'EXTERNAL_PROVIDER_COMPAT_SKIP',
                provider: connectorName,
                success: false,
                error_code: 'INCOMPATIBLE_PROVIDER',
                message: compat.reason,
                meta: {
                  connector_id: connectorId,
                  connector_key: connectorKey,
                  subchain_kind: dataKind,
                  data_kind: dataKind,
                  route_kind: route.route_kind,
                  route_scope: route.scope,
                  route_scope_effective: dataKind,
                  provider_order: providerOrder,
                  provider_order_reason: providerOrderReason,
                },
              });
              continue;
            }

            // Resolve instance: PLATFORM scope for global, ORG scope for org override
            const isOrgRoute = orgRoutes && orgRoutes.length > 0;
            let instanceQuery = adminDb
              .from('provider_instances')
              .select('id, name, base_url')
              .eq('connector_id', connectorId)
              .eq('is_enabled', true);

            if (isOrgRoute) {
              instanceQuery = instanceQuery.eq('organization_id', workItem.organization_id);
            } else {
              instanceQuery = instanceQuery.is('organization_id', null);
            }

            const { data: instances } = await instanceQuery.order('created_at', { ascending: false }).limit(1);
            const instance = instances?.[0];

            if (!instance) {
              result.provider_attempts.push({ provider: `ext:${connectorName}`, status: 'error', latencyMs: 0, message: 'MISSING_INSTANCE' });
              console.warn(`[sync-by-work-item] SKIP external provider ${connectorName} (${dataKind}): no active instance (${isOrgRoute ? 'ORG' : 'PLATFORM'})`);
              result.warnings.push(`External provider ${connectorName} (${dataKind}): MISSING_INSTANCE`);

              await logTrace(supabase, {
                trace_id: traceId,
                work_item_id,
                organization_id: workItem.organization_id,
                workflow_type: workItem.workflow_type,
                step: 'EXTERNAL_PROVIDER_SKIP',
                provider: connectorName,
                success: false,
                error_code: isOrgRoute ? 'MISSING_ORG_INSTANCE' : 'MISSING_PLATFORM_INSTANCE',
                message: `No enabled ${isOrgRoute ? 'ORG' : 'PLATFORM'} instance for connector ${connectorName}`,
                meta: {
                  connector_id: connectorId,
                  subchain_kind: dataKind,
                  route_kind: route.route_kind,
                  data_kind: dataKind,
                  route_scope_effective: dataKind,
                  provider_order: providerOrder,
                  provider_order_reason: providerOrderReason,
                },
              });
              continue;
            }

            // Ensure work_item_sources entry exists for this provider
            const { data: existingSource } = await adminDb
              .from('work_item_sources')
              .select('id')
              .eq('work_item_id', work_item_id)
              .eq('provider_instance_id', instance.id)
              .maybeSingle();

            let sourceId = existingSource?.id;
            if (!sourceId) {
              result.provider_attempts.push({ provider: `ext:${connectorName}`, status: 'error', latencyMs: 0, message: 'SOURCE_BINDING_FAILED' });
              // Auto-create source binding
              const { data: newSource, error: sourceErr } = await adminDb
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
              if (sourceErr) {
                console.warn(`[sync-by-work-item] Source creation error for ${connectorName} (${dataKind}): ${sourceErr.message}`);
              }
              sourceId = newSource?.id;
            }

            if (!sourceId) {
              console.warn(`[sync-by-work-item] Could not create source for ${connectorName} (${dataKind})`);
              continue;
            }

            // Call provider-sync-external-provider (non-blocking best effort)
            try {
              console.log(`[sync-by-work-item] Calling external provider ${connectorName} for ${dataKind} (instance: ${instance.name}, role: ${route.route_kind})`);
              const extStart = Date.now();

              const extResp = await fetch(
                `${supabaseUrl}/functions/v1/provider-sync-external-provider`,
                {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${supabaseServiceKey}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    work_item_source_id: sourceId,
                    work_item_id,
                    provider_instance_id: instance.id,
                  }),
                }
              );
              const extData = await extResp.json().catch(() => ({}));
              const extLatency = Date.now() - extStart;

              const reportedDataKind = extData.data_kind || dataKind.toLowerCase();
              const insertedCount = extData[`inserted_${reportedDataKind}`] || extData.inserted_actuaciones || extData.inserted_estados || 0;

              const completeExternal = extResp.ok && extData.ok === true && extData.pending_upstream !== true &&
                !['PARTIAL', 'PENDING_UPSTREAM', 'ERROR'].includes(String(extData.status || '').toUpperCase());
              result.provider_attempts.push({
                provider: `ext:${connectorName}`,
                status: completeExternal ? (extData.empty ? 'empty' : 'success') : 'error',
                latencyMs: extLatency,
                message: extData.error || (extData.ok ? `External sync OK (${dataKind})` : undefined),
                actuacionesCount: insertedCount,
              });

              if (completeExternal && insertedCount > 0) {
                result.inserted_count += insertedCount;
                result.warnings.push(`External ${connectorName}: +${insertedCount} ${dataKind}`);
              }

              await logTrace(supabase, {
                trace_id: traceId,
                work_item_id,
                organization_id: workItem.organization_id,
                workflow_type: workItem.workflow_type,
                step: 'EXTERNAL_PROVIDER_SYNC',
                provider: connectorName,
                http_status: extResp.status,
                latency_ms: extLatency,
                success: completeExternal,
                error_code: extData.code || null,
                message: extData.ok
                  ? `External ${connectorName} (${dataKind}): inserted=${insertedCount}`
                  : `External ${connectorName} (${dataKind}): ${extData.error || 'failed'}`,
                meta: {
                  connector_id: connectorId,
                  connector_key: connectorKey,
                  instance_id: instance.id,
                  source_id: sourceId,
                  subchain_kind: dataKind,
                  route_kind: route.route_kind,
                  data_kind: dataKind,
                  route_scope: route.scope,
                  route_scope_effective: dataKind,
                  provider_order: providerOrder,
                  provider_order_reason: providerOrderReason,
                  dedupe_result: {
                    inserted: insertedCount,
                    provenance_written: extData.provenance_upserted || 0,
                    provenance_from_dedup: extData.provenance_from_dedup || 0,
                    acts_confirmed: extData.acts_confirmed || 0,
                  },
                },
              });
            } catch (extErr: any) {
              console.warn(`[sync-by-work-item] External provider ${connectorName} (${dataKind}) failed (non-blocking):`, extErr?.message);
              result.provider_attempts.push({
                provider: `ext:${connectorName}`,
                status: 'error',
                latencyMs: 0,
                message: extErr?.message || 'Invocation failed',
              });
            }
          }
        }
      }
    } catch (extEnrichErr: any) {
      // External provider enrichment should never block the main sync
      console.warn(`[sync-by-work-item] External provider enrichment failed (non-blocking):`, extEnrichErr?.message);
      result.warnings.push(`External provider enrichment error: ${extEnrichErr?.message}`);
      result.provider_attempts.push({ provider: 'ext:route_lookup', status: 'error', latencyMs: 0, message: 'PROVIDER_ROUTE_LOOKUP_FAILED' });
    }
    }

    const completeAfterEnrichment = requiredSourcesComplete(syncOk, result.provider_attempts);
    result.ok = completeAfterEnrichment;
    if (syncOk && !completeAfterEnrichment) {
      result.partial = true;
      result.code = 'PARTIAL_SOURCE';
      const { error: partialUpdateError } = await supabase.from('work_items').update({
        scrape_status: 'PARTIAL_SUCCESS', last_error_code: result.code,
        last_error_at: new Date().toISOString(),
      }).eq('id', work_item_id);
      if (partialUpdateError) throw partialUpdateError;
    }
    const { effectsPending } = ingestionOutcome(completeAfterEnrichment, result.errors);
    if (effectsPending) {
      result.ok = false;
      result.partial = true;
      result.code = 'POST_INGEST_EFFECTS_PENDING';
    }

    let verificationFailed = false;
    // ── LAYER 2: POST-INSERT VERIFICATION ──
    // Detect silent trigger failures that roll back inserts without errors
    if (result.inserted_count > 0 && attemptedFingerprints.length > 0) {
      try {
        const { data: persistedRows, error: verifyErr } = await supabase
          .from('work_item_acts')
          .select('hash_fingerprint')
          .eq('work_item_id', work_item_id)
          .in('hash_fingerprint', attemptedFingerprints);

        if (!verifyErr && persistedRows) {
          const persistedSet = new Set(persistedRows.map((r: any) => r.hash_fingerprint));
          const missingFps = attemptedFingerprints.filter(fp => !persistedSet.has(fp));

          if (missingFps.length > 0) {
            verificationFailed = true;
            const msg = `[DATA_LOSS_DETECTED] ${missingFps.length}/${attemptedFingerprints.length} act inserts did NOT persist for ${work_item_id} (likely trigger bug)`;
            console.error(msg);
            result.warnings.push(msg);
            result.inserted_count = persistedSet.size; // correct the count

            // Write trace for forensics
            try {
              await logTrace(supabase, {
                trace_id: traceId,
                work_item_id,
                organization_id: workItem.organization_id,
                workflow_type: workItem.workflow_type,
                step: 'DATA_LOSS_DETECTED',
                success: false,
                error_code: 'TRIGGER_SILENT_FAILURE',
                message: msg,
                meta: {
                  attempted: attemptedFingerprints.length,
                  persisted: persistedSet.size,
                  missing_fingerprints: missingFps.slice(0, 10),
                },
              });
            } catch { /* trace is best-effort */ }

            // Write to trigger_error_log for watchdog visibility
            try {
              await supabase.from('trigger_error_log').insert({
                trigger_name: 'POST_INSERT_VERIFY',
                table_name: 'work_item_acts',
                error_message: `${missingFps.length} inserts silently failed for work_item ${work_item_id}`,
                work_item_id,
              });
            } catch { /* best-effort */ }
          } else {
            console.log(`[VERIFY_OK] All ${attemptedFingerprints.length} act inserts verified persisted`);
          }
        } else {
          verificationFailed = true;
        }
      } catch (verifyError: any) {
        verificationFailed = true;
        console.warn(`[VERIFY_INSERTS] Verification query failed: ${verifyError?.message}`);
      }
    }
    if (verificationFailed) {
      result.ok = false;
      result.code = 'PERSISTENCE_UNKNOWN';
      await supabase.from('work_items').update({
        scrape_status: 'PARTIAL_SUCCESS', last_error_code: 'PERSISTENCE_UNKNOWN',
        last_error_at: new Date().toISOString(),
      }).eq('id', work_item_id);
    }

    // ── STRUCTURED SYNC LOG ──
    const syncDurationMs = Date.now() - syncStartTime;
    const isDebugOrg = workItem.organization_id === 'a0000000-0000-0000-0000-000000000001';
    const syncLog = {
      correlationId: traceId,
      workItemId: work_item_id,
      category: workItem.workflow_type,
      radicado: workItem.radicado || workItem.tutela_code || 'N/A',
      orgId: workItem.organization_id,
      trigger: _scheduled ? 'scheduled' : 'manual',
      providersSelected: result.provider_attempts.map((a: ProviderAttempt) => a.provider),
      providerResults: Object.fromEntries(
        result.provider_attempts.map((a: ProviderAttempt) => [a.provider, {
          called: true,
          durationMs: a.latencyMs,
          status: a.status,
          recordsUpserted: a.actuacionesCount || 0,
          error: a.message || undefined,
        }])
      ),
      totalActsUpserted: result.inserted_count,
      totalActsSkipped: result.skipped_count,
      status: result.ok ? 'SUCCESS' : 'PARTIAL',
      durationMs: syncDurationMs,
      orchestrator: useOrchestrator,
    };
    console.log(`[SYNC_LOG] ${JSON.stringify(syncLog)}`);

    // Debug mode: write detailed trace for super admin org
    if (isDebugOrg) {
      try {
        await logTrace(supabase, {
          trace_id: traceId,
          work_item_id,
          organization_id: workItem.organization_id,
          workflow_type: workItem.workflow_type,
          step: 'SYNC_LOG_DEBUG',
          success: result.ok,
          message: `SyncLog: ${result.inserted_count} inserted, ${result.skipped_count} skipped, ${syncDurationMs}ms`,
          meta: syncLog,
        });
      } catch { /* debug trace is best-effort */ }
    }

    // ── Record external_sync_run (best-effort, non-blocking) ──
    // Skip if orchestrator already recorded (USE_ORCHESTRATOR_SYNC=true)

    // ── Iteration 12: persistence ledger (both paths) ──
    // Parsed rows must equal accounted rows. Anything else is real data loss and
    // is surfaced loudly instead of being inferred from "inserted === 0".
    const ledgerAccounted =
      persistLedger.inserted +
      persistLedger.updated +
      persistLedger.skippedDuplicate +
      persistLedger.skippedStructural;
    const ledgerUnaccounted = Math.max(
      0,
      persistLedger.parsed - ledgerAccounted - persistLedger.rejected - persistLedger.errored,
    );
    const ledgerHasLoss = ledgerUnaccounted > 0 || persistLedger.errored > 0;

    if (persistLedger.parsed > 0 || ledgerHasLoss) {
      try {
        const { error: bucketError } = await supabase.from('sync_persist_buckets').insert({
          work_item_id,
          organization_id: workItem.organization_id,
          sync_run_id: orchestratorSyncRunId,
          trace_id: traceId,
          provider: result.provider_used || result.provider_attempts.map((a: any) => a.provider).join('+') || null,
          data_kind: 'ACTS',
          parsed_count: persistLedger.parsed,
          inserted_count: persistLedger.inserted,
          updated_count: persistLedger.updated,
          skipped_duplicate_count: persistLedger.skippedDuplicate,
          skipped_structural_count: persistLedger.skippedStructural,
          rejected_count: persistLedger.rejected,
          error_count: persistLedger.errored,
          unaccounted_count: ledgerUnaccounted,
          // Only keep non-trivial outcomes to avoid unbounded payloads.
          outcomes: persistLedger.outcomes
            .filter((o) => o.bucket !== 'SKIPPED_DUPLICATE')
            .slice(0, 200),
        });
        failureBucketWritten = !bucketError;
        if (bucketError) console.warn('[sync-by-work-item] Ledger write failed', traceId, bucketError.code);
      } catch { /* ledger is best-effort */ }
    }

    if (useOrchestrator) {
      await reconcileSyncRunPersistence(supabase, orchestratorSyncRunId, {
        parsed: persistLedger.parsed,
        inserted: persistLedger.inserted,
        updated: persistLedger.updated,
        skippedDuplicate: persistLedger.skippedDuplicate,
        skippedStructural: persistLedger.skippedStructural,
        rejected: persistLedger.rejected,
        errored: persistLedger.errored + (verificationFailed ? 1 : 0),
      });
      if (((syncOk && !completeAfterEnrichment) || effectsPending) && orchestratorSyncRunId) {
        const { error: partialRunError } = await supabase.from('external_sync_runs').update({
          status: 'PARTIAL', error_code: effectsPending ? 'POST_INGEST_EFFECTS_PENDING' : 'PARTIAL_SOURCE',
          error_message: effectsPending ? 'Actuaciones guardadas; hay efectos derivados pendientes.' : 'Al menos un proveedor de actuaciones no completó su consulta.',
        }).eq('id', orchestratorSyncRunId);
        if (partialRunError) throw partialRunError;
      }
    }

    if (!useOrchestrator) {
      try {
        const invokedBy = _scheduled ? 'CRON' : 'MANUAL';
        // Iteration 12: a mismatch means rows the pipeline could not account for —
        // NOT "the feed had rows and none were new", which is the normal steady
        // state and used to raise a daily flood of phantom PERSIST_MISMATCH runs.
        const persistedZeroDespiteData = ledgerHasLoss;
        const runStatus = result.partial ? 'PARTIAL' : !result.ok
          ? 'FAILED'
          : persistedZeroDespiteData
            ? 'PARTIAL'
            : result.errors.length > 0
              ? 'PARTIAL'
              : 'SUCCESS';
        // chk_failed_run_declares_reason — a FAILED row without a code is
        // rejected by the database and the failure disappears from history.
        const runErrorCode = result.code
          || (persistedZeroDespiteData ? 'PERSIST_MISMATCH' : null)
          || (runStatus === 'FAILED' ? 'UNSPECIFIED_ERROR' : null);
        const runErrorMessage = result.errors.length > 0
          ? result.errors.join('; ').slice(0, 500)
          : persistedZeroDespiteData
            ? `Persistence ledger mismatch: parsed=${persistLedger.parsed}, inserted=${persistLedger.inserted}, updated=${persistLedger.updated}, duplicate=${persistLedger.skippedDuplicate}, structural=${persistLedger.skippedStructural}, rejected=${persistLedger.rejected}, error=${persistLedger.errored}, unaccounted=${ledgerUnaccounted}`
            : null;
        await supabase.from('external_sync_runs').insert({
          work_item_id,
          organization_id: workItem.organization_id,
          invoked_by: invokedBy,
          trigger_source: 'sync-by-work-item',
          started_at: new Date(syncStartTime).toISOString(),
          finished_at: new Date().toISOString(),
          duration_ms: Date.now() - syncStartTime,
          status: runStatus,
          provider_attempts: result.provider_attempts.map((a: any) => ({
            provider: a.provider,
            data_kind: 'ACTUACIONES',
            status: a.status,
            latency_ms: a.latencyMs || 0,
            error_code: a.message?.includes('error') ? 'PROVIDER_ERROR' : null,
            // BUG 1a fix: expose feed_count separately; inserted_count reflects
            // per-attempt persisted rows only when the adapter provides them.
            // For attempts without a persisted metric, report 0 rather than
            // conflating feed size with rows written.
            inserted_count: typeof a.insertedCount === 'number'
              ? a.insertedCount
              : 0,
            feed_count: a.actuacionesCount || 0,
            skipped_count: 0,
          })),
          total_inserted_acts: result.inserted_count,
          total_skipped_acts: result.skipped_count,
          error_code: runErrorCode,
          error_message: runErrorMessage,
        });
      } catch { /* sync run recording is best-effort */ }
    }

    if (completeAfterEnrichment && !ledgerHasLoss && !verificationFailed) {
      result.source_complete = true;
      if (preserveTutelaSummary && persistenceIsComplete(persistLedger) && persistLedger.parsed === fetchResult.actuaciones.length && !effectsPending) {
        await recordStoredCpnu(fetchResult);
      }
      if(!preserveTutelaSummary && fetchResult.provider==='cpnu' && persistenceIsComplete(persistLedger) &&
        !result.errors.length && !effectsPending) Object.assign(result,{persistencia_completa:true});
      if (!preserveTutelaSummary) {
        await sealReadOutcome(supabase, work_item_id, fetchResult, result.provider_attempts, false, true, effectsPending);
        await supabase.from('work_items')
          .update({ acts_initial_sync_completed_at: fetchResult.sourceObservedAt || new Date().toISOString() } as any)
          .eq('id', work_item_id).is('acts_initial_sync_completed_at' as any, null);
      }
    }
    if (hearingReviews.length) {
      result.hearing_document_review = {
        count: hearingReviews.length, references: hearingReviews.slice(0,25),
        only_unresolved_effect: result.code === 'POST_INGEST_EFFECTS_PENDING' && result.source_complete === true &&
          !persistenceFailed && !verificationFailed && exclusivelyHearingReview(result.errors,hearingReviews),
      };
    }
    return jsonResponse(result, persistenceFailed || verificationFailed ? 500 : 200);

  } catch (err: any) {
    // Enhanced error classification for better diagnostics
    const errorDetail = {
      name: err?.name || 'UnknownError',
      message: (err?.message || 'No message').substring(0, 500),
      httpStatus: err?.status || err?.statusCode || null,
      responsePreview: null as string | null,
      isTimeout: err?.name === 'AbortError' || err?.message?.includes('timeout'),
      isNetworkError: err?.message?.includes('fetch') || err?.message?.includes('network'),
    };

    // Try to get response body preview if available
    if (err?.response) {
      try {
        const bodyText = typeof err.response === 'string'
          ? err.response
          : await err.response.text?.();
        errorDetail.responsePreview = bodyText?.substring(0, 200) || null;
      } catch { /* ignore */ }
    }

    const persistenceUnknown = err instanceof ActLoadError && err.persistenceUnknown || !!failureResult?.persistence_unknown?.length;
    const persistenceAborted = err instanceof ActLoadError;
    const storedPageError=typeof err?.message==='string' && /^SAMAI_STORED_[A-Z0-9_]{1,80}$/.test(err.message)?err.message:null;
    const errorCode = persistenceUnknown ? 'PERSISTENCE_UNKNOWN'
      : persistenceAborted ? 'PERSISTENCE_FAILED'
      : err instanceof SamaiContinuationError ? err.reason
      : storedPageError ? storedPageError
      : errorDetail.isTimeout ? 'PROVIDER_TIMEOUT'
      : errorDetail.isNetworkError ? 'NETWORK_ERROR'
      : errorDetail.httpStatus === 503 ? 'PROVIDER_UNAVAILABLE'
      : errorDetail.httpStatus === 429 ? 'PROVIDER_RATE_LIMITED'
      : 'INTERNAL_ERROR';

    console.error(`[sync-by-work-item] Unhandled error (${errorCode}):`, errorDetail.message);

    // Log enhanced trace if we have context
    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL');
      const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
      if (supabaseUrl && supabaseServiceKey) {
        const supabaseForTrace = createClient(supabaseUrl, supabaseServiceKey, serverClientOptions);
        if (traceWorkItemId && !failureBucketWritten && failureResult) {
          const { error: evidenceError } = await supabaseForTrace.from('sync_persist_buckets').insert(failureBucket({
            workItemId: traceWorkItemId, organizationId: failureOrganizationId,
            runId: failureResult.sync_run_id ?? null, traceId,
            provider: failureResult.provider_used ?? null, ledger: failureLedger,
            sqlState: err instanceof ActLoadError ? err.sqlState : undefined, code: errorCode, phase: failurePhase,
          }));
          if (evidenceError) console.warn('[sync-by-work-item] Failure evidence unavailable', traceId, evidenceError.code);
        }
        await logTrace(supabaseForTrace, {
          trace_id: traceId,
          work_item_id: traceWorkItemId,
          organization_id: failureOrganizationId,
          workflow_type: failureResult?.workflow_type,
          step: 'SYNC_FAILED',
          provider: storedPageError ? 'samai' : failureResult?.provider_used || 'unknown',
          http_status: errorDetail.httpStatus,
          success: false,
          error_code: errorCode,
          message: `${errorCode}: ${errorDetail.message}`,
          meta: {
            error_name: errorDetail.name,
            response_preview: errorDetail.responsePreview,
            is_timeout: errorDetail.isTimeout,
            provider_attempts: failureResult?.provider_attempts?.length || 0,
            persistence_unknown: failureResult?.persistence_unknown ?? [],
            sql_state: err instanceof ActLoadError || err instanceof SamaiContinuationError ? err.sqlState ?? null : null,
            failure_phase: failurePhase,
            persistence_summary: failureResult?.persistence_summary ?? null,
          },
        });
      }
    } catch { /* trace logging should never fail the response */ }

    if (failureResult && (persistenceAborted || persistenceUnknown)) {
      try {
        const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, serverClientOptions);
        if (failureResult.sync_run_id) {
          const { error } = await db.from('external_sync_runs').update({
            status: 'PARTIAL', error_code: errorCode, error_message: errorDetail.message,
            finished_at: new Date().toISOString(), duration_ms: Date.now() - syncStartTime,
            total_inserted_acts: failureResult.inserted_count, total_skipped_acts: failureResult.skipped_count,
          }).eq('id', failureResult.sync_run_id);
          if (error) console.warn('[sync-by-work-item] Failed to record interrupted persistence', error.code);
        }
        const { error } = delivery ? {error:null} : await db.from('work_items').update({
          scrape_status: 'PARTIAL_SUCCESS', last_error_code: errorCode, last_error_at: new Date().toISOString(),
        }).eq('id', failureResult.work_item_id);
        if (error) console.warn('[sync-by-work-item] Failed to record work item persistence status', error.code);
      } catch (recordError) { console.warn('[sync-by-work-item] Persistence status unavailable', recordError); }
      return jsonResponse({ ...failureResult, partial: true, source_complete: false, ok: false, code: errorCode, trace_id: traceId, message: errorDetail.message }, 500);
    }
    if (storedPageError) {
      // A stored SAMAI refusal is source evidence, not an unattributed
      // invocation failure. It never claims a live provider query or success.
      return jsonResponse({
        ok: false, partial: true, code: storedPageError, message: errorDetail.message,
        work_item_id: traceWorkItemId, workflow_type: failureResult?.workflow_type ?? null,
        provider_used: 'samai', source_complete: false, source_query_attempted: false,
        inserted_count: failureResult?.inserted_count ?? 0,
        skipped_count: failureResult?.skipped_count ?? 0,
        errors: failureResult?.errors ?? [], warnings: failureResult?.warnings ?? [],
        trace_id: traceId,
      }, 500);
    }
    return errorResponse(
      errorCode,
      errorDetail.message,
      500,
      traceId
    );
  }
}, { function_name: "sync-by-work-item", default_operation: "acts", adapter_version: "judicial-preservation-20261026" }));

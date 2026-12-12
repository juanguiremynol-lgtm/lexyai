import { createClient } from "npm:@supabase/supabase-js@2";
import {
  shouldCountAsSuccess,
  isScrapingPending,
  shouldDemonitor,
  buildAuditEvidence,
  enrichDemonitorCandidates,
  SAMAI_ESTADOS_ONLY_WORKFLOWS,
  DEFAULT_STALENESS_GUARD_DAYS,
} from "../_shared/syncPolicy.ts";
import {
  createTraceContext,
  writeTraceRecord,
  type TraceContext,
  type TraceDetails,
} from "../_shared/traceContext.ts";
import {
  selectEligibleWorkItems,
  type EligibleWorkItem,
} from "../_shared/sync-eligibility.ts";
import {
  startHeartbeat,
  finishHeartbeat,
  type HeartbeatHandle,
} from "../_shared/platformJobHeartbeat.ts";
import {
  MAX_BUSCAR_PER_CRON_CYCLE,
  BUSCAR_CONCURRENCY_LIMIT,
  markNeedsCpnuRefresh,
} from "../_shared/cpnuFreshnessGate.ts";
import { bulkSetLifecycle } from "../_shared/lifecycle.ts";
import { requirePrivilegedCaller } from "../_shared/privilegedCaller.ts";
import { bogotaDay, dailyWindowDue, dailyCompletion } from "../_shared/dailyCompletion.ts";
import { classifyDailyInvocationError, dailyRoundCanRetry, DailySourceDeferred, runDailySourceAttempt } from "../_shared/dailySourceAttempt.ts";
import { monitoredOrganizations, summarizeDryRun } from "./inventory.ts";
import { bindDailySourceManifestIdentity, ensureDailySourceManifest } from "../_shared/dailySourceManifest.ts";
import { retryCause, moreChanges, probeDeltaRetry, confirmedDeltaRetry, type DeltaRetry } from "../_shared/deltaRetry.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

/**
 * Hard budget: wall-clock milliseconds before the function stops processing.
 * Default 110s leaves headroom for the last in-flight unit of work (item
 * timeout + retry backoff) so the run returns a continuation response instead
 * of being cut off by the 150s gateway limit (504).
 */
const HARD_BUDGET_MS = Number(Deno.env.get("DAILY_SYNC_BUDGET_MS") || "110000");
/** Items per cursor page */
const PAGE_SIZE = Number(Deno.env.get("DAILY_SYNC_PAGE_SIZE") || "5");
/** Success threshold for OK vs PARTIAL */
const SUCCESS_THRESHOLD = 0.9;
/** Max chained continuations to prevent infinite loops — raised from 10 to 15 */
const MAX_CONTINUATIONS = Number(Deno.env.get("DAILY_SYNC_MAX_CONTINUATIONS") || "15");
/**
 * Per-item external API timeout (ms), retained for the retry path only.
 * JC1 — NOT raised: the daily loop no longer waits for the provider at all.
 */
const ITEM_TIMEOUT_MS = Number(Deno.env.get("DAILY_SYNC_ITEM_TIMEOUT_MS") || "20000");
/**
 * JC1(a) — acknowledgement window (ms). How long the loop waits for the callee
 * to answer before recording the item as DISPATCHED and moving on. The call is
 * left running; the callee seals its own outcome and `cpnu-job-poller`
 * converges anything still in flight.
 */
const ACK_WINDOW_MS = Number(Deno.env.get("DAILY_SYNC_ACK_WINDOW_MS") || "5000");

/** Consecutive failures before dead-lettering an item */
const DEAD_LETTER_THRESHOLD = 3;
/** Delay before overflow pass (ms) — 30 minutes */
const OVERFLOW_DELAY_MS = 30 * 60 * 1000;
/** Max intra-round retries per item */
const MAX_INTRA_ROUND_RETRIES = 1;
/** Max total API attempts per item per chain (including retries) */
const MAX_ITEM_ATTEMPTS_PER_CHAIN = 3;
/** Timeout backoff delays in ms: [first retry, second retry] */
const TIMEOUT_BACKOFF_MS = [10_000, 30_000];
/** Intra-round retry delay (ms) */
const INTRA_ROUND_RETRY_DELAY_MS = 5_000;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  const caller = await requirePrivilegedCaller(req, corsHeaders);
  if (!caller.ok && caller.response) return caller.response;

  // Health check short-circuit
  try {
    const cloned = req.clone();
    const maybeBody = await cloned.json().catch(() => null);
    if (maybeBody?.health_check) {
      return new Response(JSON.stringify({ status: "OK", function: "scheduled-daily-sync", revision: "daily-retry-delta-20261212" }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── DRY-RUN MODE: Full verification without writes ──
    if (maybeBody?.dry_run) {
      const supabaseUrl = Deno.env.get("SUPABASE_URL");
      const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (!supabaseUrl || !supabaseServiceKey) {
        return new Response(JSON.stringify({ ok: false, error: "Missing Supabase config" }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const sb = createClient(supabaseUrl, supabaseServiceKey);
      const dryRunStart = Date.now();

      const orgSummaries = await summarizeDryRun(sb, new Date(dryRunStart).toISOString());
      // A diagnostic reads today's receipt. Only an explicit preflight probes providers.
      const todayStr = bogotaDay(new Date(dryRunStart));
      let preflightResult: Record<string, unknown> = { overall: "DESCONOCIDO_SIN_PREFLIGHT", results: [], cached: true };
      if (orgSummaries.length === 1) {
        const { data: receipt, error } = await sb.from("atenia_preflight_checks")
          .select("overall_status,decision,results,started_at")
          .or("organization_id.is.null,organization_id.eq." + orgSummaries[0].org_id)
          .gte("started_at", todayStr + "T00:00:00-05:00")
          .lte("started_at", new Date(dryRunStart).toISOString())
          .order("started_at", { ascending: false }).limit(1).maybeSingle();
        if (error) throw error;
        if (receipt) preflightResult = { overall: receipt.overall_status, decision: receipt.decision,
          results: receipt.results, observed_at: receipt.started_at, cached: true };
      } else if (orgSummaries.length > 1) {
        preflightResult.overall = "CONSULTAR_POR_ORGANIZACION";
      }

      // 4. Check today's ledger
      const { data: ledgerRows, error: ledgerError } = await (sb.from("auto_sync_daily_ledger") as any)
        .select("id, organization_id, status, items_succeeded, items_failed, items_skipped, chain_id, failure_reason")
        .eq("run_date", todayStr)
        .order("created_at", { ascending: false })
        .limit(10);

      // 5. Check queue depth + retry queue
      const { count: queueDepth, error: queueError } = await (sb.from("atenia_ai_remediation_queue") as any)
        .select("id", { count: "exact", head: true })
        .eq("status", "PENDING");

      const { count: retryQueueDepth, error: retryError } = await (sb.from("sync_retry_queue") as any)
        .select("id", { count: "exact", head: true });

      if (ledgerError || queueError || retryError) throw ledgerError || queueError || retryError;

      // 6. Enqueue diagnostics summary
      const totalEligible = orgSummaries.reduce((s, o) => s + o.eligible_count, 0);
      const totalWouldEnqueue = orgSummaries.reduce((s, o) => s + o.would_enqueue_count, 0);
      const aggregatedExclusions: Record<string, number> = {};
      for (const o of orgSummaries) {
        for (const [reason, count] of Object.entries(o.exclusion_reasons)) {
          aggregatedExclusions[reason] = (aggregatedExclusions[reason] || 0) + count;
        }
      }

      // 7. Write DRY_RUN trace
      const trace = createTraceContext("scheduled-daily-sync", "DRY_RUN", { cron_run_id: crypto.randomUUID() });
      await writeTraceRecord(sb, trace, "OK", {
        work_items_scanned: totalEligible,
        queue_stats: { depth_before: queueDepth ?? 0 },
      }, new Date(dryRunStart));

      return new Response(JSON.stringify({
        ok: true,
        mode: "DRY_RUN",
        duration_ms: Date.now() - dryRunStart,
        cron_run_id: trace.cron_run_id,
        orgs_found: orgSummaries.length,
        org_summaries: orgSummaries,
        preflight: preflightResult,
        today_ledger: ledgerRows ?? [],
        queue_depth: queueDepth ?? 0,
        retry_queue_depth: retryQueueDepth ?? 0,
        enqueue_diagnostics: {
          total_monitored: totalEligible,
          would_enqueue: totalWouldEnqueue,
          excluded: totalEligible - totalWouldEnqueue,
          exclusion_reasons: aggregatedExclusions,
        },
        budget_ms: HARD_BUDGET_MS,
        page_size: PAGE_SIZE,
        max_continuations: MAX_CONTINUATIONS,
        config: {
          item_timeout_ms: ITEM_TIMEOUT_MS,
          dead_letter_threshold: DEAD_LETTER_THRESHOLD,
          success_threshold: SUCCESS_THRESHOLD,
        },
      }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  } catch (error) {
    console.error("[daily-sync] diagnostic failed", error instanceof Error ? error.name : "read_error");
    return new Response(JSON.stringify({ ok: false, error: "DAILY_DIAGNOSTIC_UNAVAILABLE" }), {
      status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const startTime = Date.now();
  const runId = crypto.randomUUID();
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  let preflightDecision: string | undefined;

  // Parse optional continuation params from body
  let bodyParams: {
    _stored_retry_day?: string;
    _stored_retry_attempt?: number;
    _stored_retry_delivery?: number;
    _stored_retry_nonce?: string;
    org_id?: string;
    work_item_id?: string;
    resume_after_id?: string;
    is_continuation?: boolean;
    continuation_of?: string;
    continuation_count?: number;
    continuation_parent_run_id?: string;
    continuation_queued_day?: string;
    run_cutoff_time?: string;
    chain_id?: string;
    trigger_source?: string;
    manual_initiator_user_id?: string;
    is_overflow?: boolean;
    /** Per-item timeout counts carried from previous rounds */
    item_timeout_counts?: Record<string, number>;
  } = {};
  try {
    if (req.method === "POST") {
      bodyParams = await req.json().catch(() => ({}));
    }
  } catch (_bodyErr) { /* no body */ }

  const isContinuation = bodyParams.is_continuation === true;
  const isOverflow = bodyParams.is_overflow === true;
  const resumeAfterId = bodyParams.resume_after_id || undefined;
  const continuationOf = bodyParams.continuation_of || undefined;
  const continuationCount = bodyParams.continuation_count ?? 0;
  // Item 1: run_cutoff_time — initial run sets it, continuations reuse it
  const runCutoffTime = bodyParams.run_cutoff_time || (isContinuation ? undefined : new Date().toISOString());
  const chainId = bodyParams.chain_id || runId;
  const triggerSource = bodyParams.trigger_source || "CRON";
  const manualInitiatorUserId = bodyParams.manual_initiator_user_id || null;
  // Carry forward per-item timeout counts across continuation rounds
  const inheritedTimeoutCounts: Record<string, number> = bodyParams.item_timeout_counts || {};

  if (!supabaseUrl || !supabaseServiceKey) {
    return new Response(
      JSON.stringify({ ok: false, error: "Missing Supabase configuration", run_id: runId, chain_id: chainId }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  // Fail closed on any partial retry envelope. Never fall through to a new
  // full daily run or to the legacy direct endpoint on malformed delivery.
  if (Object.keys(bodyParams ?? {}).some(k => k.startsWith("_stored_retry_")) || triggerSource === "STORED_RETRY") {
    const reply = (code: string, status: number) => new Response(JSON.stringify({
      ok: status === 200, mode: "STORED_RETRY", code,
    }), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    try {
      const verified = await verifyStoredRetry(supabase, bodyParams);
      if (!verified) return reply("STORED_RETRY_STALE_OR_INELIGIBLE", 409);
      const { item, unionRequired, deltaResult } = verified;
      let delta:DeltaRetry|undefined;
      if (deltaResult) {
        const probe=await probeDeltaRetry(supabase,item,deltaResult.provider_used,bogotaDay(),deltaResult);
        if (!probe || probe.day!==bodyParams._stored_retry_day || probe.day!==bogotaDay())
          return reply("STORED_DELTA_NOT_READY",429);
        delta=probe;
      }
      // Use the ordinary atomic claim and fenced finish; HTTP delivery alone
      // never stamps or completes an item.
      await runDailySourceAttempt(supabase, item, () =>
        invokeSingleItem(supabase, item, item.organization_id, undefined, false, { unionRequired,delta }));
      return reply("STORED_RETRY_CONFIRMED", 200);
    } catch (e) {
      return reply(e instanceof DailySourceDeferred ? "STORED_RETRY_DEFERRED" : "STORED_RETRY_UNCONFIRMED",
        e instanceof DailySourceDeferred ? 409 : 503);
    }
  }

  if (bodyParams.continuation_queued_day !== undefined || bodyParams.continuation_parent_run_id !== undefined) {
    const day = bogotaDay();
    const valid = isContinuation && continuationOf && resumeAfterId && bodyParams.org_id && runCutoffTime &&
      bodyParams.continuation_parent_run_id && bodyParams.continuation_queued_day === day;
    const { data: parent, error } = valid ? await supabase.from("auto_sync_daily_ledger").select("id")
      .eq("id", continuationOf).eq("organization_id", bodyParams.org_id).eq("run_date", day)
      .eq("run_id", bodyParams.continuation_parent_run_id).eq("chain_id", chainId)
      .eq("cursor_last_work_item_id", resumeAfterId).eq("run_cutoff_time", runCutoffTime)
      .eq("continuation_enqueued", true).maybeSingle() : { data: null, error: null };
    if (error || !parent) {
      return new Response(JSON.stringify({ ok: false, reason: error ? "CONTINUATION_PARENT_UNAVAILABLE" : "STALE_CONTINUATION" }),
        { status: error ? 503 : 409, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
  }

  // Guard: max continuations to prevent infinite loops
  if (isContinuation && continuationCount >= MAX_CONTINUATIONS) {
    console.warn(`[daily-sync] MAX_CONTINUATIONS (${MAX_CONTINUATIONS}) reached — scheduling overflow pass`);

    // Schedule overflow pass via DB flag (setTimeout won't survive function teardown)
    // The fallback-sync-check or continuation-guarantee will pick this up
    let overflowScheduled = false;
    if (!isOverflow && supabaseUrl && supabaseServiceKey) {
      try {
        const adminClient = createClient(supabaseUrl, supabaseServiceKey);
        const overflowRunAt = new Date(Date.now() + OVERFLOW_DELAY_MS).toISOString();
        // Write overflow marker to the ledger so fallback-sync-check picks it up
        await adminClient.from("auto_sync_daily_ledger")
          .update({
            continuation_block_reason: "OVERFLOW_SCHEDULED",
            metadata: {
              overflow_run_at: overflowRunAt,
              overflow_resume_after_id: resumeAfterId,
              overflow_chain_id: chainId,
              overflow_trigger_source: triggerSource,
              overflow_manual_initiator: manualInitiatorUserId,
              overflow_item_timeout_counts: inheritedTimeoutCounts,
            },
          })
          .eq("chain_id", chainId)
          .eq("status", "PARTIAL")
          .order("created_at", { ascending: false })
          .limit(1);
        overflowScheduled = true;
        console.log(`[daily-sync] Overflow scheduled for ${overflowRunAt} via DB flag (chain=${chainId})`);
      } catch (overflowErr) {
        console.warn(`[daily-sync] Failed to write overflow flag:`, overflowErr);
      }
    }

    return new Response(
      JSON.stringify({
        ok: false,
        reason: "MAX_CONTINUATIONS_REACHED",
        continuation_count: continuationCount,
        chain_id: chainId,
        overflow_scheduled: overflowScheduled,
        overflow_delay_ms: OVERFLOW_DELAY_MS,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  console.log(`[daily-sync] START run_id=${runId} chain_id=${chainId} continuation=${isContinuation} overflow=${isOverflow} count=${continuationCount} resume=${resumeAfterId?.slice(0, 8) ?? 'none'} budget_ms=${HARD_BUDGET_MS} cutoff=${runCutoffTime ?? 'inherited'} trigger=${triggerSource}`);

  if (bodyParams.work_item_id) {
    const { data: item, error: itemError } = await supabase
      .from("work_items")
      .select("id, organization_id, radicado, workflow_type, stage, total_actuaciones, last_synced_at, scrape_status, consecutive_failures")
      .eq("id", bodyParams.work_item_id)
      .maybeSingle();

    if (itemError || !item) {
      return new Response(
        JSON.stringify({ ok: false, reason: "WORK_ITEM_NOT_FOUND", work_item_id: bodyParams.work_item_id }),
        { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    console.log(`[daily-sync] DIRECT_ITEM work_item_id=${item.id} workflow=${item.workflow_type} trigger=${triggerSource}`);
    try {
      const result = await syncSingleItem(supabase, item, item.organization_id, undefined, false);
      return new Response(JSON.stringify({ ok: true, mode: "DIRECT_ITEM", work_item_id: item.id, result }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, mode: "DIRECT_ITEM", work_item_id: item.id, error: String(err) }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
  }

  if (!isContinuation && !dailyWindowDue(triggerSource)) {
    return new Response(JSON.stringify({ ok: false, status: 'NOT_DUE', reason: 'Before automatic daily window' }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  // ── Heartbeat: start (try/finally guarantees finish) ──
  let hb: HeartbeatHandle | null = null;
  let topLevelError: Error | null = null;
  let responsePayload: Record<string, unknown> = {};
  let httpStatus = 200;

  // Accumulators visible to finally
  let totalSynced = 0;
  let totalErrors = 0;
  let totalDeadLettered = 0;
  let totalTimeouts = 0;

  try {
    hb = await startHeartbeat(supabase, "scheduled-daily-sync", triggerSource === "MANUAL" ? "manual_ui" : "cron", {
      run_id: runId,
      chain_id: chainId,
      trigger_source: triggerSource,
      continuation_count: continuationCount,
      is_continuation: isContinuation,
      is_overflow: isOverflow,
    });

    // ── Pre-flight API check BEFORE processing items ──
    if (!isContinuation) {
      try {
        console.log("[daily-sync] Running pre-flight check...");
        const { data: pfData, error: pfErr } = await supabase.functions.invoke("atenia-preflight-check", {
          body: { trigger: "PRE_DAILY_SYNC" },
        });

        if (!pfErr && pfData) {
          preflightDecision = pfData.decision;
          console.log(`[daily-sync] Pre-flight: ${pfData.overall} → decision=${pfData.decision}`);

          if (pfData.overall === "CRITICAL_FAILURE" && pfData.decision === "DELAY_SYNC") {
            console.warn("[daily-sync] Pre-flight CRITICAL — delaying sync");
            responsePayload = {
              ok: false,
              run_id: runId,
              chain_id: chainId,
              delayed: true,
              reason: "preflight_critical",
              preflight: { overall: pfData.overall, decision: pfData.decision },
            };
            return new Response(
              JSON.stringify(responsePayload),
              { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
            );
          }
        }
      } catch (pfCatchErr) {
        console.warn("[daily-sync] Pre-flight check failed (non-blocking):", (pfCatchErr as Error).message);
      }
    }

    // ── Clean up stuck RUNNING entries from previous days ──
    const todayStr = new Date().toISOString().slice(0, 10);
    try {
      await supabase
        .from("auto_sync_daily_ledger")
        .update({ status: "FAILED" as any, finished_at: new Date().toISOString(), failure_reason: "TIMEOUT_STUCK_RUNNING" })
        .eq("status", "RUNNING")
        .lt("run_date", todayStr);
    } catch (_cleanupErr) { /* non-blocking cleanup */ }

    // ── Clean up same-day stuck RUNNING entries (> 30 min without heartbeat) ──
    try {
      const stuckCutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      await supabase
        .from("auto_sync_daily_ledger")
        .update({ status: "FAILED" as any, finished_at: new Date().toISOString(), failure_reason: "TIMEOUT_STUCK_RUNNING_30M" })
        .eq("status", "RUNNING")
        .eq("run_date", todayStr)
        .lt("last_heartbeat_at", stuckCutoff);
    } catch (_stuckErr) { /* non-blocking cleanup */ }

    // Determine which orgs to process
    let orgIds: string[];
    if (bodyParams.org_id) {
      orgIds = [bodyParams.org_id];
    } else {
      orgIds = await monitoredOrganizations(supabase);
    }
    console.log(`[daily-sync] ${orgIds.length} org(s) with eligible items`);

    const allResults: Array<{
      org_id: string; status: string; synced: number; errors: number;
      dead_lettered: number; timeouts: number; ledger_id?: string;
      chain_id?: string; run_cutoff_time?: string;
      skipped?: number; failure_reason?: string;
      skipped_radicados?: string[];
      skipped_reasons?: Record<string, number>;
      timeout_items?: string[];
      item_timeout_counts?: Record<string, number>;
    }> = [];

    /** Shared buscar budget tracker across all orgs in this cron run */
    const buscarBudget = { used: 0, cap: MAX_BUSCAR_PER_CRON_CYCLE };

    for (const orgId of orgIds) {
      if (Date.now() - startTime > HARD_BUDGET_MS) {
        console.warn(`[daily-sync] Global budget exhausted before org ${orgId}`);
        break;
      }
      try {
        const result = await syncOrganization(
          supabase, supabaseUrl, supabaseServiceKey, orgId, runId, startTime,
          isContinuation ? resumeAfterId : undefined,
          isContinuation, continuationOf, runCutoffTime, chainId,
          triggerSource, manualInitiatorUserId, isOverflow, inheritedTimeoutCounts,
          buscarBudget,
        );
        allResults.push(result);
      } catch (orgError: any) {
        console.error(`[daily-sync] Org ${orgId} fatal:`, orgError.message);
        allResults.push({ org_id: orgId, status: "FAILED", synced: 0, errors: 1, dead_lettered: 0, timeouts: 0 });
      }
    }

    const durationMs = Date.now() - startTime;
    totalSynced = allResults.reduce((s, r) => s + r.synced, 0);
    totalErrors = allResults.reduce((s, r) => s + r.errors, 0);
    totalDeadLettered = allResults.reduce((s, r) => s + r.dead_lettered, 0);
    totalTimeouts = allResults.reduce((s, r) => s + r.timeouts, 0);

    // Legacy job_runs log
    try {
      await supabase.from("job_runs").insert({
        job_name: "scheduled-daily-sync",
        status: totalErrors === 0 ? "OK" : "PARTIAL",
        started_at: new Date(startTime).toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: durationMs,
        processed_count: totalSynced,
        metadata: { run_id: runId, chain_id: chainId, continuation_count: continuationCount, is_overflow: isOverflow, results: allResults.slice(0, 20) },
      });
    } catch (_logErr) { /* non-blocking */ }

    // ── AUTO-CONTINUATION: Schedule follow-up for PARTIAL/BUDGET_EXHAUSTED runs ──
    let continuationsScheduled = 0;
    const partialOrgs = allResults.filter(r =>
      r.status === "PARTIAL" || r.status === "CONTINUING" ||
      (r.status === "FAILED" && r.failure_reason === "BUDGET_EXHAUSTED")
    );
    for (const partialResult of partialOrgs) {
      try {
        const { data: ledgerRow, error: ledgerReadError } = await supabase
          .from("auto_sync_daily_ledger")
          .select("cursor_last_work_item_id, items_skipped, failure_reason, chain_id")
          .eq("id", partialResult.ledger_id)
          .eq("run_id", runId)
          .maybeSingle();
        if (ledgerReadError || !ledgerRow) {
          console.warn('[daily-sync] Continuation ledger unavailable', partialResult.ledger_id, ledgerReadError?.code);
          continue;
        }

        const cursor = ledgerRow?.cursor_last_work_item_id;
        const continuationChainId = ledgerRow.chain_id;
        if (!continuationChainId) {
          console.warn('[daily-sync] Continuation chain unavailable', partialResult.ledger_id);
          continue;
        }

        if (cursor && cursor === resumeAfterId) {
          console.warn(`[daily-sync] No progress detected for org=${partialResult.org_id} — cursor unchanged (${cursor.slice(0, 8)}). Stopping chain.`);
          await supabase.from("auto_sync_daily_ledger").update({
            continuation_enqueued: false,
            continuation_block_reason: "NO_PROGRESS_CURSOR_UNCHANGED",
          }).eq("id", partialResult.ledger_id);
          continue;
        }

        const hasSkippedWork = (ledgerRow?.items_skipped ?? partialResult.skipped ?? 0) > 0;
        const hasBudgetExhaustion = (ledgerRow?.failure_reason === "BUDGET_EXHAUSTED") || (partialResult.failure_reason === "BUDGET_EXHAUSTED");
        if (!hasSkippedWork && !hasBudgetExhaustion) {
          await supabase.from("auto_sync_daily_ledger").update({
            continuation_enqueued: false,
            continuation_block_reason: "NO_PENDING_WORK",
          }).eq("id", partialResult.ledger_id);
          continue;
        }

        if (cursor) {
          const nextCount = continuationCount + 1;
          // Merge item_timeout_counts from this run for the next continuation
          const mergedTimeoutCounts = { ...inheritedTimeoutCounts, ...(partialResult.item_timeout_counts || {}) };
          console.log(`[daily-sync] Scheduling continuation #${nextCount} for org=${partialResult.org_id} cursor=${cursor.slice(0, 8)} chain=${continuationChainId} (skipped=${ledgerRow?.items_skipped ?? '?'}, reason=${ledgerRow?.failure_reason ?? 'none'})`);
          const { data: receipt, error } = await supabase.rpc("enqueue_daily_sync_continuation_20261120", {
            _parent_id: partialResult.ledger_id,
            _run_id: runId,
            _chain_id: continuationChainId,
            _resume_after_id: cursor,
            _continuation_count: nextCount,
            _item_timeout_counts: mergedTimeoutCounts,
          });
          if (receipt?.enqueued === true) continuationsScheduled++;
          else console.warn("[daily-sync] Continuation queue receipt unavailable", partialResult.ledger_id, error?.code ?? receipt?.code);
        } else {
          await supabase.from("auto_sync_daily_ledger").update({
            continuation_enqueued: false,
            continuation_block_reason: "NO_CURSOR",
          }).eq("id", partialResult.ledger_id);
        }
      } catch (contErr) {
        console.warn(`[daily-sync] Failed to schedule continuation for org ${partialResult.org_id}:`, contErr);
      }
    }

    // Fire-and-forget Atenia AI post-sync (only after non-continuation completes)
    if (!isContinuation || partialOrgs.length === 0) {
      try {
        await supabase.functions.invoke("atenia-ai-supervisor", {
          headers: { Authorization: `Bearer ${supabaseServiceKey}`, apikey: supabaseServiceKey! },
          body: { mode: "POST_DAILY_SYNC" },
        });
      } catch (supErr) {
        console.warn("[daily-sync] Supervisor invoke failed:", (supErr as Error).message);
      }

      // AF2 — the digest is NO LONGER chained here. Two triggers (this chain at
      // ~12:05 UTC and cron `andromeda-daily-digest`) raced for the same daily
      // claim; the loser swallowed a 23505 and believed it had run, and the
      // lawyer could not predict when his brief arrived. The digest is now
      // pinned to exactly one trigger: the dedicated cron at 13:00 UTC
      // (08:00 Bogotá), which is one hour after this sync starts and one hour
      // before GCP's Resend watcher looks for the delivery.
      console.info(
        "[daily-sync] digest chain intentionally skipped — reason: digest pinned to cron 'andromeda-daily-digest' 13:00 UTC (AF2)",
      );
    }

    responsePayload = {
      ok: true,
      run_id: runId,
      chain_id: chainId,
      duration_ms: durationMs,
      budget_ms: HARD_BUDGET_MS,
      continuation_count: continuationCount,
      max_continuations: MAX_CONTINUATIONS,
      is_continuation: isContinuation,
      is_overflow: isOverflow,
      run_cutoff_time: runCutoffTime,
      trigger_source: triggerSource,
      orgs: allResults,
      continuations_scheduled: continuationsScheduled,
      total_synced: totalSynced,
      total_errors: totalErrors,
      total_dead_lettered: totalDeadLettered,
      total_timeouts: totalTimeouts,
    };
    httpStatus = 200;
  } catch (error: any) {
    topLevelError = error;
    console.error("[daily-sync] Fatal:", error.message);
    responsePayload = { ok: false, error: error.message, run_id: runId, chain_id: chainId };
    httpStatus = 500;
  } finally {
    // ── Heartbeat: ALWAYS finalize ──
    const delayed = responsePayload.delayed === true;
    if (hb) {
      const hbStatus: "OK" | "ERROR" = topLevelError || delayed || totalErrors > 0 ? "ERROR" : "OK";
      const errorCode = topLevelError ? "UNHANDLED_EXCEPTION"
        : delayed ? "PREFLIGHT_DELAYED"
        : totalErrors > 0 ? "PARTIAL_FAILURES"
        : null;
      try {
        await finishHeartbeat(supabase, hb, hbStatus, {
          errorCode: errorCode ?? undefined,
          errorMessage: topLevelError?.message ?? (totalErrors > 0 ? `${totalErrors} item errors across orgs` : undefined),
          metadata: {
            run_id: runId,
            chain_id: chainId,
            trigger_source: triggerSource,
            organization_id: bodyParams.org_id ?? null,
            is_continuation: isContinuation,
            is_overflow: isOverflow,
            continuation_of: continuationOf ?? null,
            continuation_count: continuationCount,
            resume_after_id: resumeAfterId ?? null,
            total_synced: totalSynced,
            total_errors: totalErrors,
            total_dead_lettered: totalDeadLettered,
            total_timeouts: totalTimeouts,
          },
        });
      } catch (hbErr) {
        console.error("[daily-sync] CRITICAL: finishHeartbeat failed:", hbErr);
      }
    }

    // ── Trace record: write structured cron trace to atenia_cron_runs ──
    try {
      const traceRunMode = isOverflow ? "OVERFLOW" as const
        : isContinuation ? "CONTINUATION" as const
        : triggerSource === "MANUAL" ? "MANUAL" as const
        : "CRON" as const;
      const trace = createTraceContext("scheduled-daily-sync", traceRunMode, {
        cron_run_id: runId,
        org_id: bodyParams.org_id,
        chain_id: chainId,
      });
      const traceStatus = topLevelError ? "ERROR" as const
        : delayed || totalErrors > 0 ? "PARTIAL" as const
        : "OK" as const;
      const traceDetails: TraceDetails = {
        work_items_scanned: totalSynced + totalErrors,
        continuation_count: continuationCount,
        is_continuation: isContinuation,
        is_overflow: isOverflow,
        preflight_decision: preflightDecision ?? null,
        total_synced: totalSynced,
        total_errors: totalErrors,
        total_dead_lettered: totalDeadLettered,
        total_timeouts: totalTimeouts,
      };
      if (delayed) traceDetails.errors = [{ code: "PREFLIGHT_DELAYED", message: "Preflight deferred the daily sync", count: 1 }];
      if (topLevelError) {
        traceDetails.errors = [{ code: "FATAL", message: topLevelError.message, count: 1 }];
      }
      await writeTraceRecord(supabase, trace, traceStatus, traceDetails, new Date(startTime));
    } catch (_traceErr) {
      console.warn("[daily-sync] Trace record write failed (non-blocking)");
    }
  }

  // Un lote de clasificación semántica de correo al terminar la sync diaria:
  // fire-and-forget, nunca bloquea ni altera el resultado de la sync.
  try {
    const fnUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/email-semantics-backfill`;
    const svcKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const kick = fetch(fnUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${svcKey}` },
      body: JSON.stringify({ batch_size: 50, source: "scheduled-daily-sync" }),
    }).catch((e) => console.warn("[daily-sync] backfill kick failed", (e as Error).message));
    keepRunning(kick);
  } catch (_e) { /* non-blocking */ }

  return new Response(
    JSON.stringify(responsePayload),
    { status: httpStatus, headers: { ...corsHeaders, "Content-Type": "application/json" } },
  );
});

// ─── Per-org sync with cursor pagination, error isolation, budget tracking ───

async function syncOrganization(
  supabase: any,
  supabaseUrl: string,
  serviceKey: string,
  orgId: string,
  runId: string,
  globalStart: number,
  resumeAfterId?: string,
  isContinuation: boolean = false,
  continuationOf?: string,
  runCutoffTime?: string,
  chainId?: string,
  triggerSource: string = "CRON",
  manualInitiatorUserId: string | null = null,
  isOverflow: boolean = false,
  inheritedTimeoutCounts: Record<string, number> = {},
  buscarBudget: { used: number; cap: number } = { used: 0, cap: MAX_BUSCAR_PER_CRON_CYCLE },
): Promise<{
  org_id: string; status: string; synced: number; errors: number;
  dispatched?: number;
  dead_lettered: number; timeouts: number; ledger_id?: string;
  chain_id?: string; run_cutoff_time?: string;

  skipped?: number; failure_reason?: string;
  skipped_radicados?: string[];
  skipped_reasons?: Record<string, number>;
  timeout_items?: string[];
  item_timeout_counts?: Record<string, number>;
}> {
  console.log(`[daily-sync] org=${orgId} starting continuation=${isContinuation} overflow=${isOverflow} cutoff=${runCutoffTime ?? 'none'}`);

  let ledgerId: string;

  if (isContinuation && continuationOf) {
    // Item 2: For continuations, check that the org isn't already being synced
    const today = bogotaDay();
    
    const { data: runningEntries } = await supabase
      .from("auto_sync_daily_ledger")
      .select("id, chain_id, last_heartbeat_at")
      .eq("organization_id", orgId)
      .eq("run_date", today)
      .eq("status", "RUNNING");
    
    const activeOtherChain = (runningEntries || []).find((e: any) => 
      e.chain_id && e.chain_id !== chainId &&
      e.last_heartbeat_at && new Date(e.last_heartbeat_at) > new Date(Date.now() - 5 * 60 * 1000)
    );
    
    if (activeOtherChain) {
      console.warn(`[daily-sync] org=${orgId} skip continuation: another chain ${activeOtherChain.chain_id} is active`);
      return { org_id: orgId, status: "SKIPPED_LOCK", synced: 0, errors: 0, dead_lettered: 0, timeouts: 0 };
    }

    const { data: newLedger, error: insertErr } = await supabase
      .from("auto_sync_daily_ledger")
      .insert({
        organization_id: orgId,
        run_date: today,
        scheduled_for: new Date().toISOString(),
        status: "RUNNING",
        run_id: runId,
        chain_id: chainId,
        run_cutoff_time: runCutoffTime,
        is_continuation: true,
        continuation_of: continuationOf,
        started_at: new Date().toISOString(),
        last_heartbeat_at: new Date().toISOString(),
        trigger_source: triggerSource,
        manual_initiator_user_id: manualInitiatorUserId,
      })
      .select("id")
      .single();

    if (insertErr) throw insertErr;
    ledgerId = newLedger.id;
  } else {
    // Acquire lock via ledger (normal run)
    const { data: lockResult, error: lockError } = await supabase.rpc("acquire_daily_sync_lock_for_origin", {
      p_organization_id: orgId,
      p_run_id: runId,
      p_origin: triggerSource,
    });
    if (lockError) throw lockError;

    const lock = lockResult as { acquired: boolean; ledger_id: string; status: string; reason?: string };
    if (!lock.acquired) {
      console.log(`[daily-sync] org=${orgId} skip: ${lock.reason}`);
      return { org_id: orgId, status: lock.status, synced: 0, errors: 0, dead_lettered: 0, timeouts: 0, ledger_id: lock.ledger_id };
    }
    ledgerId = lock.ledger_id;
  }

  let itemsSucceeded = 0;
  let itemsFailed = 0;
  let itemsSkipped = 0;
  /** JC1(a) — reads left running after the ack window. Never a failure. */
  let itemsDispatched = 0;
  const dispatchedItems: string[] = [];
  let deadLetterCount = 0;
  let timeoutCount = 0;

  let cursorLastId: string | null = null;
  let failureReason: string | null = null;
  const errorSummary: Array<{
    work_item_id: string; radicado?: string; error: string; ts: string;
    is_timeout?: boolean; is_dead_letter?: boolean; skip_reason?: string;
  }> = [];

  // ── Fix #3: Per-item timeout tracking across the chain ──
  const itemTimeoutCounts: Record<string, number> = { ...inheritedTimeoutCounts };

  // ── Fix #4: Observability accumulators ──
  const skippedRadicados: string[] = [];
  const skippedReasons: Record<string, number> = {};
  const timeoutItems: string[] = [];

  // Helper to record a skip reason
  function recordSkip(radicado: string | undefined, reason: string) {
    if (radicado) skippedRadicados.push(radicado);
    skippedReasons[reason] = (skippedReasons[reason] || 0) + 1;
  }

  try {
    if (!isContinuation) {
      // Reacquisition rotates run_id, but the initial manifest's chain and
      // cutoff are immutable. Resolve them before selecting any work.
      const bound = await bindDailySourceManifestIdentity(supabase, {
        ledger_id: ledgerId, run_id: runId, organization_id: orgId,
        run_date: bogotaDay(), chain_id: chainId ?? runId,
        run_cutoff_time: runCutoffTime ?? new Date().toISOString(),
      }, { trigger_source: triggerSource, manual_initiator_user_id: manualInitiatorUserId });
      chainId = bound.chain_id;
      runCutoffTime = bound.run_cutoff_time;
    }
    // Preserve historical failures in the tracker. The daily source lease
    // and extraction admission limit attempts for each work item today.
    let allItems = await selectEligibleWorkItems(supabase, orgId, {
      afterId: isContinuation ? resumeAfterId : undefined,
      cutoffTime: runCutoffTime,
    });
    const sourceManifest = await ensureDailySourceManifest(supabase, {
      ledger_id: ledgerId, run_id: runId, organization_id: orgId,
      run_date: bogotaDay(), chain_id: chainId ?? runId,
      run_cutoff_time: runCutoffTime ?? new Date().toISOString(), is_continuation: isContinuation,
    }, allItems);
    if (sourceManifest) {
      const frozenMembers = new Set(sourceManifest.entries.map((entry) => entry.work_item_id));
      allItems = allItems.filter((item) => frozenMembers.has(item.id));
    } else console.warn("[daily-sync] legacy continuation has no source manifest; coverage remains uncertified");
    const expectedTotal = allItems.length;

    console.log(`[daily-sync] org=${orgId} eligible=${expectedTotal} continuation=${isContinuation} overflow=${isOverflow}`);

    // Write ledger RUNNING with expected_total
    await updateLedger(supabase, ledgerId, {
      status: "RUNNING",
      items_targeted: expectedTotal,
      expected_total_items: expectedTotal,
    }, runId);

    // ── Fix #2 & #3: Items that failed/timed-out this round, eligible for intra-round retry ──
    interface FailedItem {
      item: EligibleWorkItem;
      error: string;
      isTimeout: boolean;
      attemptCount: number;
    }

    // Cursor-driven pagination through items, ordered by id ASC
    let cursor: string | undefined = isContinuation ? resumeAfterId : undefined;
    let pageItems: EligibleWorkItem[];
    let processedCount = 0;
    // Track per-item attempt count within this chain invocation
    const itemAttemptCounts: Record<string, number> = {};
    // A burst of transport failures can consume every remaining attempt in
    // a few seconds. Leave unvisited IDs to the existing fenced continuation.
    let consecutiveDispatchFailures = 0;

    do {
      // Budget check BEFORE fetching next page
      if (Date.now() - globalStart > HARD_BUDGET_MS) {
        failureReason = "BUDGET_EXHAUSTED";
        itemsSkipped = expectedTotal - processedCount;
        console.warn(`[daily-sync] org=${orgId} budget exhausted at ${processedCount}/${expectedTotal}`);
        break;
      }

      // Recheck current pause/lifecycle rules while restricting membership to
      // the initial manifest. Newly enabled matters cannot silently enter it.
      pageItems = await selectEligibleWorkItems(supabase, orgId, {
        afterId: cursor, limit: PAGE_SIZE, cutoffTime: runCutoffTime,
        allowedIds: allItems.map((item) => item.id),
      });

      if (pageItems.length === 0) {
        if (processedCount < expectedTotal && !failureReason) {
          failureReason = "PAGINATION_GAP";
          itemsSkipped = expectedTotal - processedCount;
          console.warn(`[daily-sync] PAGINATION_GAP org=${orgId} processed=${processedCount}/${expectedTotal} cursor=${cursor?.slice(0, 8) ?? 'none'}`);
        }
        break;
      }

      // ── Process each item with error isolation ──
      const roundFailures: FailedItem[] = [];

      for (const item of pageItems) {
        // Per-item budget check — the loop now only ever waits out the ack
        // window (JC1(a)), so that is the headroom it must reserve.
        if (consecutiveDispatchFailures >= 3 ||
            Date.now() - globalStart > HARD_BUDGET_MS - (ACK_WINDOW_MS + 5_000)) {
          if (consecutiveDispatchFailures >= 3) {
            console.warn("[daily-sync] transport budget exhausted; continuing from last consumed ID");
          }
          failureReason = "BUDGET_EXHAUSTED";
          itemsSkipped = Math.max(0, expectedTotal - processedCount);
          break;
        }

        const attemptNum = (itemAttemptCounts[item.id] || 0) + 1;
        itemAttemptCounts[item.id] = attemptNum;

        // Check if we've exceeded max attempts for this item in this chain
        if (attemptNum > MAX_ITEM_ATTEMPTS_PER_CHAIN) {
          itemsSkipped++;
          recordSkip(item.radicado, "MAX_ATTEMPTS_EXCEEDED");
          cursorLastId = item.id;
          processedCount++;
          continue;
        }

        try {
          const allowBuscar = buscarBudget.used < buscarBudget.cap;
          const ack = await syncSingleItemWithAck(supabase, item, orgId, ACK_WINDOW_MS, allowBuscar);
          const transportFailure = ack.kind === "error" &&
            (ack.error?.name === "FunctionsFetchError" || ack.error?.message === "Failed to send a request to the Edge Function");
          consecutiveDispatchFailures = transportFailure ? consecutiveDispatchFailures + 1 : 0;
          if (transportFailure) {
            const cause = ack.error?.context;
            // Bounded codes only. Never log request URLs, headers, bodies or secrets.
            const reason = [cause?.name, cause?.code, cause?.cause?.code]
              .filter(v => typeof v === "string" && /^[a-z0-9_]{1,50}$/i.test(v)).join("/") || "unclassified";
            console.warn("[daily-sync] dispatch transport", { runId, reason, consecutiveDispatchFailures });
          }

          if (ack.kind === "dispatched") {
            // JC1(a) — the read is RUNNING upstream and owns its own outcome.
            // It is neither a success, nor a timeout, nor a failure here.
            itemsDispatched++;
            if (item.radicado) dispatchedItems.push(item.radicado);
            continue;
          }
          if (ack.kind === "error") throw ack.error;

          const syncResponse = ack.response;
          
          // Track buscar usage from response
          if (syncResponse?.cpnu_buscar_used) {
            buscarBudget.used++;
            console.log(`[daily-sync] buscar used for ${item.radicado?.slice(0,10)}, budget=${buscarBudget.used}/${buscarBudget.cap}`);
          }
          // If buscar was deferred (stale but cap reached), mark for next run
          if (syncResponse?.cpnu_buscar_deferred) {
            await markNeedsCpnuRefresh(supabase, item.id, true);
            console.log(`[daily-sync] needs_cpnu_refresh=true for ${item.radicado?.slice(0,10)} (buscar cap reached)`);
          } else if (syncResponse?.cpnu_buscar_used) {
            // Buscar was used successfully — clear the flag
            await markNeedsCpnuRefresh(supabase, item.id, false);
          }
          
          itemsSucceeded++;
          // Reset failure counter on success
          await resetItemFailures(supabase, item.id);
          // Reset timeout count on success
          delete itemTimeoutCounts[item.id];
        } catch (err: any) {
          if (err instanceof DailySourceDeferred) {
            // Keep the unfinished item visible. Replays cannot consume another
            // attempt or age the failure counter while the source owns its lease.
            itemsFailed++;
            errorSummary.push({
              work_item_id: item.id, radicado: item.radicado, error: err.message,
              ts: new Date().toISOString(), skip_reason: "DAILY_SOURCE_DEFERRED",
            });
            continue;
          }

          const isTimeout = err.message?.includes("ITEM_TIMEOUT");
          if (isTimeout) {
            timeoutCount++;
            const chainTimeouts = (itemTimeoutCounts[item.id] || 0) + 1;
            itemTimeoutCounts[item.id] = chainTimeouts;
            if (item.radicado) timeoutItems.push(item.radicado);

            // Fix #3: Check if timeout exhausted (3 timeouts across chain)
            if (chainTimeouts >= 3) {
              itemsFailed++;
              recordSkip(item.radicado, "TIMEOUT_EXHAUSTED");
              errorSummary.push({
                work_item_id: item.id,
                radicado: item.radicado,
                error: `TIMEOUT_EXHAUSTED: ${chainTimeouts} timeouts across chain`,
                ts: new Date().toISOString(),
                is_timeout: true,
                skip_reason: "TIMEOUT_EXHAUSTED",
              });
              // Track failure for dead-lettering
              const wasDeadLettered = await trackItemFailure(supabase, item.id, orgId, runId, err.message);
              if (wasDeadLettered) {
                deadLetterCount++;
                errorSummary[errorSummary.length - 1].is_dead_letter = true;
              }
              continue; // Don't retry — will be picked up by overflow pass
            }
          }

          // Collect for intra-round retry
          if (dailyRoundCanRetry(err)) {
            roundFailures.push({
              item,
              error: (err.message || String(err)).substring(0, 200),
              isTimeout,
              attemptCount: attemptNum,
            });
          }

          itemsFailed++;
          errorSummary.push({
            work_item_id: item.id,
            radicado: item.radicado,
            error: (err.message || String(err)).substring(0, 200),
            ts: new Date().toISOString(),
            is_timeout: isTimeout,
            skip_reason: isTimeout ? "TIMEOUT" : "API_ERROR",
          });

          // Track consecutive failure
          const wasDeadLettered = await trackItemFailure(supabase, item.id, orgId, runId, err.message);
          if (wasDeadLettered) {
            deadLetterCount++;
            errorSummary[errorSummary.length - 1].is_dead_letter = true;
            console.warn(`[daily-sync] DEAD-LETTERED item=${item.id.slice(0, 8)} radicado=${item.radicado} after ${DEAD_LETTER_THRESHOLD} consecutive failures`);
          }
        } finally {
          // A dispatched request owns its later outcome, but this loop has
          // consumed the item. `continue` in either branch must advance the
          // cursor without counting the dispatch as a successful ingestion.
          cursorLastId = item.id;
          processedCount++;
        }
      }

      // ── Fix #2: Intra-round retry of failed items (once per item) ──
      if (roundFailures.length > 0 && !failureReason && Date.now() - globalStart < HARD_BUDGET_MS - 15_000) {
        const retryableItems = roundFailures.filter(f => {
          // Don't retry dead-lettered or timeout-exhausted items
          if (f.isTimeout && (itemTimeoutCounts[f.item.id] || 0) >= 3) return false;
          // Check max attempts
          if ((itemAttemptCounts[f.item.id] || 0) >= MAX_ITEM_ATTEMPTS_PER_CHAIN) return false;
          return true;
        });

        if (retryableItems.length > 0) {
          // Fix #3: Apply appropriate backoff delay
          const maxTimeouts = Math.max(...retryableItems.map(f => itemTimeoutCounts[f.item.id] || 0));
          const backoffDelay = maxTimeouts >= 2
            ? TIMEOUT_BACKOFF_MS[1] // 30s for 2nd+ timeout
            : maxTimeouts >= 1
              ? TIMEOUT_BACKOFF_MS[0] // 10s for 1st timeout
              : INTRA_ROUND_RETRY_DELAY_MS; // 5s for non-timeout errors

          // Global deadline check BEFORE sleeping: the backoff plus one more
          // item attempt must still fit inside the budget, otherwise skip the
          // retry round and let the continuation pass handle these items.
          const retryCost = backoffDelay + ITEM_TIMEOUT_MS + 5_000;
          if (Date.now() - globalStart > HARD_BUDGET_MS - retryCost) {
            console.warn(`[daily-sync] org=${orgId} skipping intra-round retry — insufficient budget (${retryCost}ms needed)`);
          } else {
          console.log(`[daily-sync] org=${orgId} intra-round retry: ${retryableItems.length} items, delay=${backoffDelay}ms`);
          await new Promise(r => setTimeout(r, backoffDelay));

          for (const { item } of retryableItems) {
            if (Date.now() - globalStart > HARD_BUDGET_MS - (ITEM_TIMEOUT_MS + 5_000)) {
              failureReason = "BUDGET_EXHAUSTED";
              break;
            }


            const retryAttemptNum = (itemAttemptCounts[item.id] || 0) + 1;
            itemAttemptCounts[item.id] = retryAttemptNum;

            if (retryAttemptNum > MAX_ITEM_ATTEMPTS_PER_CHAIN) continue;

            try {
              const retryAllowBuscar = buscarBudget.used < buscarBudget.cap;
              const retrySyncResponse = await syncSingleItemWithTimeout(supabase, item, orgId, ITEM_TIMEOUT_MS, retryAllowBuscar);
              if (retrySyncResponse?.cpnu_buscar_used) buscarBudget.used++;
              if (retrySyncResponse?.cpnu_buscar_deferred) {
                await markNeedsCpnuRefresh(supabase, item.id, true);
              } else if (retrySyncResponse?.cpnu_buscar_used) {
                await markNeedsCpnuRefresh(supabase, item.id, false);
              }
              // Retry succeeded! Fix counts
              itemsSucceeded++;
              itemsFailed--; // Undo the earlier failure count
              await resetItemFailures(supabase, item.id);
              delete itemTimeoutCounts[item.id];
              // Remove from skipped tracking
              const skipIdx = skippedRadicados.indexOf(item.radicado);
              if (skipIdx >= 0) skippedRadicados.splice(skipIdx, 1);
              console.log(`[daily-sync] org=${orgId} retry SUCCESS for ${item.radicado}`);
            } catch (retryErr: any) {
              if (retryErr instanceof DailySourceDeferred) {
                // A source attempt was sealed or claimed while the scheduler
                // was waiting. Its first unresolved outcome remains in the ledger.
                continue;
              }
              const isRetryTimeout = retryErr.message?.includes("ITEM_TIMEOUT");
              if (isRetryTimeout) {
                timeoutCount++;
                itemTimeoutCounts[item.id] = (itemTimeoutCounts[item.id] || 0) + 1;
                if (item.radicado) timeoutItems.push(item.radicado);
              }
              recordSkip(item.radicado, isRetryTimeout ? "TIMEOUT" : "API_ERROR");
              errorSummary.push({
                work_item_id: item.id,
                radicado: item.radicado,
                error: `RETRY_FAILED: ${(retryErr.message || String(retryErr)).substring(0, 150)}`,
                ts: new Date().toISOString(),
                is_timeout: isRetryTimeout,
                skip_reason: isRetryTimeout ? "TIMEOUT" : "API_ERROR",
              });
              // Item stays as failed — it was already counted
              console.log(`[daily-sync] org=${orgId} retry FAILED for ${item.radicado}: ${retryErr.message?.substring(0, 80)}`);
            }
          }
          }
        }
      }

      cursor = pageItems[pageItems.length - 1]?.id;

      // Progress heartbeat to ledger after each page
      await updateLedger(supabase, ledgerId, {
        status: "RUNNING",
        items_succeeded: itemsSucceeded,
        items_failed: itemsFailed,
        items_skipped: itemsSkipped,
        cursor_last_work_item_id: cursorLastId,
        error_summary: errorSummary.slice(0, 50),
        dead_letter_count: deadLetterCount,
        timeout_count: timeoutCount,
      }, runId);
    } while (pageItems.length === PAGE_SIZE && !failureReason);

    // If budget wasn't exhausted, account for remaining skipped. A DISPATCHED
    // item was processed — it is not pending work and never "skipped".
    if (!failureReason) {
      itemsSkipped = expectedTotal - (itemsSucceeded + itemsFailed + itemsDispatched);
      if (itemsSkipped < 0) itemsSkipped = 0;
    }

    // An accepted or still-running HTTP request is not successful ingestion.
    const finalStatus = failureReason === 'BUDGET_EXHAUSTED'
      ? (isOverflow ? 'BUDGET_OVERFLOW' : 'PARTIAL')
      : dailyCompletion(expectedTotal, itemsSucceeded, itemsFailed, itemsDispatched, itemsSkipped);


    // ── Fix #4: Enriched metadata with skip observability ──
    const enrichedMetadata = {
      run_id: runId,
      chain_id: chainId,
      run_cutoff_time: runCutoffTime,
      duration_ms: Date.now() - globalStart,
      page_size: PAGE_SIZE,
      budget_ms: HARD_BUDGET_MS,
      item_timeout_ms: ITEM_TIMEOUT_MS,
      ack_window_ms: ACK_WINDOW_MS,
      continuation_count: isContinuation ? (continuationOf ? 'chained' : 'first') : 'initial',
      is_overflow: isOverflow,
      items_processed: itemsSucceeded + itemsFailed + itemsDispatched,
      items_dispatched: itemsDispatched,
      dispatched_items: [...new Set(dispatchedItems)].slice(0, 50),
      remaining_estimate: itemsSkipped,
      dead_letter_count: deadLetterCount,
      timeout_count: timeoutCount,
      dead_lettered_excluded: 0,
      // New observability fields
      skipped_radicados: skippedRadicados.slice(0, 50),
      skipped_reasons: skippedReasons,
      timeout_items: [...new Set(timeoutItems)].slice(0, 50),
      // CPNU buscar budget tracking
      cpnu_buscar_used: buscarBudget.used,
      cpnu_buscar_cap: buscarBudget.cap,
    };

    // Final ledger update
    await updateLedger(supabase, ledgerId, {
      status: finalStatus,
      items_succeeded: itemsSucceeded,
      items_failed: itemsFailed,
      items_skipped: itemsSkipped,
      cursor_last_work_item_id: cursorLastId,
      failure_reason: failureReason,
      error_summary: errorSummary.slice(0, 50),
      finished_at: new Date().toISOString(),
      expected_total_items: expectedTotal,
      dead_letter_count: deadLetterCount,
      timeout_count: timeoutCount,
      metadata: enrichedMetadata,
    }, runId);

    // JC1(c) — POLLER HAND-OFF. Anything still in flight converges there; the
    // poller closes orphaned IN_PROGRESS scrapes and seals their outcome.
    if (itemsDispatched > 0) {
      try {
        await supabase.functions.invoke("cpnu-job-poller", {
          body: { _reason: "DAILY_SYNC_HANDOFF", dispatched: itemsDispatched },
        });
      } catch (e) {
        console.warn(`[daily-sync] poller hand-off failed: ${(e as Error).message}`);
      }
    }

    // Auto-demonitor policy
    await runAutoDemonitor(supabase, orgId);

    console.log(`[daily-sync] org=${orgId} done: ${finalStatus} ${itemsSucceeded}✅ ${itemsDispatched}📨 ${itemsFailed}❌ ${itemsSkipped}⏭️ ${deadLetterCount}💀 ${timeoutCount}⏱️ / ${expectedTotal} overflow=${isOverflow}`);
    return {
      org_id: orgId, status: finalStatus, synced: itemsSucceeded, errors: itemsFailed,
      chain_id: chainId, run_cutoff_time: runCutoffTime,
      dispatched: itemsDispatched,
      dead_lettered: deadLetterCount, timeouts: timeoutCount, ledger_id: ledgerId,
      skipped: itemsSkipped, failure_reason: failureReason ?? undefined,
      skipped_radicados: skippedRadicados.slice(0, 50),
      skipped_reasons: skippedReasons,
      timeout_items: [...new Set(timeoutItems)].slice(0, 50),
      item_timeout_counts: itemTimeoutCounts,
    };


  } catch (error: any) {
    // Fatal org-level error
    await updateLedger(supabase, ledgerId, {
      status: "FAILED",
      items_succeeded: itemsSucceeded,
      items_failed: itemsFailed,
      failure_reason: error.message?.substring(0, 500),
      error_summary: errorSummary.slice(0, 50),
      finished_at: new Date().toISOString(),
    }, runId);
    throw error;
  }
}

// ─── Item 5: Sync a single work item with timeout ───

interface SyncItemResponse {
  ok?: boolean;
  code?: string;
  cpnu_buscar_used?: boolean;
  cpnu_buscar_deferred?: boolean;
}

async function syncSingleItemWithTimeout(
  supabase: any, item: EligibleWorkItem, orgId: string, timeoutMs: number, allowBuscar: boolean = true,
): Promise<SyncItemResponse | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  
  try {
    return await syncSingleItem(supabase, item, orgId, controller.signal, allowBuscar);
  } catch (err: any) {
    if (err.name === "AbortError" || controller.signal.aborted) {
      throw new Error(`ITEM_TIMEOUT: sync for ${item.id.slice(0, 8)} exceeded ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * JC1(a) — ACK WINDOW (fire-and-forget).
 *
 * CPNU answers a scraped read at ~28.5s and sometimes ~59s. The orchestrator
 * used to wait for it and abort, so a read that SUCCEEDED server-side was
 * recorded here as a timeout. The callee owns its own persistence
 * (`sealReadOutcome` writes last_synced_at / last_attempted_sync_at next to the
 * provider verdict), so the loop only needs an acknowledgement.
 *
 * If the item answers inside the ack window we use its response as before. If
 * it does not, the call is LEFT RUNNING and the item is reported as DISPATCHED
 * — never as a timeout and never as a failure. `cpnu-job-poller` converges
 * anything still in flight.
 */
type AckOutcome =
  | { kind: "answered"; response: SyncItemResponse | null }
  | { kind: "dispatched" }
  | { kind: "error"; error: any };

function keepRunning(task: Promise<unknown>): void {
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  runtime?.waitUntil?.(task);
}

async function syncSingleItemWithAck(
  supabase: any, item: EligibleWorkItem, orgId: string, ackMs: number, allowBuscar: boolean,
): Promise<AckOutcome> {
  let settled = false;
  const call = syncSingleItem(supabase, item, orgId, undefined, allowBuscar)
    .then((response) => ({ kind: "answered", response } as AckOutcome))
    .catch((error) => ({ kind: "error", error } as AckOutcome))
    .then((o) => {
      settled = true;
      return o;
    });

  const ack = new Promise<AckOutcome>((resolve) =>
    setTimeout(() => resolve({ kind: "dispatched" }), ackMs)
  );

  const first = await Promise.race([call, ack]);
  if (first.kind !== "dispatched" || settled) return settled ? await call : first;

  // This promise also seals the durable source attempt after ingestion. Retain
  // it across the scheduler response; the result still belongs to the callee.
  keepRunning(call);
  return { kind: "dispatched" };
}

// ─── Sync a single work item (acts + pubs) ───

async function syncSingleItem(
  supabase: any, item: EligibleWorkItem, orgId: string, signal?: AbortSignal, allowBuscar: boolean = true,
): Promise<SyncItemResponse | null> {
  return runDailySourceAttempt(supabase, item, () => invokeSingleItem(supabase, item, orgId, signal, allowBuscar));
}

// A database receipt binds this one delivery to a confirmed member of the
// original manifest. A delayed request cannot spend tomorrow's budget.
async function verifyStoredRetry(db: any, body: {
  _stored_retry_day?: string; _stored_retry_attempt?: number; _stored_retry_delivery?: number;
  _stored_retry_nonce?: string; org_id?: string; work_item_id?: string; trigger_source?: string;
}) {
  const { work_item_id: id, org_id: org, _stored_retry_day: day, _stored_retry_attempt: attempt,
    _stored_retry_delivery: seq, _stored_retry_nonce: nonce } = body;
  if (body.trigger_source !== "STORED_RETRY" || !id || !org || !day || day !== bogotaDay()
    || (attempt !== 1 && attempt !== 2) || (seq !== 1 && seq !== 2) || !nonce) return null;
  const key = ["stored_retry_20261211", day, id, attempt, seq].join(":");
  const {data: receipt, error} = await db.from("cron_state").select("value,updated_at").eq("key", key).maybeSingle();
  const age = Date.now() - Date.parse(receipt?.updated_at ?? "");
  const value = receipt?.value;
  if (error || !value || value.nonce !== nonce || value.org !== org || !value.chain_id ||
    !Number.isFinite(age) || age < -5000 || age > 150000) return null;
  const [members, manifest, enrollment, queue, cycle, state] = await Promise.all([
    selectEligibleWorkItems(db, org, { allowedIds: [id], limit: 1 }),
    ensureDailySourceManifest(db, { ledger_id: "", run_id: "", chain_id: value.chain_id, run_date: day,
      organization_id: org, run_cutoff_time: "", is_continuation: true }, []),
    db.from("work_item_provider_enrollment").select("provider_key,enabled").eq("work_item_id",id)
      .eq("organization_id",org).eq("scope","ACTS"),
    db.from("sync_retry_queue").select("id").eq("work_item_id",id).eq("kind","ACT_SCRAPE_RETRY").limit(1),
    db.from("daily_update_cycles").select("channels").eq("work_item_id",id).eq("run_date",day).maybeSingle(),
    db.from("daily_source_attempts").select("status,attempts,next_attempt_at,error_code,result,updated_at")
      .eq("run_date",day).eq("work_item_id",id).eq("organization_id",org).eq("source",value.source).maybeSingle(),
  ]);
  const wi = members[0], a = state.data, acts = cycle.data?.channels?.acts;
  const incremental = retryCause(a,id,value.source);
  if (!wi || wi.id !== id || !manifest || manifest.sha256 !== value.manifest_sha256 ||
    queue.error || queue.data?.length !== 0 || cycle.error || enrollment.error || !enrollment.data ||
    state.error || !a || a.status !== "PENDING" || a.attempts !== attempt || (!incremental&&a.error_code !== "NETWORK_ERROR") ||
    !(Date.parse(a.next_attempt_at) <= Date.now()) || !(Date.parse(a.updated_at) <= Date.parse(receipt.updated_at)) ||
    (acts && !["PARTIAL","FAILED"].includes(acts.status) && !(incremental&&acts.status==="PENDING_UPSTREAM")) ||
    day !== bogotaDay()) return null;
  const flags = [a.result, acts];
  if (flags.some(o => o && (o.commit_uncertain || o.persistence_uncertain || o.persistence_unknown?.length ||
    (o.persistencia_completa === false && !(incremental && o===a.result && moreChanges(o,value.source))) ||
    /COMMIT|PERSIST|UNCERTAIN|UNKNOWN/.test([o.error_code,o.code].join(" "))))) return null;
  const entries = manifest.entries.filter(e => e.work_item_id === id);
  const enabled = entries.filter(e => e.required);
  const expected = wi.workflow_type === "CPACA" ? "samai" : wi.workflow_type === "TUTELA" ? "tutelas" : "cpnu";
  if (expected !== value.source || !enabled.length ||
    entries.some(e => e.circuit !== expected || e.workflow_type !== wi.workflow_type ||
      e.radicado !== wi.radicado.replace(/\D/g, "") || e.enrollment === "missing" ||
      !enrollment.data.some((r: any) => r.provider_key === e.source && r.enabled === e.required))) return null;
  // The stored-only pathway reads CPNU for ordinary workflows and tutelas.
  if (expected === "tutelas" && !enabled.some(e => e.source === "cpnu")) return null;
  return { item: { ...wi, organization_id: org }, unionRequired: expected === "tutelas" && enabled.length > 1,
    deltaResult:incremental?a.result:null };
}

async function invokeSingleItem(
  supabase: any, item: EligibleWorkItem, orgId: string, signal?: AbortSignal, allowBuscar: boolean = true,
  stored?: { unionRequired: boolean; delta?:DeltaRetry },
): Promise<SyncItemResponse | null> {
  // Sync actuaciones
  const { data: syncResult, error: syncError } = await supabase.functions.invoke(
    "sync-by-work-item",
    {
      body: { work_item_id: item.id, _scheduled: true, allow_buscar: allowBuscar,
        ...(stored ? { _stored_acts_only: true, force_refresh: false } : {}),
        ...(stored?.delta ? { _stored_delta_only:stored.delta } : {}) },
      // Scheduled mode in sync-by-work-item requires verified system auth; the
      // service key is not a JWT here, so present the dedicated cron secret.
      headers: Deno.env.get("CRON_SERVICE_KEY") ? { "x-cron-key": Deno.env.get("CRON_SERVICE_KEY") ?? '' } : undefined,
    },
  );
  
  // Check abort between calls
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  
  if (syncError) throw await classifyDailyInvocationError(syncError);
  if (stored?.delta && syncResult?.ok && !confirmedDeltaRetry(stored.delta,item.id,syncResult)) {
    return {...syncResult,ok:false,partial:true,source_complete:false,code:"DELTA_RECEIPT_UNCONFIRMED"};
  }
  const pageAck = stored?.delta && syncResult?.ok===false && syncResult?.delta_page_persisted===true &&
    syncResult.delta_revision===stored.delta.next && syncResult.work_item_id===item.id &&
    syncResult.provider_used===stored.delta.source && syncResult.source_query_attempted===false &&
    ["DELTA_MORE_CHANGES","DELTA_BASELINE_UNVERIFIED"].includes(syncResult.code);
  if (stored && (syncResult?.commit_uncertain || syncResult?.persistence_uncertain ||
    (syncResult?.persistencia_completa === false && !pageAck) || syncResult?.persistence_unknown?.length)) {
    return { ...syncResult, ok:false, code:"PERSISTENCE_UNCONFIRMED" };
  }
  // A CPNU-only ingestion cannot certify both channels of a tutela.
  if (stored?.unionRequired && syncResult?.ok && !(syncResult.source_complete === true &&
    Array.isArray(syncResult.providers_confirmed) &&
    ["cpnu","samai"].every(p => syncResult.providers_confirmed.includes(p)))) {
    return { ...syncResult, ok:false, partial:true, source_complete:false, code:"TUTELA_UNION_PENDING" };
  }

  // JC1(b) — CALLEE OWNS THE STAMP. `sync-by-work-item` writes last_synced_at /
  // last_attempted_sync_at inside `sealReadOutcome`, next to the provider
  // verdict it just recorded. Writing them again from here is how an aborted
  // wait erased a read that had actually succeeded.


  // runDailySourceAttempt owns the fenced semantic verdict. Preserve a real
  // response, including partial/persistence/review evidence, so its ledger
  // records the result rather than replacing it with a transport-shaped error.
  // Estados remain owned by their independent monitors.
  return {
    ...syncResult,
    cpnu_buscar_used: syncResult?.cpnu_buscar_used ?? false,
    cpnu_buscar_deferred: syncResult?.cpnu_buscar_deferred ?? false,
  };
}

// ─── Per-item failure tracking ───

async function trackItemFailure(supabase: any, workItemId: string, orgId: string, runId: string, errorMsg?: string): Promise<boolean> {
  try {
    const { data: existing } = await supabase
      .from("sync_item_failure_tracker")
      .select("consecutive_failures, dead_lettered")
      .eq("work_item_id", workItemId)
      .maybeSingle();

    if (existing?.dead_lettered) return false;

    const newCount = (existing?.consecutive_failures || 0) + 1;
    const shouldDeadLetter = newCount >= DEAD_LETTER_THRESHOLD;

    await supabase
      .from("sync_item_failure_tracker")
      .upsert({
        work_item_id: workItemId,
        organization_id: orgId,
        consecutive_failures: newCount,
        last_failure_at: new Date().toISOString(),
        last_failure_reason: (errorMsg || "unknown").substring(0, 500),
        dead_lettered: shouldDeadLetter,
        dead_lettered_at: shouldDeadLetter ? new Date().toISOString() : null,
        dead_lettered_run_id: shouldDeadLetter ? runId : null,
      }, { onConflict: "work_item_id" });

    return shouldDeadLetter;
  } catch (err) {
    console.warn(`[daily-sync] Failed to track item failure for ${workItemId}:`, err);
    return false;
  }
}

async function resetItemFailures(supabase: any, workItemId: string): Promise<void> {
  try {
    const { data: existing } = await supabase
      .from("sync_item_failure_tracker")
      .select("consecutive_failures")
      .eq("work_item_id", workItemId)
      .maybeSingle();

    if (existing && existing.consecutive_failures > 0) {
      await supabase
        .from("sync_item_failure_tracker")
        .update({
          consecutive_failures: 0,
          dead_lettered: false,
          dead_lettered_at: null,
          dead_lettered_run_id: null,
          reset_at: new Date().toISOString(),
        })
        .eq("work_item_id", workItemId);
    }
  } catch (_nbErr) { /* non-blocking */ }
}

// ─── Ledger update helper ───

async function updateLedger(supabase: any, ledgerId: string, fields: Record<string, any>, runId: string): Promise<void> {
  try {
    const updatePayload: Record<string, any> = {
      updated_at: new Date().toISOString(),
      last_heartbeat_at: new Date().toISOString(),
    };

    if (fields.status) updatePayload.status = fields.status;
    if (fields.items_succeeded !== undefined) updatePayload.items_succeeded = fields.items_succeeded;
    if (fields.items_failed !== undefined) updatePayload.items_failed = fields.items_failed;
    if (fields.items_targeted !== undefined) updatePayload.items_targeted = fields.items_targeted;
    if (fields.items_skipped !== undefined) updatePayload.items_skipped = fields.items_skipped;
    if (fields.expected_total_items !== undefined) updatePayload.expected_total_items = fields.expected_total_items;
    if (fields.cursor_last_work_item_id !== undefined) updatePayload.cursor_last_work_item_id = fields.cursor_last_work_item_id;
    if (fields.failure_reason !== undefined) updatePayload.failure_reason = fields.failure_reason;
    if (fields.error_summary !== undefined) updatePayload.error_summary = fields.error_summary;
    if (fields.finished_at) updatePayload.finished_at = fields.finished_at;
    if (fields.metadata) {
      const { data: existing, error: readError } = await supabase.from("auto_sync_daily_ledger")
        .select("metadata").eq("id", ledgerId).eq("run_id", runId).single();
      if (readError) throw readError;
      updatePayload.metadata = { ...(existing.metadata ?? {}), ...fields.metadata };
    }
    if (fields.dead_letter_count !== undefined) updatePayload.dead_letter_count = fields.dead_letter_count;
    if (fields.timeout_count !== undefined) updatePayload.timeout_count = fields.timeout_count;

    if (fields.status === "RUNNING" && !updatePayload.started_at) {
      updatePayload.started_at = new Date().toISOString();
    }
    if (fields.status === "SUCCESS") {
      updatePayload.completed_at = new Date().toISOString();
    } else if (fields.status) {
      updatePayload.completed_at = null;
    }

    const { data, error } = await supabase.from("auto_sync_daily_ledger").update(updatePayload).eq("id", ledgerId).eq('run_id', runId).select('id');
    if (error) throw error;
    if (!Array.isArray(data) || data.length !== 1) throw new Error('DAILY_LEDGER_FENCED');
  } catch (err) {
    console.warn(`[daily-sync] Ledger update error:`, err);
    throw err;
  }
}

// ─── Auto-demonitor (condensed from original) + Ghost item cleanup ───

async function runAutoDemonitor(supabase: any, orgId: string): Promise<void> {
  try {
    const { data: aiConfig } = await supabase
      .from("atenia_ai_config")
      .select("auto_demonitor_after_404s")
      .eq("organization_id", orgId)
      .maybeSingle();

    const threshold = aiConfig?.auto_demonitor_after_404s ?? 5;
    if (threshold <= 0) return;

    const { data: rawCandidates } = await supabase
      .from("work_items")
      .select("id, radicado, consecutive_404_count, consecutive_failures, last_error_code, last_synced_at, monitoring_enabled")
      .eq("organization_id", orgId)
      .eq("monitoring_enabled", true)
      .gte("consecutive_404_count", threshold);

    const { data: ghostStates } = await supabase
      .from("atenia_ai_work_item_state")
      .select("work_item_id, consecutive_not_found, last_error_code")
      .eq("organization_id", orgId)
      .gte("consecutive_not_found", threshold);

    const rawCandidateIds = new Set((rawCandidates || []).map((c: any) => c.id));
    const ghostOnlyIds = (ghostStates || [])
      .map((g: any) => g.work_item_id)
      .filter((id: string) => !rawCandidateIds.has(id));

    let allCandidates = [...(rawCandidates || [])];

    if (ghostOnlyIds.length > 0) {
      const { data: ghostItems } = await supabase
        .from("work_items")
        .select("id, radicado, consecutive_404_count, consecutive_failures, last_error_code, last_synced_at, monitoring_enabled")
        .in("id", ghostOnlyIds)
        .eq("monitoring_enabled", true);

      if (ghostItems) {
        for (const gi of ghostItems) {
          const state = (ghostStates || []).find((g: any) => g.work_item_id === gi.id);
          if (state) {
            gi.consecutive_404_count = Math.max(gi.consecutive_404_count || 0, state.consecutive_not_found);
            gi.last_error_code = gi.last_error_code || state.last_error_code;
          }
        }
        allCandidates = [...allCandidates, ...ghostItems];
      }
    }

    if (allCandidates.length === 0) return;

    const candidates = await enrichDemonitorCandidates(supabase, allCandidates);

    const candidateIds = candidates.map((c: any) => c.id);
    const { data: pendingRetries } = await (supabase.from("sync_retry_queue") as any)
      .select("work_item_id")
      .in("work_item_id", candidateIds);
    const retryingIds = new Set((pendingRetries || []).map((r: any) => r.work_item_id));

    const toDemonitor = candidates.filter((item: any) => {
      const decision = shouldDemonitor(item, threshold, retryingIds.has(item.id));
      return decision.demonitor;
    });

    if (toDemonitor.length === 0) return;

    const demonitorIds = toDemonitor.map((i: any) => i.id);
    await bulkSetLifecycle(supabase, demonitorIds, {
      newState: "PAUSED",
      reason: "AUTO_DEMONITOR",
      actor: "SYSTEM",
      metadata: { threshold, source: "scheduled-daily-sync" },
    });

    for (const id of demonitorIds) {
      try {
        await supabase
          .from("atenia_ai_work_item_state")
          .update({
            consecutive_not_found: 0,
            consecutive_other_errors: 0,
            last_error_code: "DEMONITORED",
          })
          .eq("work_item_id", id);
      } catch (_nbErr2) { /* non-blocking */ }
    }

    for (const item of toDemonitor.slice(0, 10)) {
      try {
        await supabase.from("atenia_ai_actions").insert({
          organization_id: orgId,
          action_type: "AUTO_DEMONITOR",
          autonomy_tier: "ACT",
          reasoning: `Radicado ${item.radicado || "N/A"}: ${item.consecutive_404_count} 404s consecutivos (umbral: ${threshold}). Ghost items policy aplicada.`,
          target_entity_type: "WORK_ITEM",
          target_entity_id: item.id,
          action_taken: "monitoring_disabled",
          action_result: "SUCCESS",
          evidence: buildAuditEvidence({ item, retryRowPresent: false, threshold }),
        });
      } catch (_nbErr3) { /* non-blocking */ }
    }

    console.log(`[daily-sync] Auto-demonitor: ${toDemonitor.length} items (incl. ${ghostOnlyIds.length} ghost items)`);
  } catch (err) {
    console.warn("[daily-sync] Auto-demonitor error:", err);
  }
}

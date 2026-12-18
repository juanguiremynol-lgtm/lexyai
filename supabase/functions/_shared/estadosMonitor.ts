import { createClient } from "npm:@supabase/supabase-js@2";
import { isCronCaller, CRON_HEADER } from "./cronAuth.ts";
import { publicReadVerdict } from "./publicReadVerdict.ts";
import { samaiAccountingComplete } from "./samaiPublicationAccounting.ts";
import { PP_ESTADOS_WORKFLOWS, SAMAI_ESTADOS_WORKFLOWS } from "./providerRouting.ts";
import { bogotaDay } from "./dailyCompletion.ts";

// One case per hop: larger portfolios resume from the durable queue.
const BATCH_SIZE = 1;
const COOLDOWN_MS = 1_500;
// Must exceed the callee's own PUB_SAFETY_TIMEOUT_MS (110s) so real reads finish.
const ITEM_TIMEOUT_MS = 125_000;
const HOP_ATTEMPTS = 3;
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
};
type Channel = "publicaciones" | "samai_estados";
type ClaimedItem = { work_item_id: string; ordinal: number; lease_token: string };

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

/**
 * XX1(a) — the read must refresh the label it is displayed under.
 * `pp_estado` / `pp_ultima_sync` are what the lawyer's screen shows for the
 * Publicaciones channel. They were written on enrolment and then never again,
 * so matters read successfully yesterday still displayed "error" with a date
 * from May. Every read now restamps them.
 *
 * A routing skip (this source is not in the matter's canonical chain) is NOT a
 * read: it becomes `no_aplica` and must never be shown as a failure.
 */
function ppLabelFromResult(success: boolean, errorCode: string | null, result: Record<string, unknown>): string {
  if (errorCode === "PP_DAILY_PLAN_UNVERIFIED" || errorCode === "PP_DAILY_WINDOW_UNVERIFIED") return "pending";
  if (result.source_complete === false || result.consulta_completa === false) return "pending";
  const signal = String(result.result_code ?? result.outcome ?? errorCode ?? "").toUpperCase();
  if (signal.startsWith("ROUTING_SKIP") || signal.startsWith("SKIP")) return "no_aplica";
  if (signal.includes("PRIVADO")) return "privado";
  if (signal.startsWith("PENDING") || signal === "NO_DATA" || signal === "SCRAPING_INITIATED") return "pending";
  if (signal.includes("NOT_FOUND")) return "no_encontrado";
  return success ? "ok" : "error";
}

// A tutela response may combine PP and SAMAI. Only an independently
// certified empty PP window can survive an incomplete SAMAI inventory.
export function channelVerdict(channel: Channel, result: Record<string, unknown>, common: ReturnType<typeof publicReadVerdict>, transportOK: boolean) {
  const used = result.provider_used;
  const exclusive = used === channel;
  const mixed = used === "publicaciones+samai_estados";
  const unverified = { success: false, code: "PROVIDER_UNRESOLVED", attributed: false, clockEligible: false };
  const window = result.pp_window as Record<string, unknown> | undefined;
  // Stored PP receipts may recheck the same plan within the existing attempt
  // budget. A partial plan never advances either of the source clocks.
  const issuer = "AUTHOR_DESPACHO_NOT_RESOLVED";
  if (channel === "publicaciones" && transportOK && exclusive && !common.success &&
      (common.code === "PP_DAILY_PLAN_UNVERIFIED" || common.code === issuer) &&
      result.code === common.code && result.error_code === common.code &&
      result.ok === false && result.partial === true && result.source_complete === false &&
      result.result_code === "PENDING_UPSTREAM" && result.delta === true &&
      result.trace_source === "CLOUD_DELTA" && result.source_query_attempted === false &&
      result.persistencia_completa === true && result.withheld_count === 0 &&
      Array.isArray(result.errors) && result.errors.length === 0 &&
      result.persistence_uncertain !== true && result.commit_uncertain !== true &&
      window?.daily_plan_complete === false && window.to === bogotaDay()) {
    const trace = result.backend_trace as Record<string, unknown> | undefined;
    const time = result.source_observed_at;
    const changed = result.changed_rows;
    const recentVerified = common.code === "PP_DAILY_PLAN_UNVERIFIED" &&
      result.pp_window_confirmed === true && trace?.consulta_completa === true &&
      typeof changed === "number" && Number.isSafeInteger(changed) && changed >= 0 &&
      window.outcome === (changed === 0 ? "SUCCESS_EMPTY" : "SUCCESS_WITH_DATA");
    // AUTHOR identifies the publishing court. The generic AUTH filter also
    // matches this word. Accept only its precise, zero-write PP response.
    const publisherPending = common.code === issuer && !result.error && result.persistence_unknown == null &&
      result.pp_window_confirmed === false && trace?.consulta_completa === false &&
      window.outcome === "PARTIAL" && window.daily_plan_reason === issuer &&
      changed === 0 && result.inserted_count === 0 && result.verified_count === 0;
    if ((recentVerified || publisherPending) && trace?.consulta_completa_plan_diario === false &&
        typeof trace.backend_run_id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(trace.backend_run_id) &&
        typeof time === "string" && time === trace.intento_observado_en && /(?:Z|[+-]\d\d:\d\d)$/.test(time) &&
        Date.parse(time) <= Date.now() && bogotaDay(new Date(time)) === window.to) {
      return { success: false, code: common.code, attributed: true, clockEligible: false, recentVerified, retryPlan: true };
    }
  }
  const samaiOnlyPending = transportOK && mixed && result.error_code === "SAMAI_INVENTORY_INCOMPLETE" &&
    result.result_code === "PENDING_UPSTREAM" && result.pending_upstream === true && result.inserted_count === 0 &&
    Array.isArray(result.errors) && result.errors.length === 0 && window?.outcome === "SUCCESS_EMPTY";
  if (channel === "publicaciones" && (exclusive || mixed) && (common.success || samaiOnlyPending)) {
    const trace = result.backend_trace as Record<string, unknown> | undefined;
    const observed = mixed ? trace?.intento_observado_en : result.source_observed_at;
    const sourceTime = typeof observed === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(observed) ? Date.parse(observed) : NaN;
    const now = new Date();
    const day = bogotaDay(now);
    const recentVerified = (result.source_complete === true || samaiOnlyPending) && trace?.consulta_completa === true &&
      typeof trace.backend_run_id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(trace.backend_run_id) &&
      Number.isFinite(sourceTime) && sourceTime <= now.getTime() && bogotaDay(new Date(sourceTime)) === day &&
      window?.to === day && ["SUCCESS_EMPTY", "SUCCESS_WITH_DATA"].includes(String(window.outcome));
    const planVerified = recentVerified && window?.daily_plan_complete === true && trace?.consulta_completa_plan_diario === true;
    return { success: planVerified, code: planVerified ? null : recentVerified ? "PP_DAILY_PLAN_UNVERIFIED" : "PP_DAILY_WINDOW_UNVERIFIED",
      attributed: true, clockEligible: exclusive, recentVerified, retryPlan: recentVerified && !planVerified };
  }
  if (exclusive) return { success: common.success, code: common.code, attributed: true, clockEligible: true };
  if (!mixed) return unverified;
  if (channel === "samai_estados") {
    const summary = result.samai_estados_summary as Record<string, unknown> | undefined;
    if (summary?.called !== true) return unverified;
    if (typeof summary.error === "string" && summary.error.trim()) {
      return { success: false, code: summary.error.trim().slice(0, 200), attributed: true, clockEligible: false };
    }
    if (summary.source_query_complete !== true || summary.contract_mismatch === true || !samaiAccountingComplete(summary)) {
      return { success: false, code: "SAMAI_INVENTORY_INCOMPLETE", attributed: true, clockEligible: false };
    }
    if (!["SUCCESS", "EMPTY"].includes(String(summary.status)) || ![200, 404].includes(Number(summary.http_status))) return unverified;
  } else {
    const trace = result.backend_trace as Record<string, unknown> | undefined;
    if (trace?.estado === "PARCIAL" && common.code?.startsWith("PP_")) {
      return { success: false, code: common.code, attributed: true, clockEligible: false };
    }
    return unverified;
  }
  // Preserve aggregate persistence and failure barriers. The combined response
  // supplies no independent source-attempt clock.
  return common.success ? { success: true, code: null, attributed: true, clockEligible: false } : unverified;
}

export async function runEstadosMonitor(req: Request, channel: Channel): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...corsHeaders,
    "X-Andromeda-Monitor-Revision": channel === "publicaciones" ? "pp-stored-publisher-20261218" : "stored-scopes-20261215" } });
  if (req.method !== "POST") return response({ error: "Método no permitido" }, 405);
  if (!isCronCaller(req)) return response({ error: "No autorizado" }, 401);
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const cronKey = Deno.env.get("CRON_SERVICE_KEY");
  if (!url || !serviceKey || !cronKey) return response({ error: "Configuración interna incompleta" }, 500);
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const body = await req.json().catch(() => ({})) as { run_id?: string; depth_remaining?: number };
  let runId = body.run_id;
  if (!runId) {
    const workflows = channel === "publicaciones" ? PP_ESTADOS_WORKFLOWS : SAMAI_ESTADOS_WORKFLOWS;
    const runDate = bogotaDay();
    const { data: claim, error: claimError } = await db.rpc("start_public_monitor_run", {
      _channel: channel, _run_date: runDate, _workflows: [...workflows],
    });
    if (claimError) {
      // A rejected claim means NO matter was read today. Never silent: the
      // cron row says "succeeded" because the HTTP request was sent.
      console.error(`[estadosMonitor] claim rejected for ${channel} ${runDate}:`, claimError.message);
      await db.from("system_health_events").insert({
        service: "ESTADOS_SYNC", status: "ERROR",
        message: `Corrida diaria de ${channel} no iniciada: ${claimError.message}`,
        metadata: { channel, run_date: runDate, attempted: 0, kind: "RUN_NOT_STARTED" },
      });
      return response({ error: claimError.message, attempted: 0 }, 500);
    }
    const claimedRun = claim?.[0];
    if (!claimedRun?.acquired) return response({ ok: true, skipped: "single_flight" });
    runId = claimedRun.run_id;
  }
  if (!runId) return response({ error: "No se pudo identificar la corrida" }, 500);
  if (channel === "samai_estados") {
    const { data: breaker, error: breakerError } = await db.rpc("peek_samai_estados_breaker");
    if (breakerError) return response({ error: "PROVIDER_BREAKER_UNAVAILABLE", run_id: runId }, 503);
    if (breaker?.[0]?.paused) return response({ ok: false, pending: true, run_id: runId,
      error: "PROVIDER_BREAKER_OPEN", retry_at: breaker[0].retry_at });
  }
  const { data: claimed, error: batchError } = await db.rpc("claim_public_monitor_items", {
    _run_id: runId, _channel: channel, _limit: BATCH_SIZE,
  });
  if (batchError) return response({ error: batchError.message }, 500);
  for (const item of (claimed ?? []) as ClaimedItem[]) {
    let success = false;
    let retryable = true;
    let transportOK = false;
    let waitingForAdmission = false;
    let errorCode: string | null = null;
    let result: Record<string, unknown> = {};
    try {
      // Per-item timeout so one hanging read cannot push the hop past the edge wall-clock.
      const sync = await fetch(`${url}/functions/v1/sync-publicaciones-by-work-item`, {
        method: "POST", headers: { "Content-Type": "application/json", [CRON_HEADER]: cronKey },
        body: JSON.stringify({ work_item_id: item.work_item_id, _scheduled: true,
          ...(channel === 'samai_estados' ? { _monitor_channel: 'samai_estados' } : {}) }),
        signal: AbortSignal.timeout(ITEM_TIMEOUT_MS),
      });
      transportOK = sync.ok;
      result = await sync.json().catch(() => ({ http_status: sync.status }));
      waitingForAdmission = channel === "samai_estados" && sync.status === 409 &&
        result.ok === false && result.code === "SAMAI_STORED_ONLY_NO_TERMINAL_ADMISSION" &&
        result.error === result.code && result.source_query_attempted !== true;
      const verdict = publicReadVerdict(transportOK, result, sync.status);
      success = verdict.success;
      retryable = verdict.retryable;
      errorCode = verdict.code;
    } catch (error) { errorCode = error instanceof Error ? error.message.slice(0, 200) : "SYNC_FAILED"; }
    const providerMessage = String((result.samai_estados_summary as Record<string, unknown> | undefined)?.error ?? "");
    const daily = result.daily_update as Record<string, unknown> | undefined;
    if (result.result_code === "DAILY_UPDATE_ALREADY_STARTED" && result.deduplicated === true && daily?.admitted === false) {
      const next = Date.parse(String(daily.next_eligible_at ?? ""));
      const retryAt = new Date(Number.isFinite(next) ? next : Date.now() + 30 * 60_000).toISOString();
      const { data: deferred, error: deferError } = await db.rpc("defer_public_monitor_read", {
        _run_id: runId, _work_item_id: item.work_item_id, _lease_token: item.lease_token,
        _retry_at: retryAt, _result: result,
      });
      if (deferError || deferred !== true) return response({ error: "READ_DEFER_FAILED", run_id: runId }, 503);
      // This gate performed no source read: preserve its pending evidence,
      // attempt budget and both the source-success and source-attempt clocks.
      continue;
    }
    if (channel === "samai_estados" && providerMessage.startsWith("PROVIDER_BREAKER_")) {
      const retryText = providerMessage.startsWith("PROVIDER_BREAKER_OPEN:") ? providerMessage.slice("PROVIDER_BREAKER_OPEN:".length) : "";
      const breakerCode = providerMessage.startsWith("PROVIDER_BREAKER_OPEN:") ? "PROVIDER_BREAKER_OPEN" : providerMessage;
      const retryAt = Number.isFinite(Date.parse(retryText)) ? new Date(retryText).toISOString() : new Date(Date.now() + 60_000).toISOString();
      const { data: deferred, error: deferError } = await db.rpc("defer_public_monitor_for_breaker", {
        _run_id: runId, _work_item_id: item.work_item_id, _lease_token: item.lease_token, _retry_at: retryAt, _error_code: breakerCode,
      });
      if (deferError || deferred !== true) return response({ error: "BREAKER_DEFER_FAILED", run_id: runId }, 503);
      return response({ ok: false, pending: true, error: breakerCode, retry_at: retryAt, run_id: runId });
    }
    // SAMAI and PP start concurrently. A tutela may have to wait for the
    // shared pubs admission. Use the existing bounded retry budget and do
    // not attribute a provider call, set a source clock or invent a receipt.
    const scoped = waitingForAdmission
      ? { success:false, code:"SAMAI_STORED_ONLY_NO_TERMINAL_ADMISSION", attributed:false,
          clockEligible:false, retryPlan:true, recentVerified:false }
      : channelVerdict(channel, result, {success, retryable, code: errorCode}, transportOK);
    result = { ...result, monitor_evidence: { channel, attributed: scoped.attributed, common_error_code: errorCode,
      ...(channel === "publicaciones" ? { recent_window_verified: scoped.recentVerified === true, daily_plan_verified: scoped.success } : {}) } };
    success = scoped.success;
    if (scoped.retryPlan) retryable = true;
    errorCode = scoped.code;
    const { data: sealed, error: sealError } = await db.rpc("finish_public_monitor_item", {
      _run_id: runId, _work_item_id: item.work_item_id, _lease_token: item.lease_token,
      _success: success, _retryable: retryable, _error_code: errorCode, _result: result,
    });
    if (sealError || sealed !== true) return response({ error: sealError?.message ?? "Lease expired before completion", run_id: runId }, 503);
    const label = scoped.attributed ? ppLabelFromResult(success, errorCode, result) : "pending";
    const stampedAt = new Date().toISOString();
    const patch: Record<string, unknown> = !scoped.clockEligible || result.reused_completed_read === true || result.source_query_attempted === false ? {} : {
      // YY4 — every attempt moves the attempt clock, whatever the outcome.
      last_sync_attempt_at: stampedAt,
    };
    // `scrape_status` / `last_scrape_at` are SOURCE-AGNOSTIC columns owned by
    // the main actuaciones sync path, and they drive the monitoring badge, the
    // dead-letter panel and the master-sync failed queue. An estados-channel
    // read is ONE channel: letting it stamp them made a matter whose
    // actuaciones synced fine that morning show up red because Publicaciones
    // or SAMAI answered empty. This monitor only reports on its own channel.

    if (channel === "publicaciones" && result.source_only !== "samai_estados") {
      patch.pp_estado = label;
      // A skip is not a read: it may relabel, but it must not move the clock.
      if (success && scoped.clockEligible && result.reused_completed_read !== true && result.source_query_attempted !== false) patch.pp_ultima_sync = stampedAt;
    }
    if (Object.keys(patch).length) {
      const { error: labelError } = await db.from("work_items").update(patch).eq("id", item.work_item_id);
      if (labelError) console.error("[estadosMonitor] no se pudo refrescar el estado de lectura", labelError.message);
    }
  }

  const { data: finish, error: finishError } = await db.rpc("finish_public_monitor_hop", { _run_id: runId, _channel: channel });
  if (finishError) return response({ error: finishError.message }, 500);
  const state = finish?.[0];
  if (state?.remaining_count > 0 && state.depth_remaining > 0 && (claimed ?? []).length > 0) {
    const nextHop = async () => {
      const endpoint = channel === "publicaciones" ? "scheduled-publicaciones-monitor" : "scheduled-samai-estados-monitor";
      // Retry transient hop failures (e.g. gateway 504). Batch claims are leased,
      // so a retry never double-processes an item the previous hop already took.
      for (let attempt = 1; attempt <= HOP_ATTEMPTS; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, COOLDOWN_MS * attempt));
        try {
          const next = await fetch(`${url}/functions/v1/${endpoint}`, {
            method: "POST", headers: { "Content-Type": "application/json", [CRON_HEADER]: cronKey },
            body: JSON.stringify({ run_id: runId, depth_remaining: state.depth_remaining }),
          });
          if (next.ok) return;
          console.error(`[${endpoint}] chained hop failed: ${next.status} (attempt ${attempt}/${HOP_ATTEMPTS})`);
          if (next.status < 500) return;
        } catch (error) {
          console.error(`[${endpoint}] chained hop error (attempt ${attempt}/${HOP_ATTEMPTS})`, error instanceof Error ? error.message : error);
        }
      }
    };
    const runtime = (globalThis as { EdgeRuntime?: { waitUntil(promise: Promise<unknown>): void } }).EdgeRuntime;
    if (runtime) runtime.waitUntil(nextHop()); else await nextHop();
  }
  // Run finished: refresh informative Fijacion-Estado coverage signals (open on
  // absence, resolve when the publication arrives). Never pauses monitoring.
  if (channel === "publicaciones" && !(state?.remaining_count > 0)) {
    const { error: covErr } = await db.rpc("refresh_estados_fijacion_coverage_signals" as never);
    if (covErr) console.error("[estadosMonitor] coverage signals", covErr.message);
  }
  return response({ ok: state?.status === "OK", accepted: true, run_id: runId, channel, ...state });
}

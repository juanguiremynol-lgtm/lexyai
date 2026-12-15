/** Bounded retry drain. Cadence: due-only every 5 min 12:02–15:57 UTC (job 67, EXISTS-gated) plus 16:30 final call (job 95). */
import { secondsUntil } from "../_shared/dailyUpdateGate.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { requirePrivilegedCaller } from "../_shared/privilegedCaller.ts";
import { resolveRetryTargets, retrySlots } from "./slots.ts";
import { claimRetrySlot } from "./claimSlot.ts";
import { dispatchRetry } from "../_shared/retryDispatch.ts";
import { breakerDeferral, dailyLimitCode, ppDurableDeferral, retryOutcome, samaiStoredBatchDeferral } from "../_shared/retryOutcome.ts";
import { isExclusiveSamaiPublication, retryItemDisposition, samaiEnrollmentDecision } from "../_shared/retryEligibility.ts";
import { publicationDailyDeferral } from "./dailyPublication.ts";

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...corsHeaders, "X-Andromeda-Retry-Version":"2026-12-15.pause2" } });
  const gate = await requirePrivilegedCaller(req, corsHeaders);
  if (!gate.ok && gate.response) return gate.response;
  const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status,
    headers: { ...corsHeaders, "Content-Type": "application/json" } });
  if (!url || !key) return json({ ok: false, error: "MISSING_ENV" }, 500);
  const db = createClient(url, key);
  const start = Date.now(), results: unknown[] = [];
  // Reserve both first-query channels and both recovery channels. Claim only
  // immediately before execution; timeout never locks a batch of unused work.
  // Two cheap follow-up slots for already admitted PP runs (GET /runs only,
  // no new extraction) run first and never take the extraction slots, so
  // historical recoveries cannot starve them and they cannot starve first
  // queries or actuaciones. A privileged caller may target exactly one PP
  // follow-up or ACT retry task; both use the canonical claim, lease and finish.
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  const selection = resolveRetryTargets(body);
  if (!selection.ok) return json({ ok: false, error: "INVALID_RETRY_TARGET" }, 400);
  // followup mode: ONLY follow-up slots, by construction (no extraction).
  const followupOnly = body?.mode === "followup";
  const slots = retrySlots(selection.targets, followupOnly);
  try {
    for (const [kind, initial] of slots) {
      if (Date.now() - start > 100_000) break;
      const { data, error } = await claimRetrySlot(db, [kind, initial], selection.targets);
      if (error) throw error;
      const task = data?.[0];
      if (!task?.lease_token) { if (followupOnly) break; continue; }
      const traceId = crypto.randomUUID();
      const { data: item, error: itemError } = await db.from("work_items")
        .select("id,monitoring_enabled,scraping_enabled,lifecycle_state,deleted_at,workflow_type").eq("id", task.work_item_id).maybeSingle();
      if (itemError) throw itemError;
      let outcome: "SUCCESS" | "RETRY" | "EXHAUSTED" | "INELIGIBLE" | "DEFERRED" = "RETRY";
      let code: string | null = null;
      let result: Record<string, unknown> = { trace_id: traceId };
      let delaySeconds = kind === "PUB_RETRY" ? 86400 : 900;
      const disposition = retryItemDisposition(item);
      if (disposition === "MISSING" || disposition === "DELETED") {
        outcome = "INELIGIBLE"; code = disposition === "MISSING" ? "ITEM_NOT_FOUND" : "ITEM_DELETED";
      } else if (disposition === "PAUSED") {
        outcome = "DEFERRED"; code = "MONITORING_PAUSED"; delaySeconds = 86400;
      } else if (item?.scraping_enabled === false && initial !== "pp_poll") {
        // A PP receipt poll can only read a previously admitted run.
        // finish_sync_retry accepts a closed set of deferral codes.
        // Persist the specific switch separately from the pause category.
        outcome = "DEFERRED"; code = "MONITORING_PAUSED"; delaySeconds = 86400;
        result = { trace_id:traceId, reason:"SCRAPING_DISABLED", source_query_attempted:false };
      } else if (task.attempt >= task.max_attempts) {
        outcome = "EXHAUSTED"; code = task.last_error_code ?? "RETRY_EXHAUSTED";
      } else {
        try {
          // CPACA publications use SAMAI Estados exclusively. Do not let the
          // generic retry route bypass this matter's source enrolment.
          if (item && isExclusiveSamaiPublication(kind, item.workflow_type)) {
            const { data: enrollment, error: enrollmentError } = await db.from("work_item_provider_enrollment")
              .select("enabled").eq("work_item_id", task.work_item_id).eq("provider_key", "samai_estados")
              .eq("scope", "PUBS").maybeSingle();
            const enrollmentDecision = samaiEnrollmentDecision(enrollmentError, enrollment);
            if (enrollmentDecision === "UNAVAILABLE") {
              outcome = "DEFERRED"; code = "SOURCE_ENROLLMENT_UNAVAILABLE"; delaySeconds = 130;
            } else if (enrollmentDecision === "DISABLED") {
              outcome = "INELIGIBLE"; code = "SOURCE_NOT_ENABLED";
            } else {
              const { data: breaker, error: breakerError } = await db.rpc("peek_samai_estados_breaker");
              if (breakerError || breaker?.[0]?.paused) {
                outcome = "DEFERRED";
                code = breakerError ? "PROVIDER_BREAKER_UNAVAILABLE" : "PROVIDER_BREAKER_OPEN";
                const retryAt = Date.parse(breaker?.[0]?.retry_at ?? "");
                delaySeconds = Number.isFinite(retryAt) ? Math.max(5, Math.min(1800, Math.ceil((retryAt-Date.now())/1000))) : 130;
              }
            }
          }
          // One logical update per matter per Bogotá day: publication retries
          // defer to their durable monitor. Acts reach the callee even when a
          // cycle exists: terminal cycles may ingest a certified stored read,
          // and its fenced admission recovers an abandoned STARTED lease.
          if (outcome === "RETRY" && initial !== "pp_poll" && kind !== "ACT_SCRAPE_RETRY") {
            const { data: peek, error: peekError } = await db.rpc("peek_daily_update", {
              _work_item_id: task.work_item_id, _channel: "pubs" });
            if (peekError) {
              outcome = "DEFERRED"; code = "DAILY_ADMISSION_UNAVAILABLE"; delaySeconds = 300;
            } else {
              const dailyDeferral = publicationDailyDeferral(peek);
              if (dailyDeferral) {
                outcome = "DEFERRED"; code = dailyDeferral.code; delaySeconds = secondsUntil(dailyDeferral.nextEligibleAt);
              }
            }
          }
          if (outcome === "INELIGIBLE" || outcome === "DEFERRED") {
            result = { trace_id: traceId, error_code: code };
          } else {
          const response = await dispatchRetry(url, key, kind === "ACT_SCRAPE_RETRY"
            ? "sync-by-work-item" : "sync-publicaciones-by-work-item", task.work_item_id, task.id, traceId);
          const payload = await response.json().catch(() => null);
          const decision = retryOutcome(response.status, payload);
          outcome = decision.outcome; code = decision.code;
          // Close the race where the shared breaker opens after the peek but
          // before the adapter acquires a permit.
          const deferred = item && isExclusiveSamaiPublication(kind, item.workflow_type) ? breakerDeferral(payload) : null;
          if (deferred) { outcome = "DEFERRED"; code = deferred.code; delaySeconds = deferred.delaySeconds; }
          // Only a durable PP admission can defer without consuming attempts;
          // its original admission timestamp puts a hard bound on polling.
          const ppDeferred = kind === "PUB_RETRY" ? ppDurableDeferral(payload) : null;
          if (ppDeferred?.terminal) { outcome = "EXHAUSTED"; code = ppDeferred.code; }
          else if (ppDeferred) { outcome = "DEFERRED"; code = ppDeferred.code; delaySeconds = ppDeferred.delaySeconds; }
          const samaiDeferred=kind==='ACT_SCRAPE_RETRY'?samaiStoredBatchDeferral(payload):null;
          if(samaiDeferred?.terminal){outcome='EXHAUSTED';code=samaiDeferred.code;}
          else if(samaiDeferred){outcome='DEFERRED';code=samaiDeferred.code;delaySeconds=samaiDeferred.delaySeconds;}
          // Race with another caller: the function's atomic barrier refused it.
          if (payload?.status === "DAILY_LIMIT") {
            outcome = "DEFERRED"; code = dailyLimitCode(payload);
            delaySeconds = secondsUntil(payload?.daily_update?.next_eligible_at);
          }
          result = { trace_id: traceId, http_status: response.status, response: payload };
          }
        } catch {
          code = "INVOCATION_TIMEOUT";
          result = { trace_id: traceId, error_code: code };
        }
      }
      const { data: committed, error: finishError } = await db.rpc("finish_sync_retry", {
        p_id: task.id, p_token: task.lease_token, p_outcome: outcome, p_error: code,
        p_result: result, p_delay_seconds: delaySeconds,
      });
      if (finishError) throw finishError;
      if (!committed) throw new Error("RETRY_LEASE_LOST");
      results.push({ task_id: task.id, work_item_id: task.work_item_id, trace_id: traceId, slot: initial === "pp_poll" ? "pp_poll" : kind, attempt_before: task.attempt, outcome, code });
    }
    if (followupOnly) return json({ ok: true, revision: "retry-pp-cause-20261206", mode: "followup", processed: results.length, results });
    // No synthetic work-item SUCCESS timestamp: the provider ingestion owns it.
    const queueAgeTargetHours = 48;
    const { count: overdueInitial, error: slaError } = await db.from("sync_retry_queue")
      .select("id", { count: "exact", head: true }).eq("attempt", 0)
      .lt("created_at", new Date(Date.now() - queueAgeTargetHours * 3600_000).toISOString());
    if (slaError) throw slaError;
    return json({
      ok: true, revision: "retry-pp-cause-20261206", processed: results.length, results,
      queue_age: {
        target_hours: queueAgeTargetHours,
        open_tasks_with_zero_counted_attempts_over_target: overdueInitial,
        target_met: overdueInitial === null ? null : overdueInitial === 0,
        includes_deferred_tasks: true,
      },
      source_first_query_sla: "NOT_EVALUATED",
      source_daily_coverage: "NOT_EVALUATED",
      // Existing callers receive their original fields and an explicit scope.
      sla_scope: "QUEUE_AGE_ONLY",
      first_query_target_hours: queueAgeTargetHours, overdue_initial_queries: overdueInitial,
      sla_met: overdueInitial === 0,
    });
  } catch (error) {
    console.error("[retry] drain failed", error instanceof Error ? error.message : "unknown");
    return json({ ok: false, error: "RETRY_DRAIN_FAILED", results }, 500);
  }
});

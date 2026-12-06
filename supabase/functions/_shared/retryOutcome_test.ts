import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { breakerDeferral, dailyLimitCode, ppDurableDeferral, retryOutcome, samaiStoredBatchDeferral } from "./retryOutcome.ts";

Deno.test('stored SAMAI pages defer the existing queue without spending provider retries',()=>{
  const now=Date.parse('2026-01-01T12:00:00Z');
  const payload={pending_upstream:true,code:'SAMAI_STORED_BATCH_PENDING',provider_used:'samai',
    samai_batch_recovery:{run:'00000000-0000-4000-8000-000000000001',prepared_at:'2026-01-01T11:00:00Z',verified_pages:3,expected_pages:7}};
  assertEquals(samaiStoredBatchDeferral(payload,now),{delaySeconds:60,code:'SAMAI_STORED_BATCH_PENDING'});
  assertEquals(samaiStoredBatchDeferral({...payload,provider_used:'cpnu'},now),null);
  assertEquals(samaiStoredBatchDeferral({...payload,samai_batch_recovery:{...payload.samai_batch_recovery,verified_pages:8}},now),null);
  assertEquals(samaiStoredBatchDeferral(payload,now+5*3600_000),{terminal:true,code:'SAMAI_STORED_RECOVERY_STALLED'});
});

Deno.test("a denied shared permit is deferred; real upstream errors consume a retry", () => {
  const payload = { samai_estados_summary: { error: "PROVIDER_BREAKER_OPEN:2999-01-01T00:00:00Z" } };
  assertEquals(breakerDeferral(payload), { code: "PROVIDER_BREAKER_OPEN", delaySeconds: 1800 });
  assertEquals(breakerDeferral({ samai_estados_summary: { error: "HTTP 502" } }), null);
  assertEquals(retryOutcome(200, { ok: false, result_code: "PENDING_UPSTREAM" }).outcome, "RETRY");
  assertEquals(breakerDeferral({ samai_estados_summary: { error: "PROVIDER_BREAKER_UNAVAILABLE" } }), { code: "PROVIDER_BREAKER_UNAVAILABLE", delaySeconds: 130 });
});

Deno.test("HTTP failures retain the callee's bounded source cause", () => {
  assertEquals(retryOutcome(500, { ok: false, code: "SAMAI_STORED_SOURCE_INCOMPLETE" }),
    { outcome: "RETRY", code: "SAMAI_STORED_SOURCE_INCOMPLETE" });
  assertEquals(retryOutcome(409, { ok: false, code: "SAMAI_STORED_SNAPSHOT_CHANGED" }),
    { outcome: "RETRY", code: "SAMAI_STORED_SNAPSHOT_CHANGED" });
  assertEquals(retryOutcome(500, { ok: false, code: "unsafe detail" }),
    { outcome: "RETRY", code: "INVOCATION_FAILED" });
  assertEquals(retryOutcome(500, null), { outcome: "RETRY", code: "INVOCATION_FAILED" });
  assertEquals(retryOutcome(401, { ok: false, code: "SAMAI_STORED_SOURCE_INCOMPLETE" }),
    { outcome: "RETRY", code: "CALLER_UNAUTHORIZED" });
});

Deno.test("PP plan completeness gates queue success and stored causes survive daily dedupe", () => {
  assertEquals(retryOutcome(200, { ok: true, status: "EMPTY", errors: [], pp_window: { daily_plan_complete: false } }),
    { outcome: "RETRY", code: "PP_DAILY_PLAN_UNVERIFIED" });
  assertEquals(retryOutcome(200, { ok: true, status: "EMPTY", errors: [], pp_window: { daily_plan_complete: null } }),
    { outcome: "RETRY", code: "PP_DAILY_PLAN_UNVERIFIED" });
  assertEquals(retryOutcome(200, { ok: true, status: "EMPTY", errors: [], pp_window: { daily_plan_complete: true } }),
    { outcome: "SUCCESS", code: null });
  assertEquals(retryOutcome(200, { ok: true, errors: [] }), { outcome: "SUCCESS", code: null });
  assertEquals(dailyLimitCode({ code: "DAILY_UPDATE_ALREADY_STARTED", error_code: "PP_STORED_READ_INCOMPLETE" }),
    "PP_STORED_READ_INCOMPLETE");
  assertEquals(dailyLimitCode({ code: "DAILY_UPDATE_ALREADY_STARTED", error_code: "unsafe detail" }),
    "DAILY_UPDATE_ALREADY_STARTED");
  assertEquals(dailyLimitCode({ code: "DAILY_UPDATE_ALREADY_STARTED", daily_update: { existing: {
    error_code: "PP_RUN_PARCIAL: ENUMERACION_CON_PUBLICACIONES_PARCIAL" } } }),
    "PP_RUN_PARCIAL: ENUMERACION_CON_PUBLICACIONES_PARCIAL");
});

Deno.test("source disabled after the queue check is excluded without a provider retry", () => {
  assertEquals(retryOutcome(200, { ok: false, status: "SKIPPED", result_code: "ROUTING_SKIP_SOURCE_DISABLED" }),
    { outcome: "INELIGIBLE", code: "SOURCE_NOT_ENABLED" });
  assertEquals(retryOutcome(503, { ok: false, status: "SKIPPED", result_code: "ROUTING_SKIP_SOURCE_DISABLED" }).outcome,
    "RETRY");
});

Deno.test('an unresolved hearing handoff stops identical retries without closing the review', () => {
  assertEquals(retryOutcome(200, {
    ok: false, partial: true, source_complete: true, code: 'POST_INGEST_EFFECTS_PENDING',
    hearing_document_review: { count: 1, only_unresolved_effect: true },
  }), { outcome: 'INELIGIBLE', code: 'HEARING_DOCUMENT_REVIEW_REQUIRED' });
  assertEquals(retryOutcome(200, {
    ok: false, partial: true, source_complete: true, code: 'POST_INGEST_EFFECTS_PENDING',
    hearing_document_review: { count: 1, only_unresolved_effect: false },
  }), { outcome: 'RETRY', code: 'POST_INGEST_EFFECTS_PENDING' });
});

Deno.test('PP durable admission defers without spending attempts until its fixed deadline', () => {
  const now = Date.parse('2026-10-28T18:00:00Z');
  const payload = {pending_upstream:true,backend_trace:{backend_run_id:'21e9c43b-f2fd-4bb3-9247-01169937cad8',estado:'EN_CURSO',backend_admitted_at:'2026-10-28T17:00:00Z'}};
  assertEquals(ppDurableDeferral(payload, now), {code:'PP_RUN_PENDING',delaySeconds:1800});
  // Past 24h: observable overdue follow-up, still no attempt and no new extraction.
  assertEquals(ppDurableDeferral({...payload,backend_trace:{...payload.backend_trace,backend_admitted_at:'2026-10-27T18:00:00Z'}}, now), {code:'PP_RUN_OVERDUE',delaySeconds:21600});
  // Near the 72h cap the delay never overshoots it.
  assertEquals(ppDurableDeferral({...payload,backend_trace:{...payload.backend_trace,backend_admitted_at:'2026-10-25T19:00:00Z'}}, now), {code:'PP_RUN_OVERDUE',delaySeconds:3600});
  // At 72h the follow-up ends terminally and visibly.
  assertEquals(ppDurableDeferral({...payload,backend_trace:{...payload.backend_trace,backend_admitted_at:'2026-10-25T18:00:00Z'}}, now), {terminal:true,code:'PP_RUN_FOLLOWUP_EXPIRED'});
  assertEquals(ppDurableDeferral({...payload,backend_trace:{...payload.backend_trace,backend_run_id:'invalid'}}, now), null);
  assertEquals(ppDurableDeferral({...payload,backend_trace:{...payload.backend_trace,estado:'PARCIAL'}}, now), null);
  assertEquals(ppDurableDeferral({...payload,pending_upstream:false}, now), null);
});

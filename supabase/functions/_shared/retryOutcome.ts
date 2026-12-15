import { boundedSourceErrorCode } from "./dailyUpdateGate.ts";
import { isScrapingSkip } from "./scheduledScraping.ts";

/** Transport acceptance is not completed ingestion; retained rows prove nothing. */
export function retryOutcome(httpStatus: number, payload: Record<string, unknown> | null): {
  outcome: "SUCCESS" | "RETRY" | "INELIGIBLE"; code: string | null;
} {
  if (httpStatus === 401 || httpStatus === 403) return { outcome: "RETRY", code: "CALLER_UNAUTHORIZED" };
  if (httpStatus < 200 || httpStatus >= 300 || !payload) {
    // The callee's bounded code is the durable source diagnosis. HTTP only
    // explains transport; replacing both with INVOCATION_FAILED hides whether
    // the stored source was incomplete, stale or changed between pages.
    const code = typeof payload?.code === "string" && /^[A-Z0-9_]{1,100}$/.test(payload.code)
      ? payload.code : "INVOCATION_FAILED";
    return { outcome: "RETRY", code };
  }
  // The source may be disabled after the queue's precheck and before the
  // dispatcher checks it. This is a terminal exclusion, not a failed query.
  if (isScrapingSkip(payload)) {
    return { outcome: "INELIGIBLE", code: "SCRAPING_DISABLED" };
  }
  if (payload.result_code === "ROUTING_SKIP_SOURCE_DISABLED" && payload.status === "SKIPPED") {
    return { outcome: "INELIGIBLE", code: "SOURCE_NOT_ENABLED" };
  }
  if (payload.pending_upstream || payload.scraping_initiated || payload.code === "SCRAPING_INITIATED" || payload.result_code === "PENDING_UPSTREAM") {
    return { outcome: "RETRY", code: "PENDING_UPSTREAM" };
  }
  const ppWindow = payload.pp_window;
  if (ppWindow && typeof ppWindow === "object" && !Array.isArray(ppWindow)
      && (ppWindow as Record<string, unknown>).daily_plan_complete !== true) {
    return { outcome: "RETRY", code: "PP_DAILY_PLAN_UNVERIFIED" };
  }
  // A source-complete, fully persisted act whose only remaining effect is an
  // unverified hearing handoff cannot be resolved by another identical read.
  // Match the supervisor's explicit review outcome instead of consuming every
  // generic retry and eventually disguising the same guard as an invocation
  // failure. No hearing, stage or deadline is changed by this classification.
  const hearingReview = payload.hearing_document_review;
  if (hearingReview && typeof hearingReview === "object" && !Array.isArray(hearingReview)
      && (hearingReview as Record<string, unknown>).only_unresolved_effect === true) {
    return { outcome: "INELIGIBLE", code: "HEARING_DOCUMENT_REVIEW_REQUIRED" };
  }
  if (payload.ok === true && !payload.errors && !payload.error && payload.status !== "PARTIAL") {
    return { outcome: "SUCCESS", code: null };
  }
  if (payload.ok === true && Array.isArray(payload.errors) && payload.errors.length === 0 && payload.status !== "PARTIAL") {
    return { outcome: "SUCCESS", code: null };
  }
  return { outcome: "RETRY", code: typeof payload.code === "string" ? payload.code : "INGESTION_INCOMPLETE" };
}

/** A duplicate daily admission is the scheduling outcome; the bounded source
 * error remains the durable reason that the deferred recovery must retain. */
export function dailyLimitCode(payload: Record<string, unknown>): string {
  const daily = payload.daily_update;
  const existing = daily && typeof daily === "object" && !Array.isArray(daily)
    ? (daily as Record<string, unknown>).existing : null;
  const prior = existing && typeof existing === "object" && !Array.isArray(existing)
    ? (existing as Record<string, unknown>).error_code : null;
  for (const value of [payload.error_code, prior, payload.code]) {
    const code = boundedSourceErrorCode(value);
    if (code) return code;
  }
  return "DAILY_UPDATE_ALREADY_STARTED";
}

/** The shared provider breaker rejects a permit before any source call. */
export function breakerDeferral(payload: Record<string, unknown> | null): { delaySeconds: number; code: string } | null {
  const summary = payload?.samai_estados_summary;
  const signal = summary && typeof summary === 'object' ? String((summary as Record<string, unknown>).error ?? '') : '';
  if (!/^PROVIDER_BREAKER_(OPEN|UNAVAILABLE|LEASE_LOST)(:|$)/.test(signal)) return null;
  const retryAt = Date.parse(signal.slice(signal.indexOf(':') + 1));
  const delaySeconds = Number.isFinite(retryAt) ? Math.ceil((retryAt - Date.now()) / 1000) : 130;
  return { code: signal.split(':', 1)[0], delaySeconds: Math.max(5, Math.min(1800, delaySeconds)) };
}

/** A stored SAMAI batch continuation is progress in an admitted ingestion,
 * never another provider attempt. Keep the original preparation deadline. */
export function samaiStoredBatchDeferral(payload:Record<string,unknown>|null,now=Date.now()):
  {delaySeconds:number;code:string;terminal?:false}|{terminal:true;code:string}|null {
  if(payload?.provider_used!=='samai' || !(payload.pending_upstream===true && payload.code==='SAMAI_STORED_BATCH_PENDING'
      || payload.code==='SAMAI_STORED_RECOVERY_STALLED'))return null;
  const batch=payload.samai_batch_recovery as Record<string,unknown>|undefined;
  if(!batch || typeof batch.run!=='string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(batch.run)
      || !Number.isInteger(batch.verified_pages) || !Number.isInteger(batch.expected_pages)
      || Number(batch.verified_pages)<0 || Number(batch.verified_pages)>Number(batch.expected_pages)
      || Number(batch.expected_pages)>50)return null;
  const prepared=Date.parse(String(batch.prepared_at??''));
  if(!Number.isFinite(prepared) || prepared>now+60_000)return null;
  if(now-prepared>=6*3600_000)return{terminal:true,code:'SAMAI_STORED_RECOVERY_STALLED'};
  // An early or forged expiry signal must not erase a live task.
  if(payload.code==='SAMAI_STORED_RECOVERY_STALLED')return null;
  return{delaySeconds:60,code:'SAMAI_STORED_BATCH_PENDING'};
}

export const PP_PENDING_WINDOW_MS = 24 * 3600_000;
export const PP_FOLLOWUP_MAX_MS = 72 * 3600_000;
const PP_OVERDUE_DELAY_S = 6 * 3600;

/** An admitted PP run is work in progress, not a provider failure. Its budget
 * is bounded by the original admission time, never by the latest poll.
 * 0–24h: PP_RUN_PENDING (cheap polls). 24–72h: PP_RUN_OVERDUE — observable,
 * slow follow-up, still no attempt consumed and no new extraction. ≥72h:
 * terminal PP_RUN_FOLLOWUP_EXPIRED, recorded with run id (never silent). */
export function ppDurableDeferral(payload: Record<string, unknown> | null, now = Date.now()):
  {delaySeconds: number; code: string; terminal?: false} | {terminal: true; code: string} | null {
  if (payload?.pending_upstream !== true) return null;
  const trace = payload.backend_trace;
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return null;
  const b = trace as Record<string, unknown>;
  if (typeof b.backend_run_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(b.backend_run_id)) return null;
  if (!['ADMITIDA','EN_CURSO'].includes(String(b.estado ?? '')) && b.run_status !== 'PENDING') return null;
  const admitted = Date.parse(String(b.backend_admitted_at ?? ''));
  if (!Number.isFinite(admitted) || admitted > now + 60_000) return null;
  const age = now - admitted;
  if (age >= PP_FOLLOWUP_MAX_MS) return { terminal: true, code: 'PP_RUN_FOLLOWUP_EXPIRED' };
  if (age >= PP_PENDING_WINDOW_MS) {
    return { code: 'PP_RUN_OVERDUE', delaySeconds: Math.max(5, Math.min(PP_OVERDUE_DELAY_S, Math.floor((admitted + PP_FOLLOWUP_MAX_MS - now)/1000))) };
  }
  return { code: 'PP_RUN_PENDING', delaySeconds: Math.min(1800, Math.max(5, Math.floor((admitted + PP_PENDING_WINDOW_MS - now)/1000))) };
}

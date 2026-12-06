import { publicReadVerdict } from './publicReadVerdict.ts';

const recordedOutcomes = new WeakSet<Error>();

/** The durable attempt owns its next step or has an unconfirmed transition. */
export class DailySourceDeferred extends Error {
  constructor(readonly state: string, readonly sourceCode: string) {
    super(`DAILY_SOURCE_${state}: ${sourceCode}`);
  }
}

export function dailyRoundCanRetry(error: unknown): boolean {
  return !(error instanceof DailySourceDeferred) && !(error instanceof Error && recordedOutcomes.has(error));
}

/** An HTTP response was received but its judicial-source result is incomplete.
 * Keep its stable code distinct from a transport failure in the durable ledger. */
export class DailySourceIncomplete extends Error {
  readonly sourceCode: string;
  constructor(code: unknown, message: string) {
    super(message);
    const normalized = typeof code === 'string' ? code.toUpperCase() : '';
    this.sourceCode = /^[A-Z0-9_]{1,80}$/.test(normalized) ? normalized : 'SOURCE_READ_INCOMPLETE';
  }
}

/** Supabase function errors retain the HTTP Response in `context`. Preserve
 * its status and an explicitly reported, bounded error code without storing a
 * provider response body or confusing an HTTP response with a network error. */
export async function classifyDailyInvocationError(error: unknown): Promise<unknown> {
  const context = error && typeof error === 'object' ? (error as { context?: unknown }).context : undefined;
  if (!(context instanceof Response) || context.status < 400 || context.status > 599) return error;
  let code = `EDGE_HTTP_${context.status}`;
  try {
    const clone = context.clone();
    const reader = clone.body?.getReader();
    if (reader) {
      try {
        const chunks: Uint8Array[] = [];
        let size = 0;
        const deadline = Date.now() + 1000;
        while (size <= 4096) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error('error body read timed out');
          let timer: ReturnType<typeof setTimeout> | undefined;
          const next = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('error body read timed out')), remaining); }),
          ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
          if (next.done) break;
          size += next.value.length;
          if (size > 4096) break;
          chunks.push(next.value);
        }
        if (size <= 4096) {
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
          const payload = JSON.parse(new TextDecoder().decode(bytes));
          if (typeof payload?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(payload.code)) code = payload.code;
        }
      } finally {
        // Do not await cancellation of a cloned response's tee: the original
        // response may not be consumed by the SDK after it raises the error.
        void reader.cancel().catch(() => {});
      }
    }
  } catch { /* A malformed/unreadable body remains an HTTP-status diagnosis. */ }
  return new DailySourceIncomplete(code, `Edge Function HTTP ${context.status}: ${code}`);
}

export function dailyIngestionVerdict(response: any, failed = false) {
  const base = publicReadVerdict(!failed, response ?? { ok: false, error: 'NETWORK_ERROR' }, failed ? 500 : 200);
  const errors = Array.isArray(response?.errors) && response.errors.length > 0;
  const uncertain = Array.isArray(response?.persistence_unknown) && response.persistence_unknown.length > 0;
  const accounted = Number.isInteger(response?.inserted_count) && response.inserted_count >= 0
    && Number.isInteger(response?.skipped_count) && response.skipped_count >= 0;
  const empty = response?.result_code === 'SUCCESS_EMPTY';
  // The callee has already certified ingestion and isolated the only remaining
  // effect as a human hearing review. Keep the review visible as an incomplete
  // overall outcome; another extraction cannot resolve its legal ambiguity.
  if (!failed && response?.code === 'POST_INGEST_EFFECTS_PENDING' && response?.source_complete === true
    && response?.snapshot_stale !== true && response?.stale !== true && response?.consulta_completa !== false
    && response?.hearing_document_review?.only_unresolved_effect === true
    && Number.isInteger(response?.hearing_document_review?.count) && response.hearing_document_review.count > 0
    && accounted && !uncertain) {
    return { success: false, retryable: false, code: 'POST_INGEST_EFFECTS_PENDING' };
  }
  if (base.success && (errors || uncertain || (!accounted && !empty))) {
    return { success: false, retryable: true, code: 'INGESTION_NOT_CONFIRMED' };
  }
  return base;
}

/** Same bounded lease/fencing contract as the public monitor items. A late
 * HTTP reply cannot finish a reclaimed attempt; only a confirmed ingestion
 * response seals success. No global state or successful source is reset. */
export async function runDailySourceAttempt(db: any, item: { id: string; workflow_type: string }, invoke: () => Promise<any>) {
  const source = item.workflow_type === 'CPACA' ? 'samai' : item.workflow_type === 'TUTELA' ? 'tutelas' : 'cpnu';
  const { data: claim, error } = await db.rpc('claim_daily_source_attempt', { _work_item_id: item.id, _source: source });
  if (error || !claim) {
    throw new DailySourceDeferred('UNCONFIRMED', /^[0-9A-Z]{5}$/.test(error?.code ?? '') ? error.code : 'DAILY_CLAIM_MISSING');
  }
  if (!claim.acquired) {
    if (claim.status === 'SUCCESS') return claim.result;
    const state = ['PENDING', 'CLAIMED', 'FAILED'].includes(claim.status) ? claim.status : 'UNCONFIRMED';
    const code = /^[A-Z0-9_]{1,80}$/.test(claim.error_code ?? '') ? claim.error_code : 'DAILY_LEASE_NOT_ACQUIRED';
    throw new DailySourceDeferred(state, code);
  }
  let response: any;
  let failure: unknown;
  try { response = await invoke(); } catch (err) { failure = err; }
  const verdict = failure instanceof DailySourceIncomplete
    // Preserve the existing retry policy; classification alone must not end or
    // accelerate the source's fenced retry budget.
    ? { success: false, retryable: true, code: failure.sourceCode }
    : dailyIngestionVerdict(response, !!failure);
  const { data: finished, error: finishError } = await db.rpc('finish_daily_source_attempt', {
    _date: claim.run_date, _work_item_id: item.id, _source: source, _token: claim.lease_token,
    _success: verdict.success, _retryable: verdict.retryable,
    _error_code: verdict.code, _result: response ?? { ok: false, error: String(failure) },
  });
  if (finishError || finished !== true) {
    throw new DailySourceDeferred('UNCONFIRMED', /^[0-9A-Z]{5}$/.test(finishError?.code ?? '') ? finishError.code : 'DAILY_ATTEMPT_FENCED');
  }
  if (!verdict.success) {
    const unsuccessful = failure instanceof Error ? failure : new Error(`PUBLIC_READ_INCOMPLETE: ${verdict.code}`);
    recordedOutcomes.add(unsuccessful);
    throw unsuccessful;
  }
  return response;
}

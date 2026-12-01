import type { RetrySlot, RetryTargets } from './slots.ts';

type ClaimedTask = {
  id: string; work_item_id: string; lease_token: string | null;
  attempt: number; max_attempts: number; last_error_code: string | null;
};
type ClaimResult = { data: ClaimedTask[] | null; error: unknown };
type ClaimClient = { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<ClaimResult> };

/** Preserve recovery priority and the two existing ACT execution slots. If
 * the recovery claim proves its pool empty, use that otherwise idle slot for
 * an initial task. Errors, targeted calls and publication slots never fall
 * through. Claims remain fenced and just-in-time; no attempt is fabricated. */
export async function claimRetrySlot(db: ClaimClient, [kind, initial]: RetrySlot, targets: RetryTargets) {
  if (initial === 'pp_poll') return await db.rpc('claim_sync_retry_pp_poll', { p_task_id: targets.ppTaskId });
  if (targets.actTaskId) return await db.rpc('claim_sync_retry_act_task', { p_task_id: targets.actTaskId });
  const result = await db.rpc('claim_sync_retry', { p_kind: kind, p_initial: initial });
  if (kind === 'ACT_SCRAPE_RETRY' && initial === false && !result.error
      && Array.isArray(result.data) && result.data.length === 0) {
    return await db.rpc('claim_sync_retry', { p_kind: kind, p_initial: true });
  }
  return result;
}

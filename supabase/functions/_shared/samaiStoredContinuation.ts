export class SamaiContinuationError extends Error {
  readonly sqlState: string | null;
  readonly reason: string;
  constructor(error: unknown) {
    const detail = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    const message = typeof detail.message === 'string' ? detail.message : 'Continuation handoff was not acknowledged';
    super(message);
    this.name = 'SamaiContinuationError';
    this.reason = /^SAMAI_(RECOVERY|CONTINUATION|SOURCE)_[A-Z_]+$/.test(message)
      ? message : 'SAMAI_CONTINUATION_HANDOFF_FAILED';
    this.sqlState = typeof detail.code === 'string' && /^[A-Z0-9]{5}$/.test(detail.code) ? detail.code : null;
  }
}

/** Bind a prepared stored inventory to the existing ACT executor atomically.
 * Database time, identity, admission and the original six-hour deadline are
 * authoritative. A failed handoff must never be reported as queued progress. */
export async function ensureSamaiStoredContinuation(
  db: { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> },
  workItemId: string,
  run: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await db.rpc('ensure_samai_stored_continuation', {
    _work_item_id: workItemId, _run: run,
  });
  if (error) throw new SamaiContinuationError(error);
  const receipt = data as Record<string, unknown> | null;
  if (receipt?.finalized === true && receipt.result && typeof receipt.result === 'object') return receipt;
  if (!receipt || receipt.run !== run || typeof receipt.prepared_at !== 'string'
      || !Number.isInteger(receipt.verified_pages) || !Number.isInteger(receipt.expected_pages)
      || Number(receipt.verified_pages) < 0 || Number(receipt.verified_pages) > Number(receipt.expected_pages)
      || Number(receipt.expected_pages) > 50
      || (receipt.expired !== true && (receipt.queued !== true || typeof receipt.task_id !== 'string'))) {
    throw new SamaiContinuationError({ message: 'SAMAI_CONTINUATION_HANDOFF_UNPROVEN' });
  }
  return receipt;
}

/** Expiry is observable and terminal for the retry task, without new reads. */
export function samaiContinuationStop(receipt: Record<string, unknown>): Record<string, unknown> | null {
  if (receipt.finalized === true) return { ...(receipt.result as Record<string, unknown>), cached: true };
  if (receipt.expired !== true) return null;
  return {
    ok: false, code: 'SAMAI_STORED_RECOVERY_STALLED', provider_used: 'samai',
    source_query_attempted: false,
    samai_batch_recovery: {
      run: receipt.run, prepared_at: receipt.prepared_at,
      verified_pages: receipt.verified_pages, expected_pages: receipt.expected_pages,
    },
  };
}

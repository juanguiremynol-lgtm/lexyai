export type DailyPublicationPeek = {
  started?: boolean;
  status?: string | null;
  next_eligible_at?: string;
};

const STORED_READ_STATUSES = new Set(["DONE", "PARTIAL", "FAILED", "PENDING_UPSTREAM"]);

/** Terminal daily cycles may only consume their admitted stored PP result.
 * Active or unknown cycles remain deferred to the canonical follow-up path. */
export function publicationDailyDeferral(peek: DailyPublicationPeek | null): { code: string; nextEligibleAt?: string } | null {
  if (!peek?.started) return null;
  if (STORED_READ_STATUSES.has(String(peek.status ?? ""))) return null;
  return { code: "DAILY_UPDATE_ALREADY_STARTED", nextEligibleAt: peek.next_eligible_at };
}

export const SCRAPING_SKIP = 'ROUTING_SKIP_SCRAPING_DISABLED';

// Stored delivery and the existing read-only CPNU continuation have their
// own authorization gates. Force refresh cannot override this policy.
export function refuseScheduledScrape(scheduled: unknown, enabled: unknown, stored: boolean, continuation: boolean) {
  return Boolean(scheduled) && enabled === false && !stored && !continuation;
}

export function isScrapingSkip(r: Record<string, unknown>) {
  return r.ok === false && r.status === 'SKIPPED' && r.result_code === SCRAPING_SKIP &&
    (r.code == null || r.code === SCRAPING_SKIP) &&
    r.source_query_attempted === false && r.source_complete === false && r.inserted_count === 0 &&
    !r.partial && !r.pending_upstream && !r.scraping_initiated &&
    !r.commit_uncertain && !r.persistence_uncertain && !r.error && !r.error_code &&
    [r.errors, r.persistence_unknown, r.provider_attempts].every(x => x == null || (Array.isArray(x) && !x.length));
}

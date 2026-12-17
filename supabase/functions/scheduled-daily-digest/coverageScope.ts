import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { bogotaDay } from "../_shared/dailyCompletion.ts";
import { usesSamaiActs, usesSamaiEstados } from "../_shared/providerRouting.ts";
import { classifySourceRunQuality } from "../_shared/sourceRunQuality.ts";
import type { SourceQualityRow, WorkItemInfo } from "./types.ts";

type Member = Pick<WorkItemInfo, "id" | "workflow_type" | "lifecycle_state" | "scraping_enabled" | "organization_id">;
const active = (item: Member) => (item.lifecycle_state ?? "ACTIVE") === "ACTIVE";

// The RPC counts monitored matters, including those with extraction disabled.
// Only break down its denominator if the complete view reconciles exactly.
// Configuration alone never proves admission, an attempt or coverage.
export function explainScope(row: SourceQualityRow, members: Member[]): SourceQualityRow {
  if (row.check_failed || !row.chain?.length || row.routing_skipped_count || row.excluded_by_profile) return row;
  const eligible = members.filter((item) => active(item) && item.workflow_type && row.chain!.includes(item.workflow_type));
  if (eligible.length !== row.expected_count || new Set(eligible.map((item) => item.id)).size !== eligible.length ||
    eligible.some((item) => typeof item.scraping_enabled !== "boolean")) return row;
  return {
    ...row, extraction_disabled_count: eligible.filter((item) => !item.scraping_enabled).length,
    tutela_count: eligible.filter((item) => item.workflow_type === "TUTELA").length,
  };
}

const routes = [
  { provider: "samai", operation: "acts", scope: "ACTS", label: "SAMAI (actuaciones de tutela)", applicable: usesSamaiActs },
  { provider: "samai_estados", operation: "publicaciones", scope: "PUBS", label: "SAMAI Estados (tutelas)", applicable: usesSamaiEstados },
] as const;
type Route = typeof routes[number];

type Enrollment = {
  work_item_id: string; organization_id: string | null; provider_key: string; scope: string; enabled: boolean;
};
type Receipt = {
  work_item_id: string; organization_id: string | null; provider: string; providers: string[]; operation: string;
  status: string; error_code: string | null; observed: string | null; finished_at: string;
  started_at: string | null; created_at: string;
  complete: unknown; persisted: unknown; commit_uncertain: unknown; persistence_uncertain: unknown;
};

// Match the timeline proofs used by source_collection_quality. A combined
// provider result cannot certify an individual SAMAI route.
const NO_RECEIPT = 0, INCOMPLETE = 1, RESTRICTED = 2, EMPTY = 3, CONFIRMED = 4;
function grade(r: Receipt, route: Route, item: Member, from: number, to: number) {
  const started = Date.parse(r.started_at ?? ""), finished = Date.parse(r.finished_at);
  if (r.work_item_id !== item.id || (r.organization_id !== null && r.organization_id !== item.organization_id)
    || r.operation !== route.operation || r.provider !== route.provider || r.status === "skipped"
    || !(from <= started && started <= finished && finished <= to && Date.parse(r.created_at) <= to)) return NO_RECEIPT;
  if (r.error_code === "PROCESO_PRIVADO") return RESTRICTED;
  if (r.error_code !== null || !Array.isArray(r.providers) || r.providers.length !== 1 || r.providers[0] !== route.provider ||
    r.complete !== true || r.persisted !== true || r.commit_uncertain !== false || r.persistence_uncertain !== false ||
    !r.observed || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(r.observed)) return INCOMPLETE;
  const observed = new Date(r.observed);
  const civil = r.observed.slice(0, 10);
  if (!(from <= observed.getTime() && observed.getTime() <= finished)
    || new Date(civil + "T00:00:00Z").toISOString().slice(0, 10) !== civil) return INCOMPLETE;
  if (route.provider === "samai_estados" &&
    (bogotaDay(observed) !== bogotaDay(new Date(to)) || to - observed.getTime() > 20 * 3600_000)) return INCOMPLETE;
  return r.status === "success" ? CONFIRMED : r.status === "empty" ? EMPTY : INCOMPLETE;
}

function summarize(route: Route, items: Member[], from: number, to: number, enrollment: Enrollment[] | null, receipts: Receipt[] | null) {
  const counts = {
    source: route.provider, label: route.label, chain: ["TUTELA"], expected_count: 0, attempted_count: 0,
    usable_confirmed_count: 0, success_count: 0, success_empty_count: 0, not_found_count: 0,
    restricted_count: 0, pending_upstream_count: 0, error_count: 0, answered_count: 0,
    enrollment_missing_count: 0, disabled_enrollment_count: 0,
  };
  if (!enrollment || !receipts) {
    return { ...counts, authoritative: false, state: "SOURCE_RUN_FAILED" as const, check_failed: true };
  }
  for (const item of items) {
    const match = enrollment.filter((e) => e.work_item_id === item.id && e.provider_key === route.provider);
    const entry = match[0];
    const valid = match.length === 1 && entry.scope === route.scope && entry.organization_id === item.organization_id;
    if (valid && entry.enabled === false) { counts.disabled_enrollment_count++; continue; }
    counts.expected_count++;
    if (!valid || entry.enabled !== true) { counts.enrollment_missing_count++; continue; }
    // Count a matter once even when a completed read was subsequently replayed.
    const best = receipts.reduce<number>((prev, r) => Math.max(prev, grade(r, route, item, from, to)), NO_RECEIPT);
    if (best > NO_RECEIPT) counts.attempted_count++;
    if (best >= RESTRICTED) counts.answered_count++;
    if (best === CONFIRMED) counts.success_count++;
    else if (best === EMPTY) counts.success_empty_count++;
    else if (best === RESTRICTED) counts.restricted_count++;
    else if (best === INCOMPLETE) counts.pending_upstream_count++;
  }
  counts.usable_confirmed_count = counts.success_count + counts.success_empty_count;
  return {
    ...counts, authoritative: counts.usable_confirmed_count === counts.expected_count,
    state: classifySourceRunQuality({ ...counts, pending_upstream_count: counts.pending_upstream_count + counts.restricted_count }),
  };
}

/** The SQL SAMAI chains are CPACA-only. Add recipient-specific tutela rows
 * from the same receipt store, without changing any existing denominator. */
export async function tutelaCoverage(db: SupabaseClient, items: Member[], base: SourceQualityRow[], from: string, to: string): Promise<SourceQualityRow[]> {
  const members = items.filter((m) => m.workflow_type === "TUTELA" && active(m) && m.scraping_enabled !== false);
  const missing = routes.filter((route) => route.applicable("TUTELA") &&
    !base.some((s) => s.source === route.provider && s.chain?.includes("TUTELA")));
  if (!members.length || !missing.length) return [];
  const enrollment: Enrollment[] = [], receipts: Receipt[] = [];
  const sources = missing.map((route) => route.provider);
  const report = (ok: boolean) => missing.map((route) =>
    summarize(route, members, Date.parse(from), Date.parse(to), ok ? enrollment : null, ok ? receipts : null));
  if (members.some((m) => m.scraping_enabled !== true) || new Set(members.map((m) => m.id)).size !== members.length) {
    return report(false);
  }
  try {
    for (let start = 0; start < members.length; start += 50) {
      const ids = members.slice(start, start + 50).map((item) => item.id);
      const [e, r] = await Promise.all([
        db.from("work_item_provider_enrollment")
          .select("work_item_id,organization_id,provider_key,scope,enabled", { count: "exact" })
          .in("work_item_id", ids).in("provider_key", sources),
        db.from("work_item_sync_timeline")
          .select("work_item_id,organization_id,provider,providers,operation,status,error_code,started_at,finished_at,created_at," +
            "observed:metadata->>source_observed_at,complete:metadata->source_complete,persisted:metadata->persistencia_completa," +
            "commit_uncertain:metadata->commit_uncertain,persistence_uncertain:metadata->persistence_uncertain", { count: "exact" })
          .in("work_item_id", ids).in("provider", sources).gte("started_at", from)
          .lte("finished_at", to).lte("created_at", to).overrideTypes<Receipt[], { merge: false }>(),
      ]);
      if (e.error || r.error || e.count !== e.data.length || r.count !== r.data.length) return report(false);
      enrollment.push(...e.data);
      receipts.push(...r.data);
    }
    return report(true);
  } catch {
    return report(false);
  }
}

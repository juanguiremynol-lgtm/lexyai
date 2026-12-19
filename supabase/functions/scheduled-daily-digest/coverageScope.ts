import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { usesCpnuActs, usesPpEstados, usesSamaiActs, usesSamaiEstados } from "../_shared/providerRouting.ts";
import { classifySourceRunQuality, SOURCE_LABEL } from "../_shared/sourceRunQuality.ts";
import type { CoveragePersistenceRow, SourceQualityRow, WorkItemInfo } from "./types.ts";

type Member = Pick<WorkItemInfo, "id" | "workflow_type" | "lifecycle_state" | "scraping_enabled" | "organization_id" | "owner_id">;
const active = (item: Member) => (item.lifecycle_state ?? "ACTIVE") === "ACTIVE";

// Keep both SAMAI channels separate for tutelas. An ordinary court reading
// cannot establish the outcome of the independent administrative court check.
const routes = [
  { provider: "cpnu", operation: "acts", scope: "ACTS", label: SOURCE_LABEL.cpnu, applicable: usesCpnuActs },
  { provider: "publicaciones", operation: "publicaciones", scope: "PUBS", label: SOURCE_LABEL.publicaciones, applicable: usesPpEstados },
  { provider: "samai", operation: "acts", scope: "ACTS", label: SOURCE_LABEL.samai, applicable: (wt: string) => wt !== "TUTELA" && usesSamaiActs(wt) },
  { provider: "samai_estados", operation: "publicaciones", scope: "PUBS", label: "SAMAI Estados (CPACA)", applicable: (wt: string) => wt !== "TUTELA" && usesSamaiEstados(wt) },
  { provider: "samai", operation: "acts", scope: "ACTS", label: "SAMAI (actuaciones de tutela)", applicable: (wt: string) => wt === "TUTELA" && usesSamaiActs(wt) },
  { provider: "samai_estados", operation: "publicaciones", scope: "PUBS", label: "SAMAI Estados (tutelas)", applicable: (wt: string) => wt === "TUTELA" && usesSamaiEstados(wt) },
] as const;
type Route = typeof routes[number];

// All monitored observations are modern Bogotá civil dates (UTC-05).
// Avoid constructing an Intl formatter for every receipt in both windows.
export function coverageDay(d: Date) {
  return new Date(d.getTime() - 5 * 3600_000).toISOString().slice(0, 10);
}

type Enrollment = {
  work_item_id: string; organization_id: string | null; provider_key: string; scope: string; enabled: boolean; created_at?: string; updated_at?: string;
};
type Receipt = {
  id?: string;
  represented?: number;
  work_item_id: string; organization_id: string | null; provider: string; providers: string[]; operation: string;
  status: string; error_code: string | null; observed: string | null; finished_at: string;
  started_at: string | null; created_at: string;
  complete: unknown; persisted: unknown; commit_uncertain: unknown; persistence_uncertain: unknown;
  plan_complete: unknown; plan_day: unknown; source_only: unknown;
  trace_id: string | null; aggregate_complete: unknown; queried: unknown; adapter_version: string | null;
  function_name: string | null; plan_outcome: unknown; records_inserted: number; records_skipped: number;
};

// Match the timeline proofs used by source_collection_quality. A combined
// provider result cannot certify an individual route.
const NO_RECEIPT = 0, INCOMPLETE = 1, RESTRICTED = 2, EMPTY = 3, CONFIRMED = 4;
function grade(r: Receipt, route: Route, item: Member, from: number, to: number) {
  const started = Date.parse(r.started_at ?? ""), finished = Date.parse(r.finished_at);
  if (r.work_item_id !== item.id || (r.organization_id !== null && r.organization_id !== item.organization_id)
    || r.operation !== route.operation || r.provider !== route.provider || r.status === "skipped"
    || !(from <= started && started <= finished && finished <= to && Date.parse(r.created_at) <= to)) return NO_RECEIPT;
  if (r.error_code === "PROCESO_PRIVADO") return RESTRICTED;
  if (r.error_code !== null || !Array.isArray(r.providers) || r.providers.length !== 1 || r.providers[0] !== route.provider ||
    (r.source_only != null && r.source_only !== route.provider) ||
    r.complete !== true || r.persisted !== true || r.commit_uncertain !== false || r.persistence_uncertain !== false ||
    !r.observed || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(r.observed)) return INCOMPLETE;
  const observed = new Date(r.observed);
  const civil = r.observed.slice(0, 10);
  if (!(from <= observed.getTime() && observed.getTime() <= finished)
    || new Date(civil + "T00:00:00Z").toISOString().slice(0, 10) !== civil) return INCOMPLETE;
  const day = coverageDay(new Date(to));
  if (coverageDay(observed) !== day) return INCOMPLETE;
  if (route.provider === "samai_estados" && to - observed.getTime() > 20 * 3600_000) return INCOMPLETE;
  if (route.provider === "publicaciones" && (r.plan_complete !== true || (r.plan_day != null && r.plan_day !== day))) return INCOMPLETE;
  // The legacy wrapper retained source_only for SAMAI Estados only. Recover
  // exclusively the PP-only, persisted, empty daily plan it actually proved.
  if (r.aggregate_complete === false && r.source_only !== route.provider) {
    const legacyPP = item.workflow_type === "TUTELA" && route.provider === "publicaciones" &&
      r.function_name === "sync-publicaciones-by-work-item" && r.adapter_version === null &&
      r.source_only === null && r.queried === false && r.status === "empty" &&
      r.plan_day === day && r.plan_outcome === "SUCCESS_EMPTY" &&
      r.records_inserted === 0 && r.records_skipped === 0;
    if (!legacyPP) return INCOMPLETE;
  }
  return r.status === "success" ? CONFIRMED : r.status === "empty" ? EMPTY : INCOMPLETE;
}

// A later failed or unverified attempt cannot be masked by an earlier success.
// Ignore only recognized wrappers of the same independently certified CPNU
// call. Neither the wrapper nor the scoped receipt proves SAMAI.
function currentGrade(graded: { r: Receipt; result: number }[], route: Route, item: Member) {
  const relevant = graded.filter(({ r }) => {
    if (route.provider !== "cpnu" || item.workflow_type !== "TUTELA" ||
      r.queried !== false || r.commit_uncertain !== false || r.persistence_uncertain !== false ||
      !r.trace_id || !r.observed || r.providers?.length !== 1 || r.providers[0] !== "cpnu") return true;
    const proofs = graded.filter(({ r: scoped, result }) => result >= EMPTY && scoped.source_only === "cpnu" &&
      scoped.queried === false && scoped.aggregate_complete === false && scoped.trace_id === r.trace_id &&
      scoped.observed === r.observed);
    if (r.status === "pending_upstream" && r.error_code === "TUTELA_UNION_PENDING") {
      return !proofs.some(({ r: scoped }) => scoped.adapter_version === "cpnu-source-receipt-v1");
    }
    // A legacy stored-read wrapper omitted the persistence field. Its own
    // status never gets credit. Only the adjacent, fully persisted receipt
    // from the same invocation qualifies. The handler clock starts just
    // after the wrapper clock, sometimes across a millisecond boundary.
    if (r.adapter_version !== "judicial-preservation-20261026" || r.function_name !== "sync-by-work-item" ||
      r.status !== "success" || r.error_code !== null || r.complete !== true || r.persisted !== null ||
      r.source_only !== null || r.aggregate_complete !== null || proofs.length !== 1) return true;
    const scoped = proofs[0].r;
    const startGap = Date.parse(scoped.started_at!) - Date.parse(r.started_at!);
    const finishGap = Date.parse(r.finished_at) - Date.parse(scoped.finished_at);
    return !(scoped.adapter_version === "cpnu-stored-receipt-v1" && scoped.function_name === r.function_name &&
      scoped.status === "success" && startGap >= 0 && startGap <= 1 && finishGap >= 0 && finishGap <= 100 &&
      Date.parse(scoped.created_at) <= Date.parse(r.created_at));
  });
  if (!relevant.length) return NO_RECEIPT;
  const newest = Math.max(...relevant.map(({ r }) => Date.parse(r.finished_at)));
  const latest = relevant.filter(({ r }) => Date.parse(r.finished_at) === newest);
  // At equal completion times an unresolved result wins. A stale replay
  // cannot overrule a newer source observation, even when it arrived later.
  const uncertain = latest.find(({ result }) => result < EMPTY);
  if (uncertain) return uncertain.result;
  const observed = Math.min(...latest.map(({ r }) => Date.parse(r.observed!)));
  if (relevant.some(({ r }) => Date.parse(r.observed ?? "") > observed)) return INCOMPLETE;
  // An empty follow-up does not erase a change already recorded today.
  return relevant.some(({ result }) => result === CONFIRMED) ? CONFIRMED : EMPTY;
}

export type Reading = {
  // Only for comparing two recipient-scoped cutoffs. Never printed or persisted.
  incidentKey?: string;
  work_item_id: string; source: string; label: string; status: "confirmed" | "empty" | "incomplete" | "restricted" | "absent" | "registration" | "history";
  last_attempt_at: string | null; attempts: number; enrollmentAt: string | null;
};

function bucket<T>(rows: T[], key: (r: T) => string) {
  const index = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = index.get(id);
    if (group) group.push(row);
    else index.set(id, [row]);
  }
  return index;
}

function summarize(route: Route, items: Member[], from: number, to: number, enrollment: Map<string, Enrollment[]> | null,
  receipts: Map<string, Receipt[]> | null, neverAnswered: Set<string>, details?: Reading[]): SourceQualityRow {
  const counts = {
    source: route.provider, label: route.label, chain: [...new Set(items.map((item) => item.workflow_type!))],
    expected_count: 0, attempted_count: 0, extraction_disabled_count: items.filter((item) => item.scraping_enabled === false).length,
    tutela_count: 0,
    usable_confirmed_count: 0, success_count: 0, success_empty_count: 0, not_found_count: 0,
    restricted_count: 0, pending_upstream_count: 0, error_count: 0, answered_count: 0,
    enrollment_missing_count: 0, disabled_enrollment_count: 0, unverified_plan_count: 0,
  };
  if (!enrollment || !receipts) {
    return { ...counts, authoritative: false, state: "SOURCE_RUN_FAILED" as const, check_failed: true };
  }
  for (const item of items) {
    if (item.scraping_enabled === false) continue;
    const key = route.provider + ":" + item.id;
    const match = enrollment.get(key) ?? [];
    const entry = match[0];
    const valid = match.length === 1 && entry.scope === route.scope && entry.organization_id === item.organization_id;
    if (valid && entry.enabled === false) { counts.disabled_enrollment_count++; continue; }
    counts.expected_count++;
    if (item.workflow_type === "TUTELA" && (route.provider === "cpnu" || route.provider === "publicaciones")) counts.tutela_count++;
    const enrolled = valid && entry.enabled === true;
    const graded = (receipts.get(key) ?? []).map((r) => ({ r, result: grade(r, route, item, from, to) }))
      .filter(({ result }) => result !== NO_RECEIPT);
    const gradeNow = enrolled ? currentGrade(graded, route, item) : NO_RECEIPT;
    const guarded = gradeNow === EMPTY && neverAnswered.has(key);
    const best = guarded ? INCOMPLETE : gradeNow;
    if (details) {
      const attempts = graded.map(({ r }) => r);
      const latest = attempts.reduce<string | null>((acc, r) =>
        !acc || Date.parse(r.finished_at) > Date.parse(acc) ? r.finished_at : acc, null);
      const last = latest ? attempts.filter((r) => Date.parse(r.finished_at) === Date.parse(latest)) : [];
      if (route.provider === "publicaciones" && best === INCOMPLETE && last.length &&
          last.every((r) => r.error_code === "PP_DAILY_PLAN_UNVERIFIED" && r.plan_complete === false &&
            r.plan_outcome === "SUCCESS_EMPTY" && r.persisted === true && r.commit_uncertain === false &&
            r.persistence_uncertain === false && r.plan_day === coverageDay(new Date(to)))) {
        counts.unverified_plan_count++;
      }
      const incident = (r: Receipt) => JSON.stringify([r.status, r.error_code, r.persisted, r.commit_uncertain,
        r.persistence_uncertain, r.plan_complete, r.plan_outcome, r.queried, r.complete, r.aggregate_complete,
        r.adapter_version, r.source_only, r.records_inserted, r.records_skipped]);
      const incidentKey = enrolled && last.length === 1 && last[0].error_code &&
          !last[0].records_inserted && !last[0].commit_uncertain && !last[0].persistence_uncertain &&
          attempts.every((r) => incident(r) === incident(last[0]))
        ? incident(last[0]) : undefined;
      details.push({ work_item_id: item.id, source: route.provider, label: route.label, incidentKey,
        status: !enrolled ? "registration" : guarded ? "history" : best === CONFIRMED ? "confirmed" :
          best === EMPTY ? "empty" : best === RESTRICTED ? "restricted" : best === INCOMPLETE ? "incomplete" : "absent",
        last_attempt_at: latest, attempts: attempts.reduce((n,r)=>n+(r.represented??1),0),
        enrollmentAt: enrolled ? entry.updated_at ?? entry.created_at ?? null : null });
    }
    if (!enrolled) { counts.enrollment_missing_count++; continue; }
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

type CoverageContext = {
  enrollmentSnapshot?: Map<string, Enrollment[]>;
  details?: Reading[];
  unverifiedEmpty?: ReadonlySet<string>;
  failedSources?: ReadonlySet<string>;
  persistence?: Pick<CoveragePersistenceRow, "source" | "work_item_id" | "gap_class" | "last_day" | "last_outcome">[];
};

/** Count individual reads for one recipient only. The global quality RPC
 * guards against unavailable checks but its totals never enter a digest. */
export async function recipientCoverage(db: SupabaseClient, ownerId: string, items: Member[], from: string, to: string,
  context: CoverageContext = {}): Promise<SourceQualityRow[]> {
  const portfolio = items.filter((m) => active(m) && m.owner_id === ownerId);
  const groups = routes.map((route) => ({
    route, members: portfolio.filter((m) => m.workflow_type && route.applicable(m.workflow_type)),
  })).filter((group) => group.members.length);
  const members = portfolio.filter((m) => m.scraping_enabled !== false);
  const invalid = portfolio.some((m) => !m.id || !m.organization_id || typeof m.scraping_enabled !== "boolean" ||
    !m.workflow_type || !routes.some((route) => route.applicable(m.workflow_type!))) ||
    new Set(portfolio.map((m) => m.id)).size !== portfolio.length;
  const enrollment: Enrollment[] = [], receipts: Receipt[] = [];
  const sources = [...new Set(groups.map(({ route }) => route.provider))];
  const neverAnswered = new Set((context.persistence ?? []).filter((r) => r.gap_class === "NEVER_ANSWERED" &&
    (r.last_day ?? "") >= coverageDay(new Date(from)) &&
    ["RUN_SUCCESS_EMPTY", "EMPTY", "SUCCESS_EMPTY"].includes(String(r.last_outcome ?? "").toUpperCase()))
    .map((r) => r.source + ":" + r.work_item_id));
  for (const key of context.unverifiedEmpty ?? []) neverAnswered.add(key);
  const report = (ok: boolean) => {
    const registrations = bucket(enrollment, (e) => e.provider_key + ":" + e.work_item_id);
    const byRoute = bucket(receipts, (r) => r.provider + ":" + r.work_item_id);
    return groups.map(({ route, members }) => {
      const available = ok && !context.failedSources?.has(route.provider);
      return summarize(route, members, Date.parse(from), Date.parse(to), available ? registrations : null,
        available ? byRoute : null, neverAnswered, context.details);
    });
  };
  if (invalid || !(Date.parse(from) < Date.parse(to))) return report(false);
  try {
    // The projection carries exact receipt witnesses. Today's membership
    // and original verdict rules still apply. A partial response, old server
    // or unavailable RPC falls back to the original counted pages.
    if (typeof db.rpc === "function" && Date.parse(from)===Date.parse(coverageDay(new Date(to))+"T05:00:00Z")) {
      try {
        for (let offset=0;offset<members.length;offset+=100) {
          const slice=members.slice(offset,offset+100);
          const owned=new Map(slice.map((m)=>[m.id,m.organization_id]));
          const {data,error}=await db.rpc("digest_day_slice_v1",{
            _owner:ownerId,_ids:[...owned.keys()],_from:from,_to:to,
          });
          if(error||data?.version!==1||data.owner!==ownerId||data.members!==slice.length||
             !Array.isArray(data.enrolled)||!Array.isArray(data.facts)||!Number.isSafeInteger(data.count))
            throw Error("PARTIAL_DAY");
          const seen=new Set<string>();
          let total=0;
          for(const e of data.enrolled as Enrollment[]) {
            if(!owned.has(e.work_item_id)||owned.get(e.work_item_id)!==e.organization_id)throw Error("DAY_SCOPE");
          }
          for(const r of data.facts as Receipt[]) {
            if(!r.id||seen.has(r.id)||!owned.has(r.work_item_id)||
               (r.organization_id!==null&&r.organization_id!==owned.get(r.work_item_id))||
               !Number.isSafeInteger(r.represented)||!r.represented||r.represented<1)throw Error("DAY_PROOF");
            seen.add(r.id);total+=r.represented;
          }
          if(total!==data.count)throw Error("DAY_COUNT");
          enrollment.push(...data.enrolled);
          receipts.push(...data.facts);
        }
        return report(true);
      } catch {
        enrollment.length=0;receipts.length=0;
      }
    }
    // A truncated response is not a complete check. Fetch only this owner's
    // eligible IDs, in small batches, with exact counts on both reads.
    for (let start = 0; start < members.length; start += 50) {
      const ids = members.slice(start, start + 50).map((item) => item.id);
      const queryReceipts = (offset: number) => db.from("work_item_sync_timeline")
          .select("id,work_item_id,organization_id,provider,providers,operation,status,error_code,started_at,finished_at,created_at,adapter_version," +
            "function_name,records_inserted,records_skipped,plan_outcome:metadata->pp_window->>outcome," +
            "trace_id:metadata->>trace_id,aggregate_complete:metadata->aggregate_scope_complete,queried:metadata->source_query_attempted," +
            "observed:metadata->>source_observed_at,complete:metadata->source_complete,persisted:metadata->persistencia_completa," +
            "plan_complete:metadata->pp_window->daily_plan_complete,plan_day:metadata->pp_window->>to,source_only:metadata->>source_only," +
            "commit_uncertain:metadata->commit_uncertain,persistence_uncertain:metadata->persistence_uncertain", { count: "exact" })
          .in("work_item_id", ids).in("provider", sources).gte("started_at", from)
          .lte("finished_at", to).lte("created_at", to)
          .order("id").range(offset, offset + 499).overrideTypes<Receipt[], { merge: false }>();
      const scope = JSON.stringify([ownerId, ids, sources]);
      const snapshot = context.enrollmentSnapshot?.get(scope);
      const [e, first] = await Promise.all([
        snapshot ? { data: snapshot, count: snapshot.length, error: null } : db.from("work_item_provider_enrollment")
          .select("work_item_id,organization_id,provider_key,scope,enabled,created_at,updated_at", { count: "exact" })
          .in("work_item_id", ids).in("provider_key", sources),
        queryReceipts(0),
      ]);
      if (e.error || !Array.isArray(e.data) || e.count !== e.data.length ||
          first.error || !Array.isArray(first.data) || first.count === null) return report(false);
      if (!snapshot) context.enrollmentSnapshot?.set(scope, e.data);
      enrollment.push(...e.data);
      const batch = [...first.data];
      // Require a stable, unique ID sequence on every split response.
      if (batch.length < first.count) {
        if (!batch.length || batch.some((row) => !row.id)) return report(false);
        const seen = new Set(batch.map((row) => row.id));
        if (seen.size !== batch.length) return report(false);
        while (batch.length < first.count) {
          const page = await queryReceipts(batch.length);
          if (page.error || page.count !== first.count || !page.data?.length) return report(false);
          for (const row of page.data) {
            if (!row.id || seen.has(row.id)) return report(false);
            seen.add(row.id);
            batch.push(row);
          }
        }
      }
      if (batch.length !== first.count) return report(false);
      receipts.push(...batch);
    }
    return report(true);
  } catch {
    return report(false);
  }
}

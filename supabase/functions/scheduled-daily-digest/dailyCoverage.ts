import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { isNonJudicial, type CoverageExceptionRow, type CoveragePersistenceRow, type WorkItemInfo } from "./types.ts";
import { coverageDay, type Reading, recipientCoverage } from "./coverageScope.ts";

const dayMs = 86_400_000;
const sources = ["cpnu", "publicaciones", "samai", "samai_estados"];
const key = (r: Reading) => r.source + ":" + r.work_item_id;
const good = (r: Reading) => r.status === "confirmed" || r.status === "empty";
const midnight = (ms: number) => coverageDay(new Date(ms)) + "T05:00:00.000Z";
const age = (item: WorkItemInfo, end: number) => {
  const created = Date.parse(item.created_at ?? "");
  return Number.isFinite(created) ? Math.max(0, (Date.parse(midnight(end)) - Date.parse(midnight(created))) / dayMs) : null;
};

// Preserve the legacy empty-result guard without expanding years of JSON for
// every customer. Only recent explicit empty outcomes can trigger that guard.
// A prior delivery can clear the guard, but can NEVER certify today's reading.
export async function legacyEmptyGuard(db: SupabaseClient, items: WorkItemInfo[], end: number) {
  const blocked = new Set<string>();
  let unavailable = false;
  const candidates = items.filter((m) => m.scraping_enabled && (age(m, end) ?? 14) >= 14);
  const to = new Date(end).toISOString();
  for (let i = 0; i < candidates.length; i += 50) {
    const batch = candidates.slice(i, i + 50);
    const owned = new Map(batch.map((m) => [m.id, m.organization_id]));
    const needsProof = new Set<string>();
    try {
      const attempts = await db.from("external_sync_runs")
        .select("work_item_id,organization_id,provider_attempts,error_code", { count: "exact" })
        .in("work_item_id", [...owned.keys()]).gte("started_at", midnight(end - dayMs)).lte("started_at", to)
        .not("provider_attempts", "is", null);
      if (attempts.error || !Array.isArray(attempts.data) || attempts.count !== attempts.data.length) throw Error("RUNS");
      for (const run of attempts.data) {
        if (!owned.has(run.work_item_id) || (run.organization_id && owned.get(run.work_item_id) !== run.organization_id)
            || !Array.isArray(run.provider_attempts)) throw Error("SCOPE");
        for (const a of run.provider_attempts) {
          const source = String(a?.provider ?? "").toLowerCase();
          if (!sources.includes(source) || String(a.status).toLowerCase() === "skipped" ||
              String(a.result_code).toUpperCase().startsWith("ROUTING_SKIP")) continue;
          const outcome = String(a.outcome ?? a.error_code ?? run.error_code ?? "").toUpperCase();
          if (["RUN_SUCCESS_EMPTY", "SUCCESS_EMPTY", "EMPTY"].includes(outcome)) needsProof.add(source + ":" + run.work_item_id);
        }
      }
    } catch {
      // Unknown history is relevant only to empty results. Keep positive
      // evidence and independently substantiated empty checks available.
      unavailable = true;
      for (const id of owned.keys()) for (const source of sources) needsProof.add(source + ":" + id);
    }
    if (!needsProof.size) continue;
    const ids = [...owned.keys()].filter((id) => sources.some((s) => needsProof.has(s + ":" + id)));
    for (const table of ["work_item_acts", "work_item_publicaciones"]) {
      if (!needsProof.size) break;
      try {
        // Presence witnesses only. Truncation cannot authorize an unseen key.
        const seen = await db.from(table).select("work_item_id,organization_id,source", { count: "exact" })
          .in("work_item_id", ids).in("source", sources).lte("detected_at", to).lte("created_at", to)
          .eq("is_archived", false).order("id").limit(500);
        if (seen.error || !Array.isArray(seen.data)) throw Error("HISTORY");
        for (const row of seen.data) {
          if (owned.has(row.work_item_id) && owned.get(row.work_item_id) === row.organization_id) {
            needsProof.delete(row.source + ":" + row.work_item_id);
          }
        }
        if (seen.count !== seen.data.length && needsProof.size) unavailable = true;
      } catch { unavailable = true; }
    }
    for (const match of needsProof) blocked.add(match);
  }
  return { blocked, unavailable };
}

// Compare the same Bogotá cutoff on consecutive days. Never infer yesterday's
// enrollment from today's membership or call a missing baseline a recovery.
export function compareReadings(items: WorkItemInfo[], today: Reading[], before: Reading[], end: number,
  changed: ReadonlySet<string>, feedComplete: boolean) {
  const members = new Map(items.map((m) => [m.id, m]));
  const previous = new Map(before.map((r) => [key(r), r]));
  const byItem = new Map<string, { expected: number; confirmed: number }>();
  const exceptions: CoverageExceptionRow[] = [], persistence: CoveragePersistenceRow[] = [];
  for (const r of today) {
    const m = members.get(r.work_item_id);
    if (!m || !m.scraping_enabled || isNonJudicial(m.workflow_type)) continue;
    const counts = byItem.get(m.id) ?? { expected: 0, confirmed: 0 };
    counts.expected++;
    if (good(r)) counts.confirmed++;
    byItem.set(m.id, counts);
    const prev = previous.get(key(r));
    const comparable = prev && prev.attempts > 0 && prev.status !== "history" &&
      prev.enrollmentAt === r.enrollmentAt && Date.parse(r.enrollmentAt ?? "") <= end - dayMs;
    const status = !comparable ? "NO_BASELINE" : good(r) ? "RECOVERED_TODAY" :
      good(prev) ? "JOINED_TODAY" : "CHRONIC";
    if (good(r) && (!comparable || good(prev))) continue;
    const kind = r.status === "restricted" ? "RESTRICTED" : r.status === "absent" ? "NO_RECEIPT" :
      r.status === "registration" ? "NO_ENROLLMENT" : r.status === "history" ? "UNVERIFIED_EMPTY" : "INCOMPLETE";
    const identity = { source: r.source, work_item_id: m.id, radicado: null, title: null };
    if (!good(r)) exceptions.push({ ...identity, kind, attempts: r.attempts, last_attempt_at: r.last_attempt_at, label: r.label,
      recurringUnchanged: status === "CHRONIC" && !!r.incidentKey && prev?.incidentKey === r.incidentKey &&
        prev.status === r.status && prev.attempts === r.attempts && feedComplete && !changed.has(m.id) });
    const digits = (m.radicado ?? "").replace(/\D/g, "");
    persistence.push({ ...identity, kind: good(r) ? null : kind, status, despacho: null,
      consecutive_days: status === "CHRONIC" ? 2 : good(r) ? 0 : 1, since_date: null,
      last_day: coverageDay(new Date(end)), last_outcome: r.status, days_since_enrolment: age(m, end) ?? undefined,
      gap_class: r.status === "history" ? "HISTORY_UNVERIFIED" : "DAILY_RECEIPT",
      instancia: digits.length === 23 && !digits.endsWith("00") ? "SEGUNDA" : undefined });
  }
  const portfolio = { total: byItem.size, complete: 0, partial: 0, unconfirmed: 0,
    quiet: 0, completeWithNews: 0, incompleteWithNews: 0, feedComplete };
  for (const [id, counts] of byItem) {
    if (counts.expected === counts.confirmed) {
      portfolio.complete++;
      if (changed.has(id)) portfolio.completeWithNews++;
      else if (feedComplete) portfolio.quiet++;
    } else {
      if (counts.confirmed) portfolio.partial++;
      else portfolio.unconfirmed++;
      if (changed.has(id)) portfolio.incompleteWithNews++;
    }
  }
  return { portfolio, exceptions, persistence };
}

export async function dailyCoverage(db: SupabaseClient, ownerId: string, items: WorkItemInfo[], from: string, to: string,
  failedSources: ReadonlySet<string>, changed: ReadonlySet<string>, feedComplete: boolean) {
  const members = items.filter((m) => m.owner_id === ownerId && (m.lifecycle_state ?? "ACTIVE") === "ACTIVE"
    && !isNonJudicial(m.workflow_type));
  const end = Date.parse(to);
  const today: Reading[] = [], before: Reading[] = [];
  // Reuse this owner's exact enrollment snapshot within this comparison only.
  // The enrollment timestamp still has to predate the earlier cutoff.
  const enrollmentSnapshot = new Map();
  const guard = await legacyEmptyGuard(db, members, end);
  const rows = await recipientCoverage(db, ownerId, members, from, to,
    { details: today, failedSources, unverifiedEmpty: guard.blocked, enrollmentSnapshot });
  const failed = rows.some((r) => r.check_failed);
  const priorEnd = end - dayMs;
  const priorGuard = await legacyEmptyGuard(db, members, priorEnd);
  const prior = await recipientCoverage(db, ownerId, members, midnight(priorEnd), new Date(priorEnd).toISOString(),
    { details: before, unverifiedEmpty: priorGuard.blocked, enrollmentSnapshot });
  const comparisonFailed = priorGuard.unavailable || prior.some((r) => r.check_failed);
  const report = compareReadings(members, today, comparisonFailed ? [] : before, end, changed, feedComplete);
  return { rows, ...report, portfolio: failed ? undefined : report.portfolio,
    comparisonFailed, historyFailed: guard.unavailable };
}

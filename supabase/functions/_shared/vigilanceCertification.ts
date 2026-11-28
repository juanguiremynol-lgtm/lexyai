import { bogotaDay } from "./dailyCompletion.ts";
import { type DailySourceManifest, manifestHash } from "./dailySourceManifest.ts";

type Row = Record<string, any>;
export interface CertificationSnapshot {
  version: number; organization_id: string; as_of: string; today: string;
  ledgers: Row[]; attempts: Row[]; timelines: Row[]; states: Row[];
}
export interface CertificationRow {
  run_date: string; circuit: string; denominator: number | null; source_pairs: number | null;
  excluded_pairs: number;
  source_complete_pairs: number; persistence_complete_pairs: number; late_ingestion_pairs: number;
  complete: number; complete_pairs: number; recorded_attempts: number; failed: number; pending: number;
  manifest_issue: string | null; cohort_hash: string | null; causes: Record<string, number>;
  percent: number | null;
}

function originalObservation(value: unknown, day: string, finished: unknown, asOf: string): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return false;
  const observed = new Date(value), end = new Date(String(finished));
  // JS otherwise normalizes impossible civil dates such as February 31.
  const date = value.slice(0, 10), civil = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(observed.getTime()) && civil.toISOString().slice(0, 10) === date
    && bogotaDay(observed) === day && observed <= end && end <= new Date(asOf);
}
function code(value: unknown): string { return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,99}$/.test(value) ? value : "EVIDENCE_INCOMPLETE"; }
function countCause(row: CertificationRow, cause: unknown) { const key = code(cause); row.causes[key] = (row.causes[key] ?? 0) + 1; }
function persistenceCertified(evidence: Row): boolean {
  if (evidence.persistencia_completa !== true || evidence.persistence_uncertain === true || evidence.commit_uncertain === true) return false;
  const summary = evidence.persistence_summary;
  if (summary != null && (typeof summary !== "object" || Array.isArray(summary))) return false;
  for (const field of ["errored", "error_count", "rejected", "unaccounted", "unaccounted_count"]) {
    if (summary && field in summary && (typeof summary[field] !== "number" || summary[field] !== 0)) return false;
  }
  return true;
}

export async function buildVigilanceCertification(snapshot: CertificationSnapshot) {
  if (snapshot.version !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.today)
    || bogotaDay(new Date(snapshot.as_of)) !== snapshot.today) throw new Error("CERTIFICATION_SNAPSHOT_INVALID");
  const rows: CertificationRow[] = [];
  for (let offset = 7; offset >= 1; offset--) {
    const day = new Date(new Date(`${snapshot.today}T12:00:00Z`).getTime() - offset * 86400_000).toISOString().slice(0, 10);
    const ledgers = snapshot.ledgers.filter((row) => row.run_date === day);
    let manifest: DailySourceManifest | null = ledgers.length === 1 ? ledgers[0].manifest : null;
    let manifestIssue = ledgers.length > 1 ? "ACTS_MANIFEST_AMBIGUOUS" : "ACTS_SOURCE_MANIFEST_NOT_PERSISTED";
    if (manifest) {
      const { sha256, ...content } = manifest;
      const unique = new Set(manifest.entries?.map((entry) => `${entry.work_item_id}:${entry.source}`));
      if (manifest.version !== 1 || manifest.channel !== "acts" || manifest.run_date !== day
        || manifest.organization_id !== snapshot.organization_id || !Array.isArray(manifest.entries)
        || unique.size !== manifest.entries.length
        || new Set(manifest.entries.map((entry) => entry.work_item_id)).size !== manifest.work_item_count
        || manifest.entries.some((entry) => !/^\d{23}$/.test(entry.radicado)
          || !["cpnu", "samai"].includes(entry.source)
          || !["cpnu", "samai", "tutelas"].includes(entry.circuit)
          || entry.required !== (entry.enrollment !== "disabled"))
        || sha256 !== await manifestHash(content)) {
        manifest = null; manifestIssue = "ACTS_SOURCE_MANIFEST_INVALID";
      }
    }
    for (const circuit of ["cpnu", "samai", "tutelas", "publicaciones", "samai_estados"]) {
      const row: CertificationRow = { run_date: day, circuit, denominator: null, source_pairs: null,
        excluded_pairs: 0,
        source_complete_pairs: 0, persistence_complete_pairs: 0, late_ingestion_pairs: 0,
        complete: 0, complete_pairs: 0, recorded_attempts: 0, failed: 0, pending: 0,
        manifest_issue: null, cohort_hash: null, causes: {}, percent: null };
      if (circuit === "publicaciones" || circuit === "samai_estados") {
        const runs = snapshot.states.filter((run) => run.run_date === day && run.channel === circuit);
        const run = runs[0];
        row.manifest_issue = runs.length === 0 ? "STATES_MANIFEST_MISSING" : runs.length !== 1 ? "STATES_MANIFEST_AMBIGUOUS"
          : run.selected_count !== run.global_snapshot_count ? "STATES_MANIFEST_COUNT_MISMATCH"
          : run.unresolved_organization_count > 0 ? "STATES_ORGANIZATION_UNRESOLVED" : null;
        const items: Row[] = runs.flatMap((item) => item.items);
        if (!row.manifest_issue) {
          row.denominator = items.length; row.source_pairs = items.length;
          row.cohort_hash = await manifestHash(items.map((item) => item.work_item_id).sort());
        }
        for (const item of items) {
          const result = item.result ?? {};
          const provider = String(result.provider_used ?? "").toLowerCase().split(/[+,/|]/).map((part) => part.trim());
          const sourceComplete = item.status === "SUCCESS" && item.error_code == null && result.ok === true
            && result.work_item_id === item.work_item_id && result.source_complete === true
            && result.partial !== true && result.error_code == null && Array.isArray(result.errors) && !result.errors.length
            && result.attributed === true && provider.includes(circuit)
            && originalObservation(result.source_observed_at, day, item.finished_at, snapshot.as_of)
            && (circuit !== "samai_estados" || new Date(item.finished_at).getTime() - new Date(result.source_observed_at).getTime() <= 20 * 3600_000)
            && (circuit !== "publicaciones" || result.daily_plan_complete === true && result.native_daily_plan_complete === true);
          const persisted = sourceComplete && persistenceCertified(result);
          const late = persisted && bogotaDay(new Date(item.finished_at)) !== day;
          const complete = persisted && !late;
          row.source_complete_pairs += sourceComplete ? 1 : 0;
          row.persistence_complete_pairs += persisted ? 1 : 0;
          row.late_ingestion_pairs += late ? 1 : 0;
          row.recorded_attempts += item.attempts > 0 ? 1 : 0;
          if (complete) row.complete++;
          else { row.failed += item.status === "FAILED" ? 1 : 0; row.pending += item.status !== "FAILED" ? 1 : 0;
            countCause(row, late ? "LATE_INCORPORATION" : sourceComplete && !persisted ? "PERSISTENCE_NOT_CERTIFIED" : item.error_code); }
        }
        row.complete_pairs = row.complete;
      } else {
        const attempts = snapshot.attempts.filter((attempt) => attempt.run_date === day && attempt.source === circuit);
        row.recorded_attempts = attempts.filter((attempt) => attempt.attempts > 0).length;
        if (!manifest) row.manifest_issue = manifestIssue;
        else {
          const entries = manifest.entries.filter((entry) => entry.required && entry.circuit === circuit);
          const excluded = manifest.entries.filter((entry) => !entry.required && entry.circuit === circuit);
          row.excluded_pairs = excluded.length;
          for (const entry of excluded) countCause(row, entry.reason);
          const members = [...new Set(entries.map((entry) => entry.work_item_id))];
          row.denominator = members.length; row.source_pairs = entries.length;
          row.cohort_hash = await manifestHash(entries.map((entry) => `${entry.work_item_id}:${entry.radicado}:${entry.source}`).sort());
          for (const id of members) {
            let complete = true;
            for (const entry of entries.filter((member) => member.work_item_id === id)) {
              // A combined tutela result is not two independently certified
              // source observations. Require a specific one-source receipt.
              const evidence = entry.enrollment === "enabled" ? snapshot.timelines.filter((timeline) =>
                timeline.work_item_id === id && ["success", "empty"].includes(timeline.status)
                && timeline.error_code == null && timeline.source_complete === true
                && (timeline.providers?.length === 1 ? timeline.providers[0] : timeline.provider) === entry.source
                && originalObservation(timeline.source_observed_at, day, timeline.finished_at, snapshot.as_of)) : [];
              const persisted = evidence.filter(persistenceCertified);
              const found = persisted.some((timeline) => bogotaDay(new Date(timeline.finished_at)) === day);
              const late = !found && persisted.length > 0;
              row.source_complete_pairs += evidence.length > 0 ? 1 : 0;
              row.persistence_complete_pairs += persisted.length > 0 ? 1 : 0;
              row.late_ingestion_pairs += late ? 1 : 0;
              if (found) row.complete_pairs++;
              else { complete = false; countCause(row, entry.reason ?? (late ? "LATE_INCORPORATION"
                : evidence.length > 0 ? "PERSISTENCE_NOT_CERTIFIED" : "SOURCE_RECEIPT_NOT_CERTIFIED")); }
            }
            if (complete) row.complete++;
            else {
              const attempt = attempts.find((item) => item.work_item_id === id);
              if (["FAILED", "ERROR"].includes(attempt?.status)) row.failed++;
              else row.pending++;
            }
          }
        }
      }
      if (row.denominator !== null && row.denominator > 0 && !row.manifest_issue) row.percent = Math.round(10000 * row.complete / row.denominator) / 100;
      rows.push(row);
    }
  }
  const circuits = ["cpnu", "samai", "tutelas", "publicaciones", "samai_estados"].map((circuit) => {
    const days = rows.filter((row) => row.circuit === circuit);
    const comparable = days.every((day) => !day.manifest_issue && day.denominator !== null && day.denominator > 0)
      && new Set(days.map((day) => day.cohort_hash)).size === 1;
    return { circuit, comparable_seven_days: comparable,
      at_least_99_percent_each_day: comparable && days.every((day) => day.complete / day.denominator! >= 0.99) };
  });
  return { version: 1, organization_id: snapshot.organization_id, generated_at: snapshot.as_of,
    closed_days: 7, evidence_scope: "APPLICATION_RECORDED_EVIDENCE", independent_origin_reconciliation: false,
    rows, circuits };
}

/** Called by the existing digest, never by a new scheduler or scraper. */
export async function recordVigilanceCertification(db: any, organizationId: string, persist: boolean) {
  const { data, error } = await db.rpc("vigilance_certification_snapshot_20261128", { _organization_id: organizationId });
  if (error) throw new Error("CERTIFICATION_SNAPSHOT_UNAVAILABLE");
  const report = await buildVigilanceCertification(data);
  if (report.organization_id !== organizationId) throw new Error("CERTIFICATION_ORGANIZATION_MISMATCH");
  if (persist) {
    const { error: writeError } = await db.from("cron_state").upsert({ key: `vigilance:seven-closed-days:${organizationId}`,
      value: report, updated_at: report.generated_at }, { onConflict: "key" });
    if (writeError) throw new Error("CERTIFICATION_RECEIPT_PERSIST_FAILED");
  }
  return report;
}

import { deltaStatus } from "./deltaGate.ts";

type Status = NonNullable<Awaited<ReturnType<typeof deltaStatus>>>;
type Matter = { id: string; organization_id: string; radicado: string };
export type DeltaRetry = {
  day: string;
  source: "samai" | "cpnu";
  after: string;
  next: string;
  head: string;
  observed: string;
  run: string | null;
  pending: boolean;
};

const digits = (s: unknown): s is string => typeof s === "string" && /^(0|[1-9][0-9]{0,18})$/.test(s);

export function validRetry(r: DeltaRetry, day: string, workflow: string, allowTutelaProbe=false) {
  return !!r && r.day === day &&
    (r.source === "samai"
      ? workflow === "CPACA"
      : r.source === "cpnu" && (["CGP", "LABORAL", "EJECUTIVO", "PENAL_906"].includes(workflow) ||
        (allowTutelaProbe && workflow==="TUTELA" && r.pending===false && r.after===r.head))) &&
    digits(r.after) && digits(r.next) && digits(r.head) &&
    BigInt(r.after) <= BigInt(r.next) && BigInt(r.next) <= BigInt(r.head) &&
    (r.next !== r.after || (r.next === r.head && !r.pending)) &&
    typeof r.pending === "boolean" && typeof r.observed === "string" &&
    (r.source === "cpnu" ? r.run === null : typeof r.run === "string" && r.run.length > 0);
}

export function retryMatches(r: DeltaRetry, d: Status | null) {
  return !!d && d.observed === r.observed && d.run === r.run && d.pending === r.pending &&
    d.page.source === r.source && d.page.after === r.after && d.page.next === r.next && d.page.head === r.head;
}

// The old result says the *entire feed* was not persisted even though the
// page was acknowledged. A later probe must also verify the CAS cursor,
// the observed time, the run and the exact post-write signature.
export function moreChanges(result: any, source: string) {
  return result?.code === "DELTA_MORE_CHANGES" && result.result_code === "PENDING_UPSTREAM" &&
    result.source_complete === false && result.ok === false && result.partial === true &&
    result.source_query_attempted === false && result.provider_used === source &&
    digits(result.delta_revision) && result.delta_revision !== "0" &&
    Number.isSafeInteger(result.changed_rows) && result.changed_rows > 0 &&
    !result.commit_uncertain && !result.persistence_uncertain && !result.persistence_unknown?.length &&
    !result.errors?.length && !result.error && !result.error_code &&
    (result.delta_page_persisted === true || !Object.hasOwn(result, "delta_page_persisted"));
}

export function retryCause(a: any, id: string, source: string) {
  const r = a?.result;
  if (
    !["samai", "cpnu"].includes(source) || r?.work_item_id !== id ||
    r.provider_used !== source || r.ok !== false || r.partial !== true || r.source_complete !== false ||
    r.source_query_attempted !== false || r.error || r.error_code || r.errors?.length ||
    r.commit_uncertain || r.persistence_uncertain || r.persistence_unknown?.length
  ) return false;
  if (a.error_code === "PENDING_UPSTREAM") return moreChanges(r, source);
  return r.persistencia_completa !== false && r.inserted_count === 0 && r.skipped_count === 0 && (
    (r.code === "DELTA_SOURCE_INCOMPLETE" && ["SOURCE_INCOMPLETE", r.code].includes(a.error_code)) ||
    (r.code === "DELTA_CONFIRMATION_PENDING" && a.error_code === r.code)
  );
}

// Only change metadata. A stale or absent observation cannot consume a
// judicial-source lease. Any edits after the probe are checked by the callee.
export async function probeDeltaRetry(
  db: any,
  w: Matter,
  source: string,
  day: string,
  result: any,
): Promise<DeltaRetry | null> {
  if (source !== "cpnu" && source !== "samai") return null;
  const d = await deltaStatus(db, w, source, day, "probe");
  if (!d || d.page.after === null || (d.pending && !d.page.changes.length)) return null;
  if (
    result.code === "DELTA_MORE_CHANGES" && (d.pending || d.page.after !== result.delta_revision ||
      d.prior.observed !== result.source_observed_at || d.prior.run !== result.source_run_id ||
      d.page.changes.length === 0)
  ) return null;
  return {
    day,
    source,
    after: d.page.after,
    next: d.page.next,
    head: d.page.head,
    observed: d.observed,
    run: d.run,
    pending: d.pending,
  };
}

// A valid transport receipt is insufficient even for an unchanged cursor.
export function confirmedDeltaRetry(r: DeltaRetry, id: string, value: any) {
  const changed = r.after !== r.next;
  return !r.pending && r.next === r.head && value?.ok === true && value.work_item_id === id &&
    value.provider_used === r.source && value.source_complete === true &&
    value.persistencia_completa === true &&
    value.source_query_attempted === false && value.source_observed_at === r.observed &&
    value.source_run_id === r.run && value.delta_revision === r.head &&
    Array.isArray(value.providers_confirmed) && value.providers_confirmed.includes(r.source) &&
    Number.isSafeInteger(value.changed_rows) &&
    (changed
      ? value.code === "DELTA_CONFIRMED" && value.result_code === "SUCCESS_WITH_DATA" && value.changed_rows > 0
      : value.code === "DELTA_UNCHANGED" && value.result_code === "SUCCESS_EMPTY" && value.changed_rows === 0);
}

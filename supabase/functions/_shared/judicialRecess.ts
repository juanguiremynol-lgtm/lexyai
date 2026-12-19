/**
 * Reporting only. Never changes a judicial term, admission, receipt, alert
 * on an actual event, or claim of complete coverage. One published period,
 * never projected onto another year. CSJ announcement 253017184, 2026-12-18.
 */
const start = Date.UTC(2026, 11, 20);
const endExclusive = Date.UTC(2027, 0, 11);
const day = 86_400_000;
const bogota = new Intl.DateTimeFormat("en-CA", {
  year: "numeric", month: "2-digit", day: "2-digit", timeZone: "America/Bogota",
});

function localDay(at: Date): number {
  if (!Number.isFinite(at.getTime())) return NaN;
  const parts = Object.fromEntries(bogota.formatToParts(at).map((p) => [p.type, p.value]));
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day);
}

export function inJudicialRecess(at: Date): boolean {
  const stamp = localDay(at);
  return stamp >= start && stamp < endExclusive;
}

// A quiet-period reminder must not fire upon reopening solely because
// collective holidays filled the observation window. Only the informational
// threshold changes. Continue to report the original elapsed calendar days.
export function quietLookback(at: Date, days: number): number {
  const stamp = localDay(at);
  if (!Number.isFinite(stamp) || stamp <= start || stamp - days * day >= endExclusive) return days;
  return days + (Math.min(stamp, endExclusive) - start) / day;
}

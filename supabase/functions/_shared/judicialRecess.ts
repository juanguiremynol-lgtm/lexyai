/**
 * Informational notices only. Never compute a deadline or decide if a
 * court is open, a source should run, or a check is complete here.
 * Ley 31/1971 art. 1, CSJ announcement 253017184. Sunday is independent
 * of the two extended breaks (including the Sunday before Holy Week).
 */
const day = 86_400_000;
const bogota = new Intl.DateTimeFormat("en-CA", {
  year: "numeric", month: "2-digit", day: "2-digit", timeZone: "America/Bogota",
});

export function bogotaDateStamp(at: Date): number {
  if (!Number.isFinite(at.getTime())) return NaN;
  const parts = Object.fromEntries(bogota.formatToParts(at).map((p) => [p.type, p.value]));
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day);
}

// Gregorian Easter Sunday (Meeus/Jones/Butcher), using UTC for date
// arithmetic on the already-local calendar day. No host timezone involved.
function easter(year: number): number {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - Math.floor(b / 4) - g + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const value = h + l - 7 * m + 114;
  return Date.UTC(year, Math.floor(value / 31) - 1, value % 31 + 1);
}

function periods(year: number) {
  const sunday = easter(year);
  return [
    { kind: "YEAR_END", start: Date.UTC(year - 1, 11, 20), end: Date.UTC(year, 0, 11) },
    { kind: "HOLY_WEEK", start: sunday - 6 * day, end: sunday + day },
    { kind: "YEAR_END", start: Date.UTC(year, 11, 20), end: Date.UTC(year + 1, 0, 11) },
  ] as const;
}

export function recessKind(stamp: number) {
  return periods(new Date(stamp).getUTCFullYear())
    .find(p => stamp >= p.start && stamp < p.end)?.kind ?? null;
}

export function inJudicialRecess(at: Date): boolean {
  return recessKind(bogotaDateStamp(at)) !== null;
}

// One line inside the existing digest. Never a separate message.
export function calendarNote(at: Date): string | null {
  const stamp = bogotaDateStamp(at);
  if (!Number.isFinite(stamp)) return null;
  const year = new Date(stamp).getUTCFullYear();
  if (stamp === Date.UTC(year, 11, 17)) {
    return "Día de la Rama Judicial. La vigilancia continúa.";
  }
  const active = periods(year).find(p => stamp >= p.start - day && stamp < p.end);
  if (!active) return null;
  const label = active.kind === "HOLY_WEEK" ? "Semana Santa" : "Vacancia judicial";
  const until = new Intl.DateTimeFormat("es-CO", {
    timeZone: "UTC", day: "numeric", month: "long", year: "numeric",
  }).format(new Date(active.end - day));
  const timing = stamp < active.start
    ? (active.kind === "HOLY_WEEK" ? "Mañana empieza la Semana Santa" : "Mañana empieza la vacancia judicial") +
      ", que termina el " + until
    : label + " hasta el " + until + " inclusive";
  return timing + ". La vigilancia continúa y puede haber publicaciones.";
}

// A quiet-period reminder must not fire upon reopening solely because
// collective holidays filled the observation window. Only the informational
// threshold changes. Continue to report the original elapsed calendar days.
export function quietLookback(at: Date, days: number): number {
  const stamp = bogotaDateStamp(at);
  if (!Number.isFinite(stamp)) return days;
  // The 30/45 day checks may encounter both breaks in a short spring.
  // Expand backwards once per disjoint interval, latest first.
  let span = days;
  for (const p of [...periods(new Date(stamp).getUTCFullYear())].reverse()) {
    if (stamp > p.start && stamp - span * day < p.end) {
      span += (Math.min(stamp, p.end) - p.start) / day;
    }
  }
  return span;
}

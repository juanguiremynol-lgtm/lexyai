/** Source-window evidence and completion of PP's required daily plan are
 * independent. Unknown/missing plans never imply daily completion. This is
 * shared by the banner, timeline and MCP's source reader. */
export function hasRequiredDailyPlan(providers: string[], metadata?: Record<string, unknown> | null): boolean {
  if (!providers.includes("publicaciones")) return true;
  const window = metadata?.pp_window;
  return !!window && typeof window === "object" && !Array.isArray(window)
    && (window as Record<string, unknown>).daily_plan_complete === true;
}

/** SAMAI fixation evidence expires after twenty hours AND at Bogotá midnight.
 * Other source observations retain the existing same-day freshness rule. */
export function hasCurrentSourceObservation(providers: string[], observation: unknown, now = new Date()): boolean {
  if (typeof observation !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(observation)) return false;
  const observed = Date.parse(observation);
  if (!Number.isFinite(observed) || observed > now.getTime() + 60_000) return false;
  const day = (value: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(value);
  return day(new Date(observed)) === day(now)
    && (!providers.includes("samai_estados") || now.getTime() - observed <= 20 * 3600_000);
}

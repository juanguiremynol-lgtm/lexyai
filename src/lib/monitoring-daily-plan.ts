/** Source-window evidence and completion of PP's required daily plan are
 * independent. Unknown/missing plans never imply daily completion. This is
 * shared by the banner, timeline and MCP's source reader. */
export function hasRequiredDailyPlan(providers: string[], metadata?: Record<string, unknown> | null): boolean {
  if (!providers.includes("publicaciones")) return true;
  const window = metadata?.pp_window;
  return !!window && typeof window === "object" && !Array.isArray(window)
    && (window as Record<string, unknown>).daily_plan_complete === true;
}

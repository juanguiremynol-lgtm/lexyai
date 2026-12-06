import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { publicationDailyDeferral } from "./dailyPublication.ts";

Deno.test("only terminal daily cycles enter stored PP recovery", () => {
  for (const status of ["DONE", "PARTIAL", "FAILED", "PENDING_UPSTREAM"]) {
    assertEquals(publicationDailyDeferral({ started: true, status }), null);
  }
  for (const status of ["STARTED", "PENDING", null, "UNKNOWN"]) {
    assertEquals(publicationDailyDeferral({ started: true, status, next_eligible_at: "2026-12-06T05:01:00Z" }),
      { code: "DAILY_UPDATE_ALREADY_STARTED", nextEligibleAt: "2026-12-06T05:01:00Z" });
  }
  assertEquals(publicationDailyDeferral({ started: false }), null);
  assertEquals(publicationDailyDeferral(null), null);
});

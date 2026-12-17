import assert from "node:assert/strict";
import { createClient } from "npm:@supabase/supabase-js@2";
import { digestCoverageIncomplete } from "./content.ts";
import { explainScope, tutelaCoverage } from "./coverageScope.ts";
import type { SourceQualityRow } from "./types.ts";

const from = "2025-02-02T13:00:00Z", to = "2025-02-03T13:00:00Z";
const member = {
  id: "one", workflow_type: "TUTELA", lifecycle_state: "ACTIVE", scraping_enabled: true, organization_id: "test",
};
const pp: SourceQualityRow = {
  source: "publicaciones", label: "Publicaciones", chain: ["TUTELA", "CGP"], expected_count: 2,
  attempted_count: 1, usable_confirmed_count: 1, success_count: 1, success_empty_count: 0,
  restricted_count: 0, not_found_count: 0, pending_upstream_count: 0, error_count: 0,
  state: "SOURCE_DEGRADED_PARTIAL", authoritative: false,
};
const enrollment = [
  { work_item_id: member.id, organization_id: "test", provider_key: "samai", scope: "ACTS", enabled: true },
  { work_item_id: member.id, organization_id: "test", provider_key: "samai_estados", scope: "PUBS", enabled: true },
];
const act = {
  work_item_id: member.id, organization_id: null, provider: "samai", providers: ["samai"], operation: "acts",
  started_at: "2025-02-03T12:00:00Z", finished_at: "2025-02-03T12:01:00Z", created_at: "2025-02-03T12:01:01Z",
  observed: "2025-02-03T11:00:00Z", status: "success", error_code: null,
  complete: true, persisted: true, persistence_uncertain: false, commit_uncertain: false,
};
const state = {
  ...act, organization_id: "test", provider: "samai_estados", providers: ["samai_estados"],
  operation: "publicaciones", status: "empty",
};

// Exercise the actual PostgREST client with a local transport. The fixture
// returns adversarial rows too, so an incorrect identity cannot pass locally.
function fixture(receipts: unknown[], registrations = enrollment, truncated = false) {
  const calls: URL[] = [];
  const db = createClient("https://example.invalid", "fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch(input) {
        const url = new URL(String(input));
        calls.push(url);
        const events = url.pathname.endsWith("/work_item_sync_timeline");
        const rows = events ? receipts : registrations;
        const total = rows.length + Number(events && truncated);
        return Promise.resolve(new Response(JSON.stringify(rows), { headers: {
          "content-type": "application/json", "content-range": "*/" + total,
        } }));
      },
    },
  });
  return { db, calls };
}

Deno.test("disabled extraction explains a gap without shrinking the SQL denominator or inventing attempts", () => {
  const items = [member, { ...member, id: "two", workflow_type: "CGP", scraping_enabled: false },
    { ...member, id: "other", workflow_type: "CPACA" }, { ...member, id: "archive", lifecycle_state: "ARCHIVED" }];
  assert.deepEqual(explainScope(pp, items), { ...pp, extraction_disabled_count: 1, tutela_count: 1 });
  assert.equal(explainScope(pp, items.slice(0, 1)), pp);
  assert.equal(explainScope(pp, [member, member]), pp);
  assert.equal(explainScope({ ...pp, routing_skipped_count: 1 }, items).extraction_disabled_count, undefined);
  assert.equal(explainScope({ ...pp, excluded_by_profile: 1 }, items).extraction_disabled_count, undefined);
  assert.equal(digestCoverageIncomplete([{ ...pp, authoritative: true, usable_confirmed_count: 3 }]), true);
});

Deno.test("tutela acts and states have separate evidence, retries count once, no case content is requested", async () => {
  const { db, calls } = fixture([act, act, state]);
  const rows = await tutelaCoverage(db, [member, { ...member, id: "excluded", scraping_enabled: false },
    { ...member, id: "other", workflow_type: "CPACA" }], [pp], from, to);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.searchParams.get("work_item_id"), "in.(one)");
    assert.doesNotMatch(call.searchParams.get("select")!, /title|radicado|description|document|^\*$/);
  }
  assert.equal(calls[1].searchParams.get("finished_at"), "lte." + to);
  assert.equal(calls[1].searchParams.get("started_at"), "gte." + from);
  assert.deepEqual(rows.map((r) => [r.source, r.expected_count, r.success_count, r.success_empty_count]),
    [["samai", 1, 1, 0], ["samai_estados", 1, 0, 1]]);
  assert.equal(digestCoverageIncomplete(rows), false);
  assert.equal(digestCoverageIncomplete([pp, ...rows]), true);
});

Deno.test("no credit for aggregate, wrong owner/channel, stale, late, partial or uncertain receipts", async () => {
  for (const change of [
    { providers: ["cpnu", "samai"] }, { work_item_id: "another" }, { organization_id: "other" },
    { operation: "publicaciones" }, { status: "deduplicated" }, { complete: false }, { persisted: "true" },
    { persistence_uncertain: true }, { commit_uncertain: true }, { persisted: false }, { error_code: "PENDING" },
    { observed: null }, { observed: "2025-02-02T12:59:59Z" }, { observed: "2025-02-03T12:02:00Z" },
    { created_at: "2025-02-03T13:01:00Z" }, { finished_at: "2025-02-03T13:01:00Z" },
  ]) {
    const rows = await tutelaCoverage(fixture([{ ...act, ...change }, state]).db, [member], [], from, to);
    assert.deepEqual(rows.map((r) => r.usable_confirmed_count), [0, 1], JSON.stringify(change));
    assert.equal(digestCoverageIncomplete(rows), true);
  }
});

Deno.test("SAMAI Estados requires the same Bogotá day and at most twenty hours", async () => {
  const stale = { ...state, observed: "2025-02-03T04:59:59Z" };
  const rows = await tutelaCoverage(fixture([stale]).db, [member], [], from, to);
  assert.equal(rows[1].usable_confirmed_count, 0);
  const old = { ...state, observed: "2025-02-03T05:00:00Z" };
  const late = await tutelaCoverage(fixture([old]).db, [member], [], "2025-02-03T03:00:00Z", "2025-02-04T03:00:00Z");
  assert.equal(late[1].usable_confirmed_count, 0);
});

Deno.test("missing enrollment remains required, disabled is disclosed, truncated receipts fail closed", async () => {
  const disabled = [{ ...enrollment[1], enabled: false }];
  const rows = await tutelaCoverage(fixture([act, state], disabled).db, [member], [], from, to);
  assert.equal(rows[0].expected_count, 1);
  assert.equal(rows[0].enrollment_missing_count, 1);
  assert.equal(rows[0].usable_confirmed_count, 0);
  assert.equal(rows[1].expected_count, 0);
  assert.equal(rows[1].disabled_enrollment_count, 1);
  assert.equal(digestCoverageIncomplete(rows), true);
  const failed = await tutelaCoverage(fixture([act, state], enrollment, true).db, [member], [], from, to);
  assert.ok(failed.every((r) => r.check_failed));
  assert.equal(digestCoverageIncomplete(failed), true);
});

Deno.test("no extra query for CPACA or when the SQL chains already contain tutelas", async () => {
  const { db, calls } = fixture([]);
  const base = ["samai", "samai_estados"].map((source) => ({ ...pp, source, chain: ["CPACA", "TUTELA"] }));
  assert.deepEqual(await tutelaCoverage(db, [member], base, from, to), []);
  assert.deepEqual(await tutelaCoverage(db, [{ ...member, workflow_type: "CPACA" }], [], from, to), []);
  assert.equal(digestCoverageIncomplete(await tutelaCoverage(db, [member, member], [], from, to)), true);
  assert.equal(digestCoverageIncomplete(await tutelaCoverage(db, [{ ...member, scraping_enabled: null }], [], from, to)), true);
  assert.equal(calls.length, 0);
});

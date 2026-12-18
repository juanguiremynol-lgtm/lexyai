import assert from "node:assert/strict";
import { createClient } from "npm:@supabase/supabase-js@2";
import { digestCoverageIncomplete } from "./content.ts";
import { recipientCoverage } from "./coverageScope.ts";

const from = "2025-02-02T13:00:00Z", to = "2025-02-03T13:00:00Z";
const member = {
  id: "one", owner_id: "owner", workflow_type: "TUTELA", lifecycle_state: "ACTIVE", scraping_enabled: true, organization_id: "test",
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
function fixture(receipts: unknown[], registrations = enrollment, truncated = false, byId = false) {
  const calls: URL[] = [];
  const db = createClient("https://example.invalid", "fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch(input) {
        const url = new URL(String(input));
        calls.push(url);
        const events = url.pathname.endsWith("/work_item_sync_timeline");
        const raw = events ? receipts : registrations;
        const ids = new Set(url.searchParams.get("work_item_id")?.slice(4, -1).split(","));
        const rows = byId ? raw.filter((r) => ids.has((r as { work_item_id: string }).work_item_id)) : raw;
        const total = rows.length + Number(events && truncated);
        return Promise.resolve(new Response(JSON.stringify(rows), { headers: {
          "content-type": "application/json", "content-range": "*/" + total,
        } }));
      },
    },
  });
  return { db, calls };
}

const cpnu = { ...act, provider: "cpnu", providers: ["cpnu"], source_only: "cpnu", status: "empty" };
const pp = { ...state, provider: "publicaciones", providers: ["publicaciones"], plan_complete: true, plan_day: "2025-02-03" };
const ordinary = { ...member, workflow_type: "CGP" };
const ordinaryEnrollment = [
  { ...enrollment[0], provider_key: "cpnu" },
  { ...enrollment[1], provider_key: "publicaciones" },
];

Deno.test("recipient scope excludes disabled extraction without subtracting other owners' results or dropping tutelas", async () => {
  const disabled = { ...member, id: "two", workflow_type: "CGP", scraping_enabled: false };
  const items = [member, disabled, { ...ordinary, owner_id: "another", id: "other" },
    { ...member, id: "archive", lifecycle_state: "ARCHIVED" }];
  const { db, calls } = fixture([act, act, state, cpnu, pp, { ...pp, work_item_id: "other" }],
    [...enrollment, ...ordinaryEnrollment]);
  const rows = await recipientCoverage(db, "owner", items, from, to);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.searchParams.get("work_item_id"), "in.(one)");
    assert.doesNotMatch(call.searchParams.get("select")!, /title|radicado|description|document|^\*$/);
  }
  assert.equal(calls[1].searchParams.get("finished_at"), "lte." + to);
  assert.equal(calls[1].searchParams.get("started_at"), "gte." + from);
  assert.match(calls[1].searchParams.get("select")!, /plan_complete:metadata->pp_window->daily_plan_complete/);
  assert.deepEqual(rows.map((r) => [r.source, r.expected_count, r.success_count, r.success_empty_count, r.extraction_disabled_count]),
    [["cpnu", 1, 0, 1, 1], ["publicaciones", 1, 0, 1, 1], ["samai", 1, 1, 0, 0], ["samai_estados", 1, 0, 1, 0]]);
  assert.equal(digestCoverageIncomplete(rows), false);
});

Deno.test("each of the six routes uses its own active portfolio and counts each provider receipt only once", async () => {
  const items = Array.from({ length: 80 }, (_, i) => ({
    ...member, id: String(i), workflow_type: i < 52 ? "CGP" : i < 65 ? "TUTELA" : "CPACA", scraping_enabled: i >= 2,
  }));
  const registrations = items.flatMap((item) => [...ordinaryEnrollment, ...enrollment].map((e) => ({ ...e, work_item_id: item.id })));
  const receipts = items.flatMap((item) => [
    ...(Number(item.id) < 52 ? [cpnu, cpnu] : []), ...(Number(item.id) < 4 ? [pp] : []),
    ...(Number(item.id) >= 65 ? [act, state] : []),
  ].map((event) => ({ ...event, work_item_id: item.id })));
  // Each simulated PostgREST page is limited to the IDs requested by the digest.
  const { db, calls } = fixture(receipts, registrations, false, true);
  const rows = await recipientCoverage(db, "owner", items, from, to);
  assert.equal(calls.length, 4);
  assert.deepEqual(rows.map((r) => [r.source, r.expected_count, r.usable_confirmed_count, r.extraction_disabled_count]),
    [["cpnu", 63, 50, 2], ["publicaciones", 63, 2, 2], ["samai", 15, 15, 0], ["samai_estados", 15, 15, 0],
      ["samai", 13, 0, 0], ["samai_estados", 13, 0, 0]]);
  assert.equal(rows[0].tutela_count, 13);
  assert.equal(rows.reduce((sum, r) => sum + r.expected_count, 0), 182);
  assert.equal(digestCoverageIncomplete(rows), true);
});

Deno.test("a CPNU-only tutela receipt survives an aggregate pending result without certifying SAMAI", async () => {
  const trace = { ...cpnu, aggregate_complete: false, adapter_version: "cpnu-source-receipt-v1", trace_id: "same", queried: false };
  const pending = { ...cpnu, source_only: null, trace_id: "same", queried: false, status: "pending_upstream",
    error_code: "TUTELA_UNION_PENDING", complete: false, finished_at: "2025-02-03T12:01:01Z" };
  const db = fixture([trace, pending, pp], [...ordinaryEnrollment, ...enrollment]).db;
  const rows = await recipientCoverage(db, "owner", [member], from, to);
  assert.deepEqual(rows.map((r) => r.usable_confirmed_count), [1, 1, 0, 0]);
  assert.equal(digestCoverageIncomplete(rows), true);
  for (const change of [{ trace_id: null }, { trace_id: "different" }, { observed: "2025-02-03T11:30:00Z" },
    { queried: true }, { commit_uncertain: true }, { persistence_uncertain: true }]) {
    const different = fixture([{ ...pending, ...change }, trace], ordinaryEnrollment).db;
    const result = await recipientCoverage(different, "owner", [member], from, to);
    assert.equal(result[0].usable_confirmed_count, 0, JSON.stringify(change));
  }
});

Deno.test("legacy tutela PP without source_only must prove a persisted, complete daily plan with zero rows", async () => {
  const legacy = { ...pp, source_only: null, aggregate_complete: false, function_name: "sync-publicaciones-by-work-item",
    adapter_version: null, queried: false, plan_outcome: "SUCCESS_EMPTY", records_inserted: 0, records_skipped: 0 };
  const rows = await recipientCoverage(fixture([legacy], ordinaryEnrollment).db, "owner", [member], from, to);
  assert.deepEqual(rows.map((r) => r.usable_confirmed_count), [0, 1, 0, 0]);
  for (const change of [{ plan_complete: false }, { plan_day: null }, { plan_outcome: "PARTIAL" }, { records_inserted: 1 },
    { records_skipped: 1 }, { queried: true }, { persisted: false }, { status: "success" }, { function_name: "other" },
    { adapter_version: "other" }, { source_only: "samai_estados" }, { providers: ["publicaciones", "samai_estados"] }]) {
    const db = fixture([{ ...legacy, ...change }], ordinaryEnrollment).db;
    assert.equal((await recipientCoverage(db, "owner", [member], from, to))[1].usable_confirmed_count, 0, JSON.stringify(change));
  }
  const other = await recipientCoverage(fixture([legacy], ordinaryEnrollment).db, "owner", [ordinary], from, to);
  assert.equal(other[1].usable_confirmed_count, 0);
});

Deno.test("legacy CPNU stored success is credited only from the scoped receipt with a matching adjacent wrapper", async () => {
  const scoped = { ...cpnu, status: "success", function_name: "sync-by-work-item", adapter_version: "cpnu-stored-receipt-v1",
    aggregate_complete: false, trace_id: "trace", queried: false };
  const wrapper = { ...scoped, aggregate_complete: null, source_only: null, persisted: null,
    adapter_version: "judicial-preservation-20261026", finished_at: "2025-02-03T12:01:00.050Z" };
  for (const started_at of [scoped.started_at, "2025-02-03T12:00:00.001Z"]) {
    const db = fixture([wrapper, { ...scoped, started_at }], ordinaryEnrollment).db;
    assert.deepEqual((await recipientCoverage(db, "owner", [member], from, to)).map((r) => r.usable_confirmed_count), [1, 0, 0, 0]);
  }
  for (const change of [{ persisted: false }, { trace_id: "different" }, { trace_id: null }, { queried: true },
    { error_code: "PENDING" }, { commit_uncertain: true }, { persistence_uncertain: true }, { complete: false },
    { observed: "2025-02-03T11:00:01Z" }, { started_at: "2025-02-03T11:59:59.998Z" },
    { finished_at: "2025-02-03T12:01:00.101Z" }, { adapter_version: "other" }, { function_name: "other" }]) {
    const db = fixture([scoped, { ...wrapper, ...change }], ordinaryEnrollment).db;
    assert.equal((await recipientCoverage(db, "owner", [member], from, to))[0].usable_confirmed_count, 0, JSON.stringify(change));
  }
  const alone = await recipientCoverage(fixture([wrapper], ordinaryEnrollment).db, "owner", [member], from, to);
  assert.equal(alone[0].usable_confirmed_count, 0);
});

Deno.test("later or simultaneous errors, unknowns and stale replays cannot hide behind an earlier empty receipt", async () => {
  for (const change of [{ status: "error" }, { error_code: "PROCESO_PRIVADO" }, { persisted: null }, { observed: null },
    { observed: "2025-02-03T10:59:00Z" }, { status: "partial", finished_at: cpnu.finished_at }]) {
    const later = { ...cpnu, finished_at: "2025-02-03T12:01:01Z", ...change };
    const db = fixture([later, cpnu, pp], ordinaryEnrollment).db;
    const rows = await recipientCoverage(db, "owner", [ordinary], from, to);
    assert.deepEqual(rows.map((r) => r.usable_confirmed_count), [0, 1], JSON.stringify(change));
    assert.equal(digestCoverageIncomplete(rows), true);
  }
  const later = { ...cpnu, finished_at: "2025-02-03T12:01:01Z" };
  const db = fixture([later, { ...cpnu, status: "error" }, pp], ordinaryEnrollment).db;
  assert.equal(digestCoverageIncomplete(await recipientCoverage(db, "owner", [ordinary], from, to)), false);
});

Deno.test("no credit for aggregate, wrong owner/channel, stale, late, partial or uncertain receipts", async () => {
  for (const change of [
    { providers: ["cpnu", "samai"] }, { work_item_id: "another" }, { organization_id: "other" }, { source_only: "cpnu" },
    { operation: "publicaciones" }, { status: "deduplicated" }, { complete: false }, { persisted: "true" },
    { persistence_uncertain: true }, { commit_uncertain: true }, { persisted: false }, { error_code: "PENDING" },
    { observed: null }, { observed: "2025-02-02T12:59:59Z" }, { observed: "2025-02-03T12:02:00Z" },
    { observed: "2025-02-03T04:59:59Z" }, { observed: "2025-02-30T12:00:00Z" },
    { created_at: "2025-02-03T13:01:00Z" }, { finished_at: "2025-02-03T13:01:00Z" },
  ]) {
    const rows = await recipientCoverage(fixture([{ ...act, ...change }, state]).db, "owner",
      [{ ...member, workflow_type: "CPACA" }], from, to);
    assert.deepEqual(rows.map((r) => r.usable_confirmed_count), [0, 1], JSON.stringify(change));
    assert.equal(digestCoverageIncomplete(rows), true);
  }
});

Deno.test("PP requires the full daily plan and CPNU privacy restrictions stay in the denominator", async () => {
  for (const change of [{ plan_complete: false }, { plan_complete: "true" }, { plan_complete: null }, { plan_day: "2025-02-02" }]) {
    const db = fixture([{ ...pp, ...change }, { ...cpnu, error_code: "PROCESO_PRIVADO" }], ordinaryEnrollment).db;
    const rows = await recipientCoverage(db, "owner", [ordinary], from, to);
    assert.deepEqual(rows.map((r) => [r.expected_count, r.usable_confirmed_count]), [[1, 0], [1, 0]]);
    assert.equal(rows[0].restricted_count, 1);
    assert.equal(digestCoverageIncomplete(rows), true);
  }
});

Deno.test("SAMAI Estados requires the same Bogotá day and at most twenty hours", async () => {
  const cpaca = { ...member, workflow_type: "CPACA" };
  const stale = { ...state, observed: "2025-02-03T04:59:59Z" };
  const rows = await recipientCoverage(fixture([stale]).db, "owner", [cpaca], from, to);
  assert.equal(rows[1].usable_confirmed_count, 0);
  const old = { ...state, observed: "2025-02-03T05:00:00Z" };
  const late = await recipientCoverage(fixture([old]).db, "owner", [cpaca], "2025-02-03T03:00:00Z", "2025-02-04T03:00:00Z");
  assert.equal(late[1].usable_confirmed_count, 0);
});

Deno.test("missing enrollment remains required, disabled is disclosed, truncated receipts fail closed", async () => {
  const cpaca = { ...member, workflow_type: "CPACA" };
  const disabled = [{ ...enrollment[1], enabled: false }];
  const rows = await recipientCoverage(fixture([act, state], disabled).db, "owner", [cpaca], from, to);
  assert.equal(rows[0].expected_count, 1);
  assert.equal(rows[0].enrollment_missing_count, 1);
  assert.equal(rows[0].usable_confirmed_count, 0);
  assert.equal(rows[1].expected_count, 0);
  assert.equal(rows[1].disabled_enrollment_count, 1);
  assert.equal(digestCoverageIncomplete(rows), true);
  const failed = await recipientCoverage(fixture([act, state], enrollment, true).db, "owner", [cpaca], from, to);
  assert.ok(failed.every((r) => r.check_failed));
  assert.equal(digestCoverageIncomplete(failed), true);
});

Deno.test("an unavailable RPC and never-delivered history block only their own sources and matters", async () => {
  const db = fixture([cpnu, pp], ordinaryEnrollment).db;
  const persistence = [{ source: "cpnu", work_item_id: "two", gap_class: "NEVER_ANSWERED", last_day: "2025-02-03", last_outcome: "EMPTY" }];
  const valid = await recipientCoverage(db, "owner", [ordinary], from, to, { persistence });
  assert.equal(digestCoverageIncomplete(valid), false);
  const rows = await recipientCoverage(db, "owner", [ordinary], from, to,
    { failedSources: new Set(["publicaciones"]), persistence: [{ ...persistence[0], work_item_id: "one" }] });
  assert.equal(rows[0].success_empty_count, 0);
  assert.equal(rows[1].check_failed, true);
  assert.equal(digestCoverageIncomplete(rows), true);
});

Deno.test("invalid cohort data cannot yield a clean result, no other recipient is queried", async () => {
  const { db, calls } = fixture([]);
  assert.deepEqual(await recipientCoverage(db, "other", [member], from, to), []);
  assert.equal(digestCoverageIncomplete(await recipientCoverage(db, "owner", [member, member], from, to)), true);
  assert.equal(digestCoverageIncomplete(await recipientCoverage(db, "owner", [{ ...member, scraping_enabled: null }], from, to)), true);
  assert.equal(calls.length, 0);
});

import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildDailySourceManifest, ensureDailySourceManifest, manifestHash } from "./dailySourceManifest.ts";
import { buildVigilanceCertification, recordVigilanceCertification, type CertificationSnapshot } from "./vigilanceCertification.ts";
import { selectEligibleWorkItems } from "./sync-eligibility.ts";

const org = "00000000-0000-4000-8000-000000000001";
const first = "00000000-0000-4000-8000-000000000011";
const second = "00000000-0000-4000-8000-000000000012";
const third = "00000000-0000-4000-8000-000000000013";
const identity = { organization_id: org, run_date: "2026-01-07", chain_id: "synthetic-chain",
  run_cutoff_time: "2026-01-07T13:00:00Z" };
const items = [
  { id: first, radicado: "0".repeat(23), workflow_type: "CGP" },
  { id: second, radicado: "1".repeat(23), workflow_type: "TUTELA" },
  { id: third, radicado: "2".repeat(23), workflow_type: "CPACA" },
];
const enrollments = [
  { work_item_id: first, provider_key: "cpnu", enabled: true },
  { work_item_id: second, provider_key: "cpnu", enabled: true },
  { work_item_id: second, provider_key: "samai", enabled: true },
  { work_item_id: third, provider_key: "samai", enabled: false },
];

Deno.test("manifest preserves tutela union, explicit exclusions and JSONB-independent hash", async () => {
  const manifest = await buildDailySourceManifest(identity, items, enrollments);
  assertEquals(manifest.entries.length, 4);
  assertEquals(manifest.entries.filter((entry) => entry.circuit === "tutelas").length, 2);
  assertEquals(manifest.entries.find((entry) => entry.work_item_id === third)?.reason, "ENROLLMENT_DISABLED");
  assertEquals(manifest.entries.find((entry) => entry.work_item_id === third)?.required, false);
  assertEquals(manifest, await buildDailySourceManifest(identity, [...items].reverse(), [...enrollments].reverse()));
  const reordered = JSON.parse(JSON.stringify(manifest));
  const { sha256, ...content } = reordered;
  assertEquals(sha256, await manifestHash(content));
  const missing = await buildDailySourceManifest(identity, [items[0]], []);
  assertEquals(missing.entries[0].required, true);
  assertEquals(missing.entries[0].reason, "ENROLLMENT_MISSING");
  await assertRejects(() => buildDailySourceManifest(identity, [items[0], items[0]], enrollments), Error, "MEMBER_INVALID");
});

Deno.test("continuation never invents a historical manifest or reads enrollments", async () => {
  let reads = 0;
  const db = { from(table: string) {
    assertEquals(table, "auto_sync_daily_ledger"); reads++;
    const query: any = { select: () => query, eq: () => query,
      limit: () => Promise.resolve({ data: [{ metadata: {} }], error: null }) };
    return query;
  } };
  const result = await ensureDailySourceManifest(db, { ...identity, ledger_id: first,
    run_id: "synthetic-run", is_continuation: true }, items);
  assertEquals(result, null); assertEquals(reads, 1);
});

Deno.test("two initial dispatchers freeze one manifest; replay cannot replace its membership", async () => {
  let metadata: Record<string, unknown> = { original_progress: true };
  let writes = 0;
  const db = { from(table: string) {
    assertEquals(["auto_sync_daily_ledger", "work_item_provider_enrollment"].includes(table), true);
    let update: any;
    const query: any = { select: () => query, eq: () => query, in: () => query, is: () => query,
      update: (value: any) => { update = value; return query; },
      single: () => Promise.resolve({ data: { metadata: structuredClone(metadata) }, error: null }),
      then: (resolve: (value: unknown) => unknown) => {
        if (table === "work_item_provider_enrollment") return resolve({ data: enrollments, error: null });
        if (metadata.source_manifest) return resolve({ data: [], error: null });
        metadata = update.metadata; writes++;
        return resolve({ data: [{ metadata: structuredClone(metadata) }], error: null });
      } };
    return query;
  } };
  const request = { ...identity, ledger_id: first, run_id: "synthetic-run", is_continuation: false };
  const [left, right] = await Promise.all([ensureDailySourceManifest(db, request, items), ensureDailySourceManifest(db, request, items)]);
  assertEquals(left, right); assertEquals(writes, 1); assertEquals(metadata.original_progress, true);
  assertEquals(await ensureDailySourceManifest(db, request, [items[0]]), left);
  assertEquals(writes, 1);
});

function snapshot(): CertificationSnapshot {
  return { version: 1, organization_id: org, as_of: "2026-01-08T18:00:00Z", today: "2026-01-08",
    ledgers: [], attempts: [], timelines: [], states: [] };
}
function sourceReceipt(id: string, provider: string, extra = {}) {
  return { work_item_id: id, provider, providers: [provider], operation: "acts", status: "success", error_code: null,
    source_complete: true, persistencia_completa: true,
    source_observed_at: "2026-01-07T13:10:00Z", finished_at: "2026-01-07T13:15:00Z", ...extra };
}

Deno.test("seven closed days keep missing manifests null and do not double count tutela", async () => {
  const input = snapshot();
  input.ledgers.push({ run_date: identity.run_date, manifest: await buildDailySourceManifest(identity, items, enrollments) });
  input.attempts.push({ run_date: identity.run_date, work_item_id: second, source: "tutelas", attempts: 1, status: "SUCCESS" });
  input.timelines.push(sourceReceipt(first, "cpnu"), sourceReceipt(second, "cpnu"),
    sourceReceipt(second, "cpnu+samai", { providers: ["cpnu", "samai"] }));
  const report = await buildVigilanceCertification(input);
  assertEquals(report.rows.length, 35);
  const cpnu = report.rows.find((row) => row.run_date === identity.run_date && row.circuit === "cpnu")!;
  assertEquals([cpnu.denominator, cpnu.complete, cpnu.percent], [1, 1, 100]);
  const tutela = report.rows.find((row) => row.run_date === identity.run_date && row.circuit === "tutelas")!;
  assertEquals([tutela.denominator, tutela.source_pairs, tutela.complete, tutela.complete_pairs], [1, 2, 0, 1]);
  assertEquals(report.rows[0].denominator, null);
  assertEquals(report.circuits.every((circuit) => !circuit.comparable_seven_days), true);
  input.timelines.push(sourceReceipt(second, "samai"));
  assertEquals((await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "tutelas")?.complete, 1);
});

Deno.test("old observation, partial source and duplicate or changed manifests cannot certify", async () => {
  for (const extra of [{ source_complete: false }, { source_observed_at: "2026-01-06T13:10:00Z" },
    { source_observed_at: "2026-02-31T13:10:00Z" }, { error_code: "SOURCE_PARTIAL" }]) {
    const input = snapshot();
    input.ledgers.push({ run_date: identity.run_date, manifest: await buildDailySourceManifest(identity, [items[0]], enrollments) });
    input.timelines.push(sourceReceipt(first, "cpnu", extra));
    assertEquals((await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "cpnu")?.complete, 0);
  }
  const input = snapshot();
  const manifest = await buildDailySourceManifest(identity, items, enrollments);
  manifest.entries[0].radicado = "9".repeat(23);
  input.ledgers.push({ run_date: identity.run_date, manifest });
  assertEquals((await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "cpnu")?.manifest_issue, "ACTS_SOURCE_MANIFEST_INVALID");
});

Deno.test("recent PP window without daily plan and 20-hour SAMAI fixation cannot certify", async () => {
  const input = snapshot();
  const result = { ok: true, work_item_id: first, provider_used: "publicaciones", source_complete: true,
    persistencia_completa: true,
    source_observed_at: "2026-01-07T13:00:00Z", attributed: true, errors: [],
    daily_plan_complete: false, native_daily_plan_complete: false };
  input.states.push({ run_date: identity.run_date, channel: "publicaciones", selected_count: 1,
    global_snapshot_count: 1, unresolved_organization_count: 0,
    items: [{ work_item_id: first, status: "SUCCESS", error_code: null, attempts: 1, finished_at: "2026-01-07T14:00:00Z", result }] });
  const row = (await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "publicaciones")!;
  assertEquals([row.denominator, row.complete], [1, 0]);
  result.daily_plan_complete = true; result.native_daily_plan_complete = true;
  assertEquals((await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "publicaciones")?.complete, 1);
  result.persistencia_completa = false;
  assertEquals((await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "publicaciones")?.complete, 0);
  result.persistencia_completa = true;
  input.states[0].items[0].finished_at = "2026-01-08T14:00:00Z";
  const late = (await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "publicaciones")!;
  assertEquals([late.source_complete_pairs, late.persistence_complete_pairs, late.late_ingestion_pairs, late.complete], [1, 1, 1, 0]);
  input.states[0].items[0].finished_at = "2026-01-07T14:00:00Z";
  input.states[0].selected_count = 2;
  assertEquals((await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "publicaciones")?.denominator, null);
  input.states[0].channel = "samai_estados";
  input.states[0].selected_count = 1;
  result.provider_used = "samai_estados";
  result.source_observed_at = "2026-01-07T05:01:00Z";
  input.states[0].items[0].finished_at = "2026-01-08T02:02:00Z";
  assertEquals((await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "samai_estados")?.complete, 0);
});

Deno.test("existing digest receipt makes no provider calls and fails closed on connection or persistence error", async () => {
  let writes = 0;
  const db = { rpc(name: string) { assertEquals(name, "vigilance_certification_snapshot_20261128"); return Promise.resolve({ data: snapshot(), error: null }); },
    from(table: string) { assertEquals(table, "cron_state"); return { upsert() { writes++; return Promise.resolve({ error: null }); } }; } };
  await recordVigilanceCertification(db, org, false); assertEquals(writes, 0);
  await recordVigilanceCertification(db, org, true); assertEquals(writes, 1);
  await assertRejects(() => recordVigilanceCertification({ rpc: () => ({ error: new Error("connection") }) }, org, true), Error, "SNAPSHOT_UNAVAILABLE");
  await assertRejects(() => recordVigilanceCertification({ ...db, from: () => ({ upsert: () => ({ error: new Error("write") }) }) }, org, true), Error, "PERSIST_FAILED");
});

Deno.test("seven comparable closed days require evidence each day, not rounding or current membership", async () => {
  const input = snapshot();
  for (let day = 1; day <= 7; day++) {
    const date = `2026-01-0${day}`;
    input.ledgers.push({ run_date: date, manifest: await buildDailySourceManifest({ ...identity,
      run_date: date, run_cutoff_time: `${date}T13:00:00Z`, chain_id: `synthetic-${day}` }, [items[0]], enrollments) });
    input.timelines.push(sourceReceipt(first, "cpnu", { source_observed_at: `${date}T13:10:00Z`, finished_at: `${date}T13:15:00Z` }));
  }
  let report = await buildVigilanceCertification(input);
  assertEquals(report.circuits.find((row) => row.circuit === "cpnu"), { circuit: "cpnu",
    comparable_seven_days: true, at_least_99_percent_each_day: true });
  assertEquals(report.independent_origin_reconciliation, false);
  input.timelines.pop();
  report = await buildVigilanceCertification(input);
  assertEquals(report.circuits.find((row) => row.circuit === "cpnu")?.at_least_99_percent_each_day, false);
});

Deno.test("manifest restriction preserves canonical pause and eligibility checks", async () => {
  const candidates = items.map((item, index) => ({ ...item, monitoring_enabled: index !== 1, scraping_enabled: true,
    lifecycle_state: "ACTIVE", stage: null }));
  let membership: string[] = [];
  const db = { from: () => {
    const filters: Array<[string, unknown]> = [];
    let cursor = "", limit = 200;
    const query: any = { select: () => query, is: () => query, or: () => query, not: () => query, lte: () => query,
      order: () => query, eq: (key: string, value: unknown) => { if (key !== "organization_id") filters.push([key, value]); return query; },
      in: (key: string, values: string[]) => { if (key === "id") membership = values; return query; },
      gt: (_key: string, value: string) => { cursor = value; return query; },
      limit: (value: number) => { limit = value; return query; },
      then: (resolve: (value: unknown) => unknown) => resolve({ error: null, data: candidates.filter((candidate) =>
        candidate.id > cursor && membership.includes(candidate.id) && filters.every(([key, value]) => (candidate as any)[key] === value)).slice(0, limit) }) };
    return query;
  } };
  assertEquals((await selectEligibleWorkItems(db, org, { allowedIds: [first, second] })).map((item) => item.id), [first]);
  assertEquals(await selectEligibleWorkItems(db, org, { allowedIds: [] }), []);
});

Deno.test("historical source recovered later preserves source proof without daily ingestion achievement", async () => {
  const input = snapshot();
  input.today = "2026-11-29"; input.as_of = "2026-11-29T18:00:00Z";
  const day = "2026-11-24";
  input.ledgers.push({ run_date: day, manifest: await buildDailySourceManifest({ ...identity,
    run_date: day, run_cutoff_time: `${day}T13:00:00Z` }, [items[0]], enrollments) });
  const sourceObservedAt = `${day}T13:10:00Z`;
  input.timelines.push(sourceReceipt(first, "cpnu", { source_observed_at: sourceObservedAt,
    finished_at: "2026-11-28T13:15:00Z" }));
  const report = await buildVigilanceCertification(input);
  const row = report.rows.find((row) => row.run_date === day && row.circuit === "cpnu")!;
  assertEquals([row.source_complete_pairs, row.persistence_complete_pairs, row.late_ingestion_pairs, row.complete, row.percent], [1, 1, 1, 0, 0]);
  assertEquals(row.causes.LATE_INCORPORATION, 1);
  assertEquals(input.timelines[0].source_observed_at, sourceObservedAt);
  assertEquals(report.rows.find((row) => row.run_date === "2026-11-28" && row.circuit === "cpnu")?.complete, 0);
});

Deno.test("source success without affirmative persistence or with an uncertain commit cannot certify", async () => {
  for (const persistence of [{ persistencia_completa: false }, { persistencia_completa: undefined },
    { persistencia_completa: true, commit_uncertain: true }, { persistencia_completa: true, persistence_uncertain: true },
    { persistencia_completa: true, persistence_summary: { errored: 1 } },
    { persistencia_completa: true, persistence_summary: { unaccounted: null } }]) {
    const input = snapshot();
    input.ledgers.push({ run_date: identity.run_date, manifest: await buildDailySourceManifest(identity, [items[0]], enrollments) });
    input.timelines.push(sourceReceipt(first, "cpnu", persistence));
    const row = (await buildVigilanceCertification(input)).rows.find((row) => row.run_date === identity.run_date && row.circuit === "cpnu")!;
    assertEquals([row.source_complete_pairs, row.persistence_complete_pairs, row.complete], [1, 0, 0]);
    assertEquals(row.causes.PERSISTENCE_NOT_CERTIFIED, 1);
  }
});

import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { bindDailySourceManifestIdentity, buildDailySourceManifest, ensureDailySourceManifest } from "./dailySourceManifest.ts";

const org = "00000000-0000-4000-8000-000000000001";
const ledgerId = "00000000-0000-4000-8000-000000000002";
const original = { organization_id: org, run_date: "2026-01-07", chain_id: "original-chain",
  run_cutoff_time: "2026-01-07T12:00:12.476Z" };
const request = { ...original, ledger_id: ledgerId, run_id: "new-execution-lease",
  chain_id: "new-request-chain", run_cutoff_time: "2026-01-07T15:20:00Z" };
const provenance = { trigger_source: "CRON", manual_initiator_user_id: null };
const items = [{ id: "00000000-0000-4000-8000-000000000011", radicado: "0".repeat(23), workflow_type: "CGP" }];
const enrollments = [{ work_item_id: items[0].id, provider_key: "cpnu", enabled: true }];

async function fixture(frozen = true) {
  const manifest = await buildDailySourceManifest(original, items, enrollments);
  let row: any = { id: ledgerId, organization_id: org, run_date: original.run_date,
    run_id: request.run_id, chain_id: frozen ? original.chain_id : null,
    run_cutoff_time: frozen ? "2026-01-07T12:00:12.476+00:00" : null,
    is_continuation: false, metadata: { original_progress: true,
      ...(frozen ? { source_manifest: manifest } : {}) } };
  const stats = { updateAttempts: 0, writes: 0, enrollmentReads: 0 };
  let writeError: Error | null = null;
  let beforeUpdate: (() => void) | null = null;
  const db = { from(table: string) {
    assertEquals(["auto_sync_daily_ledger", "work_item_provider_enrollment"].includes(table), true);
    const equals = new Map<string, unknown>();
    let nullManifest = false;
    let update: any;
    const read = () => !row || [...equals].some(([key, value]) => row[key] !== value) ? null : structuredClone(row);
    const execute = () => {
      if (table === "work_item_provider_enrollment") {
        stats.enrollmentReads++;
        return { data: structuredClone(enrollments), error: null };
      }
      if (update === undefined) return { data: read() ? [read()] : [], error: null };
      stats.updateAttempts++;
      if (beforeUpdate) { const callback = beforeUpdate; beforeUpdate = null; callback(); }
      if (writeError) return { data: null, error: writeError };
      if (!read() || (nullManifest && row.metadata.source_manifest)) return { data: [], error: null };
      const next = { ...row, ...update };
      // Model the existing SQL guard: changing the ledger's chain does not
      // re-key its frozen manifest. PostgREST resolves an error, not a throw.
      const m = next.metadata.source_manifest;
      if (row.metadata.source_manifest && JSON.stringify(row.metadata.source_manifest) !== JSON.stringify(m)) {
        return { data: null, error: { code: "P0001", message: "DAILY_SOURCE_MANIFEST_IMMUTABLE" } };
      }
      if (m && (m.chain_id !== next.chain_id || m.organization_id !== next.organization_id
        || m.run_date !== next.run_date || next.is_continuation)) {
        return { data: null, error: { code: "P0001", message: "DAILY_SOURCE_MANIFEST_INVALID" } };
      }
      row = structuredClone(next); stats.writes++;
      return { data: [structuredClone(row)], error: null };
    };
    const query: any = { select: () => query,
      eq: (key: string, value: unknown) => { equals.set(key, value); return query; },
      in: () => query,
      is: (key: string, value: unknown) => { assertEquals([key, value], ["metadata->source_manifest", null]); nullManifest = true; return query; },
      update: (value: unknown) => { update = value; return query; },
      single: () => Promise.resolve({ data: read(), error: null }),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(execute()).then(resolve) };
    return query;
  } };
  return { db, manifest, stats, get row() { return row; }, set row(value: any) { row = value; },
    failWrites(error: Error) { writeError = error; },
    freezeBeforeUpdate() { beforeUpdate = () => { row.chain_id = original.chain_id;
      row.run_cutoff_time = original.run_cutoff_time; row.metadata.source_manifest = structuredClone(manifest); }; } };
}

Deno.test("reproduction: ignored chain-update error makes a reacquired frozen ledger fail validation", async () => {
  const f = await fixture();
  const result = await f.db.from("auto_sync_daily_ledger").update({
    chain_id: request.chain_id, run_cutoff_time: request.run_cutoff_time,
  }).eq("id", ledgerId);
  assertEquals(result.error, { code: "P0001", message: "DAILY_SOURCE_MANIFEST_INVALID" });
  await assertRejects(() => ensureDailySourceManifest(f.db, { ...request, is_continuation: false }, items),
    Error, "DAILY_SOURCE_MANIFEST_INVALID");
  assertEquals(f.stats.writes, 0);
});

Deno.test("reacquisition reuses the frozen chain, cutoff and membership despite a new execution lease", async () => {
  const f = await fixture();
  const before = JSON.stringify(f.row.metadata);
  const bound = await bindDailySourceManifestIdentity(f.db, request, provenance);
  assertEquals(bound, { ...request, chain_id: original.chain_id, run_cutoff_time: original.run_cutoff_time });
  const moreItems = [...items, { ...items[0], id: "00000000-0000-4000-8000-000000000012" }];
  const result = await ensureDailySourceManifest(f.db, { ...bound, is_continuation: false }, moreItems);
  assertEquals(result, f.manifest);
  assertEquals(JSON.stringify(f.row.metadata), before);
  assertEquals(f.stats, { updateAttempts: 0, writes: 0, enrollmentReads: 0 });
  assertEquals(f.row.run_id, request.run_id);
});

Deno.test("an initial claim binds its identity before freezing and preserves unrelated metadata", async () => {
  const f = await fixture(false);
  const bound = await bindDailySourceManifestIdentity(f.db, request, provenance);
  assertEquals(bound, request);
  const result = await ensureDailySourceManifest(f.db, { ...bound, is_continuation: false }, items);
  assertEquals(result?.chain_id, request.chain_id);
  assertEquals(result?.run_cutoff_time, request.run_cutoff_time);
  assertEquals(f.row.metadata.original_progress, true);
  assertEquals(f.stats, { updateAttempts: 2, writes: 2, enrollmentReads: 1 });
});

Deno.test("a resolved identity-write error is propagated before any enrollment read or dispatch", async () => {
  const f = await fixture(false);
  const failure = Object.assign(new Error("synthetic SQL timeout"), { code: "57014" });
  f.failWrites(failure);
  const caught = await assertRejects(() => bindDailySourceManifestIdentity(f.db, request, provenance), Error, failure.message);
  assertEquals(caught, failure);
  assertEquals(f.stats, { updateAttempts: 1, writes: 0, enrollmentReads: 0 });
});

Deno.test("a concurrent freeze wins without changing its hash or cutoff", async () => {
  const f = await fixture(false);
  f.freezeBeforeUpdate();
  const bound = await bindDailySourceManifestIdentity(f.db, request, provenance);
  assertEquals(bound.chain_id, original.chain_id);
  assertEquals(bound.run_cutoff_time, original.run_cutoff_time);
  assertEquals(f.row.metadata.source_manifest, f.manifest);
  assertEquals(f.stats, { updateAttempts: 1, writes: 0, enrollmentReads: 0 });
});

Deno.test("a lost execution lease cannot bind or dispatch the ledger", async () => {
  const f = await fixture();
  f.row.run_id = "replacement-execution-lease";
  await assertRejects(() => bindDailySourceManifestIdentity(f.db, request, provenance), Error, "DAILY_SOURCE_LEDGER_CLAIM_LOST");
  assertEquals(f.stats, { updateAttempts: 0, writes: 0, enrollmentReads: 0 });
});

Deno.test("corrupt or foreign frozen evidence is rejected without overwriting it", async () => {
  for (const mutate of [
    (row: any) => { row.metadata.source_manifest.entries[0].radicado = "9".repeat(23); },
    (row: any) => { row.organization_id = "00000000-0000-4000-8000-000000000099"; },
    (row: any) => { row.run_cutoff_time = "2026-01-07T13:00:00Z"; },
    (row: any) => { row.chain_id = "different-ledger-chain"; },
    (row: any) => { row.is_continuation = true; },
  ]) {
    const f = await fixture(); mutate(f.row);
    const before = JSON.stringify(f.row);
    await assertRejects(() => bindDailySourceManifestIdentity(f.db, request, provenance), Error, "DAILY_SOURCE_");
    assertEquals(JSON.stringify(f.row), before);
    assertEquals(f.stats, { updateAttempts: 0, writes: 0, enrollmentReads: 0 });
  }
});

import { deltaGate,deltaStatus } from "./deltaGate.ts";
import { readDelta } from "./deltaClient.ts";

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw Error(JSON.stringify({ actual, expected }));
  }
}

const w = { id: "matter", organization_id: "org", radicado: "05001000000020260000000" };
const source = "samai";
const day = "2026-12-11";
const observed = "2026-12-12T03:20:00.000Z"; // Still December 11 in Bogotá.
const revision = "9007199254740993";
const proof = { observed, complete: true, run: "2431" };
const page = { ok: true, radicado: w.radicado, source, after: revision, head: revision, next: revision,
  changes: [], proof };
const latest = { id: "latest", updated_at: "2026-12-01T14:01:08.103+00:00" };
const receipt = { radicado: w.radicado, organization_id: w.organization_id, source,
  revision, verified: true, signature: "79/latest/" + Date.parse(latest.updated_at) };
const fallback = "https://andromeda-read-api-11974381924.us-central1.run.app";

function fixture(
  prior: object | null = receipt,
  result: object = { data: [latest], count: 79, error: null },
) {
  const calls: unknown[][] = [];
  const chain = {
    from(...args: unknown[]) { calls.push(["from", ...args]);return this; },
    eq(...args: unknown[]) { calls.push(["eq", ...args]);return this; },
    order(...args: unknown[]) { calls.push(["order", ...args]);return this; },
    select(...args: unknown[]) { calls.push(["select", ...args]);return this; },
    maybeSingle() { calls.push(["maybeSingle"]);return { data: prior && { value: prior }, error: null }; },
    limit(n: number) { calls.push(["limit", n]);return result; },
  };
  return { db: chain, calls };
}

Deno.test("the gate reuses only unchanged, verified, current evidence", async (t) => {
  const savedFetch = globalThis.fetch, savedGet = Deno.env.get, savedTime = Date.now;
  const reqs: Request[] = [];
  let body: unknown = page, apiKey: string | undefined = "test-only", base: string | undefined;
  try {
    Date.now = () => Date.parse("2026-12-12T04:00:00Z");
    Deno.env.get = (key: string) => key === "ANDROMEDA_API_KEY" ? apiKey :
      key === "ANDROMEDA_BASE_URL" ? base : undefined;
    globalThis.fetch = (input, init) => {
      reqs.push(new Request(input, init));
      return Promise.resolve(Response.json(body));
    };
    await t.step("only one count, one latest identity and one metadata request", async () => {
      const { db, calls } = fixture();
      equal(await deltaGate(db, w, source, day), { observed, revision, run: proof.run });
      equal(reqs.length, 1);
      equal(reqs[0].url, fallback + "/v1/cambios/" + w.radicado + "?source=samai&after=" + revision + "&limit=30");
      equal(reqs[0].headers.get("X-API-Key"), "test-only");
      equal(calls, [
        ["from", "cron_state"], ["select", "value"], ["eq", "key", "delta_verified_v1:matter:samai"],
        ["maybeSingle"], ["from", "work_item_acts"], ["select", "id,updated_at", { count: "exact" }],
        ["eq", "work_item_id", w.id], ["eq", "organization_id", w.organization_id], ["eq", "source", source],
        ["eq", "is_archived", false], ["order", "updated_at", { ascending: false }],
        ["order", "id", { ascending: false }], ["limit", 1],
      ]);
    });
    await t.step("CPNU can carry a null run and zero acknowledged revision", async () => {
      base = "https://local.unit.invalid";
      body = { ...page, source: "cpnu", after: "0", head: "0", next: "0", proof: { ...proof, run: null } };
      const { db } = fixture({ ...receipt, source: "cpnu", revision: "0" });
      equal(await deltaGate(db, w, "cpnu", day), { observed, revision: "0", run: null });
      equal(reqs.at(-1)?.url, base + "/v1/cambios/" + w.radicado + "?source=cpnu&after=0&limit=30");
      body = page;
    });
    await t.step("only an audited empty CPNU case with a fresh complete read is unchanged", async () => {
      const cp = { ...receipt, source: "cpnu", revision: "0", signature: "0/cpnu/empty",
        verified_baseline: { reason: "CPNU_FOUND_EMPTY", observed, n: 0 } };
      const empty = { count: 0, data: [], error: null };
      const proof0 = { ...proof, run: null };
      const p = { ...page, source: "cpnu", after: "0", head: "0", next: "0", proof: proof0 };
      body = p;
      equal(await deltaGate(fixture(cp, empty).db, w, "cpnu", day), { observed, revision: "0", run: null });
      for (const patch of [{ verified: false }, { verified_baseline: {} }, { revision: "1" }])
        equal(await deltaGate(fixture({ ...cp, ...patch }, empty).db, w, "cpnu", day), null);
      for (const patch of [{ count: null }, { error: {} }, { count: 1, data: [latest] }])
        equal(await deltaGate(fixture(cp, { ...empty, ...patch }).db, w, "cpnu", day), null);
      for (const patch of [{ complete: false }, { observed: "2026-12-12T03:19:59.000Z" }, {observed: null}]) {
        body = { ...p, proof: { ...proof0, ...patch } };
        equal(await deltaGate(fixture(cp, empty).db, w, "cpnu", day), null);
      }
      body = { ...p, head:"1", next:"1", changes:[{revision:"1",op:"UPSERT",entity:"cpnu_snapshots",ref:"1/7"}] };
      equal(await deltaGate(fixture(cp,empty).db, w, "cpnu", day), null);
      equal((await deltaStatus(fixture(cp, empty).db,w,"cpnu",day,"probe"))?.page.changes.length,1);
      body = page;
    });
    await t.step("no request for first visit, mismatched context or unverified receipt", async () => {
      const count = reqs.length;
      for (const prior of [null, ...[{ verified: false }, { verified: "true" }, { revision: "01" },
        { revision: 1 }, { signature: "" }, { radicado: "0".repeat(23) }, { source: "cpnu" },
        { organization_id: "other" }].map((fields) => ({ ...receipt, ...fields }))]) {
        equal(await deltaGate(fixture(prior).db, w, source, day), null);
      }
      equal(await deltaGate(fixture().db, w, source, "2026-12-12"), null);
      equal(await deltaGate(fixture().db, w, "publicaciones", day), null);
      apiKey = undefined;
      equal(await deltaGate(fixture().db, w, source, day), null);
      apiKey = "test-only";
      equal(reqs.length, count);
    });
    await t.step("unresolved history reads only the change feed and cannot certify absence", async () => {
      const prior={...receipt,verified:false,mode:"pending_history",signature:"pending"};
      const {db,calls}=fixture(prior);
      body={...page,records:[]};
      const d=await deltaStatus(db,w,source,day,true);
      equal([d?.pending,d?.page.changes.length],[true,0]);
      equal(calls.some(row=>row.includes("work_item_acts")),false);
      equal(await deltaGate(db,w,source,day),null);
      body=page;
    });
    await t.step("strict proof contract and complete observation in the Bogotá day", async () => {
      for (const invalid of [null, {}, { ...proof, complete: 1 }, { ...proof, run: 1 },
        { ...proof, observed: "2026-12-11" }, { ...proof, observed: "2026-02-30T02:00:00Z" }]) {
        body = { ...page, proof: invalid };
        const error = await readDelta(fallback, "test", w.radicado, source, revision)
          .then(() => "", (e) => e.message);
        equal(error, "DELTA_INVALID_PROOF");
        equal(await deltaGate(fixture().db, w, source, day), null);
      }
      for (const p of [undefined, { ...proof, complete: false }, { ...proof, observed: null },
        { ...proof, observed: "2026-12-11T04:59:59Z" }, { ...proof, observed: "2026-12-12T04:00:01Z" }]) {
        body = { ...page, proof: p };
        equal(await deltaGate(fixture().db, w, source, day), null);
      }
      body = page;
    });
    await t.step("reject edits, changed count, empty or failed application read", async () => {
      for (const result of [{ count: 0 }, { count: null }, { count: 78 }, { data: [] }, { error: {} },
        { data: [{ ...latest, id: "other" }] }, { data: [{ ...latest, updated_at: observed }] }]) {
        const { db } = fixture(receipt, { count: 79, data: [latest], error: null, ...result });
        equal(await deltaGate(db, w, source, day), null);
      }
      equal(await deltaGate({}, w, source, day), null);
    });
    await t.step("changes, gaps, deletions and interrupted reads all retain ordinary processing", async () => {
      const next = String(BigInt(revision) + 1n);
      for (const op of ["UPSERT", "GAP", "DEL"]) {
        body = { ...page, next, head: next, changes: [{ op, ref: "104", entity: "samai_actuaciones", revision: next }] };
        equal(await deltaGate(fixture().db, w, source, day), null);
      }
      body = { ...page, next, head: next };
      equal(await deltaGate(fixture().db, w, source, day), null);
      globalThis.fetch = () => Promise.reject(new Error("offline"));
      equal(await deltaGate(fixture().db, w, source, day), null);
    });
  } finally {
    globalThis.fetch = savedFetch;
    Deno.env.get = savedGet;
    Date.now = savedTime;
  }
});

import { strict as assert } from "node:assert";
import { monitorDelta } from "./ppDeltaDelivery.ts";

const day = "2026-01-12", work = {
  id: "work",
  radicado: "1".repeat(23),
  organization_id: "org",
};
type Channel = "publicaciones" | "samai_estados";
function fixture(source: Channel) {
  const scopeKey = "delta_scope_v1:work:" + source;
  const cursorKey = "pp_delta_v1:work";
  const state = new Map<string, any>();
  const headers: string[] = [];
  const flags = { local: false, fail: false, conflict: false, reads: 0, complete: false, changes: false, cause: "DESPACHO_NO_RESUELTO" };
  const cursor = {
    work_item_id: work.id, organization_id: work.organization_id, source: "publicaciones",
    radicado: work.radicado, source_radicado: work.radicado, revision: "0",
  };
  state.set(cursorKey, { key: cursorKey, value: cursor });
  const db = {
    from: (table: string) => {
      const filter: Record<string, string> = {};
      let action = "select";
      let arg: any;
      const q: any = {
        eq(k: string, v: string) { filter[k] = v; return q; },
        or(v: string) { headers.push(v); return q; },
        order() { return q; }, select() { return q; },
        insert(v: any) { action = "insert"; arg = v; return q; },
        update(v: any) { action = "update"; arg = v; return q; },
        limit(n: number) {
          assert.equal(table, "work_item_publicaciones");
          assert.equal(filter.work_item_id, work.id);
          assert.equal(filter.organization_id, work.organization_id);
          assert.equal(n, 1);
          if (flags.fail) return { error: { code: "XX000" } };
          return { data: flags.local ? [{ id: "existing" }] : [] };
        },
        maybeSingle() {
          assert.equal(table, "cron_state");
          const key = filter.key ?? arg.key;
          if (action === "insert") {
            if (key === cursorKey) {
              assert.equal(source, "publicaciones");
              assert(!state.has(key));
              assert.deepEqual(arg.value, cursor);
              state.set(key, arg);
              return { data: { key } };
            }
            assert.equal(key, scopeKey);
            if (flags.conflict) {
              state.set(key, { value: { verified: true, revision: "9" } });
              return { error: { code: "23505" } };
            }
            assert(!state.has(key));
            assert.equal(arg.value.verified, false);
            assert.equal(arg.value.revision, "0");
            assert.equal(arg.value.signature, null);
            state.set(key, arg);
          }
          if (action === "update") {
            assert.equal(key, scopeKey);
            assert.equal(state.get(key).updated_at, filter.updated_at);
            assert.equal(filter["value->>revision"], "0");
            assert.equal(filter["value->>verified"], "false");
            state.set(key, { key, ...arg });
          }
          return { data: state.get(key) ?? null };
        },
      };
      return q;
    },
  };
  const fetcher = (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/v1/cambios/" + work.radicado);
    assert.equal(url.searchParams.get("source"), source);
    assert.equal(url.searchParams.get("after"), "0");
    flags.reads++;
    return Promise.resolve(Response.json({
      ok: true, source, radicado: work.radicado,
      changes: flags.changes ? [{revision:"1",entity:"samai_estados_actuaciones",ref:"1",op:"UPSERT"}] : [],
      records: flags.changes ? [{ref:"1"}] : [],
      after: "0", next: flags.changes ? "1" : "0", head: flags.changes ? "1" : "0",
      proof: {
        observed: day + "T13:00:00Z", complete: flags.complete,
        run: "run", recent: flags.complete, inventory_empty: flags.complete,
        cause: flags.complete ? null : flags.cause,
      },
    }));
  };
  const run = async (strict = true) => {
    const prev = globalThis.fetch;
    const get = Deno.env.get;
    globalThis.fetch = fetcher;
    Deno.env.get = (key: string) => key === "ANDROMEDA_API_KEY" ? "test" : undefined;
    try {
      return await monitorDelta(db, work, day, source, strict);
    } finally {
      globalThis.fetch = prev;
      Deno.env.get = get;
    }
  };
  return { headers, state, flags, cursor, scopeKey, run };
}

for (const source of ["publicaciones", "samai_estados"] as const) {
  Deno.test("strict " + source + " first scheduled stored read starts unverified at zero", async () => {
    const f = fixture(source);
    const result = await f.run();
    assert(result);
    assert.equal(result.source_complete, false);
    assert.equal(result.source_query_attempted, false);
    assert.equal(result.code, source === "publicaciones" ? "DESPACHO_NO_RESUELTO" : "SAMAI_INVENTORY_INCOMPLETE");
    const first = f.state.get(f.scopeKey);
    assert.deepEqual(first.value, {
      source, organization_id: work.organization_id, radicado: work.radicado,
      revision: "0", signature: null, verified: false,
    });
    assert.equal(f.headers[0], "source.eq." + source + ",sources.cs.{" + source + "}");
    const retry = await f.run();
    assert.equal(retry?.source_complete, false);
    assert.equal(f.state.get(f.scopeKey), first);
    assert.equal(f.flags.reads, 2);
  });
  Deno.test(source + " missing scope never replaces a malformed or mismatched scope", async () => {
    for (const value of [null, {}, {
      ...work, organization_id: "other", source, verified: true, revision: "1",
    }]) {
      const f = fixture(source);
      f.state.set(f.scopeKey, { value });
      assert.equal(await f.run(), null);
      assert.equal(f.flags.reads, 0);
      assert.equal(f.state.get(f.scopeKey).value, value);
    }
  });
  Deno.test(source + " skip non-strict, ambiguous inventory, lookup errors, and concurrent initialization", async () => {
    const f = fixture(source);
    assert.equal(await f.run(false), null);
    f.flags.local = true;
    assert.equal(await f.run(), null);
    f.flags.local = false;
    f.flags.fail = true;
    await assert.rejects(f.run(), /DELTA_SCOPE_UNAVAILABLE/);
    assert.equal(f.state.has(f.scopeKey), false);
    f.flags.fail = false;
    f.flags.conflict = true;
    await assert.rejects(f.run(), /DELTA_SCOPE_RACE/);
    assert.equal(f.flags.reads, 0);
    assert.equal(f.state.get(f.scopeKey).value.revision, "9");
  });
}
Deno.test("PP cannot seed over a nonzero or foreign delivery cursor", async () => {
  for (const patch of [
    { revision: "1" }, { source: "samai_estados" }, { organization_id: "other" },
    { work_item_id: "other" }, { radicado: "0".repeat(23) }, { source_radicado: "0".repeat(23) },
  ]) {
    const f = fixture("publicaciones");
    Object.assign(f.cursor, patch);
    assert.equal(await f.run(), null);
    assert.equal(f.state.has(f.scopeKey), false);
    assert.equal(f.flags.reads, 0);
  }
});
Deno.test("only the existing independently verified empty PP plan can close the new scope", async () => {
  const f = fixture("publicaciones");
  f.flags.complete = true;
  const v = await f.run();
  assert(v && v.ok && v.source_complete);
  assert.equal(f.state.get(f.scopeKey).value.empty_inventory_proof.observed, day + "T13:00:00Z");
  const other = fixture("samai_estados");
  other.flags.complete = true;
  assert.equal((await other.run())?.source_complete, false);
});

Deno.test("a new PP delivery can start without a cursor without claiming its source complete", async () => {
  const f = fixture("publicaciones");
  f.state.delete("pp_delta_v1:work");
  const v = await f.run();
  assert(v && v.ok === false && v.source_complete === false);
  assert.equal(f.state.get("pp_delta_v1:work").value.revision, "0");
  assert.equal(f.state.get(f.scopeKey).value.verified, false);
});

Deno.test("SAMAI cannot apply changes over an unverified scope, with or without a provider cause", async () => {
  for (const complete of [true, false]) {
    const f = fixture("samai_estados");
    Object.assign(f.flags, { changes:true, complete, cause:"PROVIDENCIAS_PERSISTIDAS_NO_VIGENTES" });
    const r = await f.run();
    assert(r);
    assert.equal(r.code, "DELTA_SAMAI_BASELINE");
    assert("error_code" in r && r.error_code === r.code);
    assert.equal("provider_cause" in r ? r.provider_cause : undefined, complete ? undefined : f.flags.cause);
    assert(!r.source_complete && !r.persistencia_completa && r.inserted_count === 0);
    assert.equal(f.state.get(f.scopeKey).value.revision, "0");
  }
});

Deno.test("only a validated provider code accompanies the retry verdict", async () => {
  for (const cause of ["PROVIDER_UNRESOLVED","unsafe details","A".repeat(91)]) {
    const f = fixture("samai_estados");
    f.flags.cause = cause;
    const r = await f.run();
    assert(r);
    assert.equal(r.code, "SAMAI_INVENTORY_INCOMPLETE");
    assert.equal("provider_cause" in r ? r.provider_cause : undefined, cause==="PROVIDER_UNRESOLVED" ? cause : undefined);
  }
});

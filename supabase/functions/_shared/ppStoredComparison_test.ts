import assert from "node:assert/strict";
import { compareStoredPP } from "./ppStoredComparison.ts";
Deno.test("a mismatched inventory cannot acknowledge or verify another case",async()=>{
 const w={organization_id:"org",id:"test",radicado:"0".repeat(23)};
 const tag=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("v1/"+w.radicado))),n=>n.toString(16).padStart(2,"0")).join("");
 const proof={head:"3",key:"other",states:1,total:1,unique:1,held:0,unknown:0,undated:0,unbound:0,
    ids:tag,roles:tag,versions:tag,dates:tag};
 const env=Deno.env.get,fetch=globalThis.fetch;
 let calls=0;
 const db={rpc:(proc:string,params:any)=>{
   assert.equal(proc,"pp_reconcile_stored_v1");assert.equal(params._item,w.id);assert.equal(params._org,w.organization_id);
   calls++;return {data:{verified:true,current:true,head_matches:true,cursor:"3",result:"EXACT"}}}};
 try{
  Deno.env.get=(k:string)=>k==="ANDROMEDA_API_KEY"?"fake":undefined;
  globalThis.fetch=async(_url,opts)=>{
    assert.deepEqual(JSON.parse(String(opts?.body)),{radicados:[w.radicado]});
    return Response.json({ok:true,format:"pp-inventory-1",data:[proof]})};
  assert.equal(await compareStoredPP(db,w),null);assert.equal(calls,0);
  proof.key=tag;
  assert.equal((await compareStoredPP(db,w))?.result,"EXACT");assert.equal(calls,1);
  proof.head="4";assert.equal(await compareStoredPP(db,w),null);
  await assert.rejects(()=>compareStoredPP({rpc:()=>({error:true})},w),/COMMIT_UNKNOWN/);
 }finally{globalThis.fetch=fetch;Deno.env.get=env}
});

Deno.test("only a matching pending delivery reuses the existing PP inventory comparison", async () => {
  const matter = { organization_id: "org", id: "matter", radicado: "1".repeat(23) };
  const tag = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("v1/" + matter.radicado))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const comparedAt = "2026-12-20T12:30:05.187141+00:00";
  const active = {
    owner_id: "owner", enrollment_id: "enrollment", baseline: "PENDING",
    last_comparison: "DELTA_PENDING", compared_at: comparedAt,
  };
  const snapshot = {
    version: 1, organization_id: matter.organization_id, owner: active.owner_id,
    enrollment: active.enrollment_id, key: tag, cursor: "4", result: "DELTA_PENDING",
    origin: { head: "9", key: tag },
  };
  let scope = { ...active };
  let saved = { ...snapshot };
  let dbError = false;
  let fetches = 0;
  let reconciliations = 0;
  const db = {
    from(table: string) {
      const filters: Record<string, string> = {};
      const query = {
        select() { return query; },
        eq(key: string, value: string) {
          filters[key] = value;
          return query;
        },
        abortSignal(signal: AbortSignal) {
          assert.ok(signal instanceof AbortSignal);
          return query;
        },
        maybeSingle() {
          if (table === "judicial_inventory_v1") {
            assert.deepEqual(filters, {
              organization_id: "org", work_item_id: "matter", source: "publicaciones",
            });
            return { data: scope, error: dbError ? { code: "XX000" } : null };
          }
          assert.equal(table, "cron_state");
          assert.deepEqual(filters, { key: "pp_comparison_v1:matter" });
          return { data: { updated_at: comparedAt, value: saved } };
        },
      };
      return query;
    },
    rpc(name: string) {
      assert.equal(name, "pp_reconcile_stored_v1");
      reconciliations++;
      return { data: { verified: true, current: true, head_matches: true, cursor: "10", result: "EXACT" } };
    },
  };
  const previousFetch = globalThis.fetch;
  const previousEnv = Deno.env.get;
  try {
    Deno.env.get = (key: string) => key === "ANDROMEDA_API_KEY" ? "fixture" : undefined;
    globalThis.fetch = async () => {
      fetches++;
      return Response.json({ ok: true, format: "pp-inventory-1", data: [{
        key: tag, head: "10", states: 1, total: 1, unique: 1, held: 0, unknown: 0, undated: 0, unbound: 0,
        ids: tag, roles: tag, versions: tag, dates: tag,
      }] });
    };
    const blocked = { cursor: "4", head: "9" };
    assert.deepEqual(await compareStoredPP(db, matter, blocked), {
      verified: false, current: false, head_matches: false, cursor: "4", result: "DELTA_PENDING",
    });
    assert.equal(fetches, 0);
    assert.equal(reconciliations, 0);
    for (const gap of [{ ...blocked, head: "10" }, { ...blocked, cursor: "5" }, { cursor: "9", head: "9" }]) {
      assert.equal((await compareStoredPP(db, matter, gap))?.result, "EXACT");
    }
    for (const update of [{ enrollment_id: "reenrolled" }, { compared_at: "2026-12-20T12:30:06+00:00" }, {
      baseline: "VERIFIED",
    }, { last_comparison: "DATE_PENDING" }]) {
      scope = { ...active, ...update };
      assert.equal((await compareStoredPP(db, matter, blocked))?.result, "EXACT");
    }
    scope = { ...active };
    for (const update of [{ organization_id: "foreign" }, { owner: "foreign" }, { key: "wrong" }, {
      origin: { head: "9", key: "wrong" },
    }]) {
      saved = { ...snapshot, ...update };
      assert.equal((await compareStoredPP(db, matter, blocked))?.result, "EXACT");
    }
    saved = { ...snapshot };
    dbError = true;
    assert.equal((await compareStoredPP(db, matter, blocked))?.result, "EXACT");
    assert.equal(reconciliations, 12);
    assert.equal(fetches, 12);
  } finally {
    globalThis.fetch = previousFetch;
    Deno.env.get = previousEnv;
  }
});

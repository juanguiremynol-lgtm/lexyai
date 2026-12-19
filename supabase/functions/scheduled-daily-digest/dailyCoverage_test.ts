import assert from "node:assert/strict";
import { createClient } from "npm:@supabase/supabase-js@2";
import { dailyCoverage, compareReadings } from "./dailyCoverage.ts";
import { actDocumentAvailability } from "./content.ts";
import type { WorkItemInfo } from "./types.ts";
import type { Reading } from "./coverageScope.ts";

const from = "2025-01-22T05:00:00Z", to = "2025-01-22T13:00:00Z";
const end = Date.parse(to), since = "2024-12-01T00:00:00Z";
const item: WorkItemInfo = { id:"example", title:null, radicado:null, authority_name:null, clase_proceso:null,
  owner_id:"member", organization_id:"org", workflow_type:"CPACA", lifecycle_state:"ACTIVE", scraping_enabled:true,
  created_at:since, last_successful_sync_at:null };
const empty = { work_item_id:item.id, source:"samai", label:"Acts", status:"empty", last_attempt_at:to,
  enrollmentAt:since, attempts:1 } as Reading;

// Use the real PostgREST request builder against synthetic, recipient-scoped rows.
function database(opts: { priorError?:boolean; legacyError?:boolean; legacyEmpty?:boolean; delivered?:boolean;
  repeatPage?:boolean; copies?:number; todayError?:boolean } = {}) {
  const calls: URL[] = [];
  const db = createClient("https://example.invalid", "fixture", {
    auth: { persistSession:false, autoRefreshToken:false },
    global: { fetch(input, init) {
      const url = new URL(String(input)), p = url.searchParams;
      if(url.pathname.endsWith("/rpc/digest_day_slice_v1")){
        const args=JSON.parse(String(init?.body));
        calls.push(url);
        if(args._owner!=="member"||args._ids.length!==1||args._ids[0]!=="example")
          url.searchParams.set("out_of_scope","1");
        return fail();
      }
      calls.push(url);
      const ids = p.get("work_item_id")!.slice(4,-1).split(",");
      const day = p.get("started_at")?.slice(4,14);
      const table = url.pathname.split("/").pop();
      function response(rows: unknown[], count = rows.length) {
        return Promise.resolve(new Response(JSON.stringify(rows), { headers:{
          "Content-Range":"*/" + count, "Content-Type":"application/json" } }));
      }
      function fail() {
        return Promise.resolve(new Response(JSON.stringify({message:"timeout", code:"57014"}), {status:400}));
      }
      if (table === "external_sync_runs") {
        if (opts.legacyError) return fail();
        return response(opts.legacyEmpty ? [{ organization_id:"org", work_item_id:item.id,
          provider_attempts:[{provider:"samai_estados", outcome:"RUN_SUCCESS_EMPTY"}] }] : []);
      }
      if (table === "work_item_acts" || table === "work_item_publicaciones") {
        return response(opts.delivered && table === "work_item_publicaciones"
          ? [{ organization_id:"org", work_item_id:item.id, source:"samai_estados" }] : []);
      }
      const channels = ["samai", "samai_estados"];
      if (table === "work_item_provider_enrollment") return response(ids.flatMap((id) =>
        channels.map((provider_key,i) => ({provider_key, work_item_id:id, scope:i ? "PUBS":"ACTS",
          enabled:true, organization_id:"org", updated_at:since}))));
      assert.equal(table,"work_item_sync_timeline");
      if ((day === "2025-01-21" && opts.priorError) || (day === "2025-01-22" && opts.todayError)) return fail();
      const rows = ids.flatMap((id) => channels.flatMap((provider,i) =>
        Array.from({length:opts.copies ?? 1}, (_,j) => ({
          id:[id,i,j].join("-"), work_item_id:id, provider, providers:[provider], operation:i ? "publicaciones":"acts",
          organization_id:"org", started_at:day+"T11:00:00Z", finished_at:day+"T11:01:00Z", created_at:day+"T11:02:00Z",
          observed:day+"T10:00:00Z", status:i ? "empty":"success", persisted:true, complete:true, error_code:null,
          commit_uncertain:false, persistence_uncertain:false,
        }))));
      const offset = opts.repeatPage ? 0 : Number(p.get("offset") ?? 0);
      return response(rows.slice(offset,offset+500),rows.length);
    } },
  });
  return {db,calls};
}

Deno.test("a previous-day timeout does not erase independently verified current SAMAI receipts", async () => {
  const {db,calls} = database({priorError:true});
  const items = [item, ...["PETICION","GOV_PROCEDURE"].map((workflow_type) => ({...item,workflow_type,id:workflow_type})),
    {...item,id:"other",owner_id:"outsider"}, {...item,id:"disabled",scraping_enabled:false},
    {...item,id:"archived",lifecycle_state:"ARCHIVED"}];
  const r = await dailyCoverage(db,"member",items,from,to,new Set(),new Set(),true);
  assert.ok(r.comparisonFailed);
  assert.equal(r.portfolio?.quiet,1);
  assert.deepEqual(r.rows.map((v) => [v.expected_count,v.usable_confirmed_count]), [[1,1],[1,1]]);
  assert.equal(calls.filter((u)=>u.pathname.endsWith("/rpc/digest_day_slice_v1")).length,2);
  assert.ok(calls.every((u)=>u.pathname.includes("/rpc/") ?
    u.pathname.endsWith("/rpc/digest_day_slice_v1") && !u.searchParams.has("out_of_scope") :
    u.searchParams.get("work_item_id")==="in.(example)"));
  assert.equal(r.persistence.length,0);
});

Deno.test("a missing current receipt page cannot be presented as a quiet portfolio", async () => {
  const {db} = database({todayError:true});
  const r = await dailyCoverage(db,"member",[item],from,to,new Set(),new Set(),true);
  assert.equal(r.portfolio,undefined);
  assert.ok(r.rows.every((v) => v.check_failed));
});

Deno.test("historical uncertainty guards only unsubstantiated empty checks without promoting unrelated cases", async () => {
  for (const opts of [{legacyEmpty:true}, {legacyError:true}, {legacyEmpty:true,delivered:true}]) {
    const r = await dailyCoverage(database(opts).db,"member",[item],from,to,new Set(),new Set(),true);
    assert.equal(r.rows[0].usable_confirmed_count,1);
    assert.equal(r.rows[1].usable_confirmed_count,Number(!!opts.delivered));
    assert.equal(r.portfolio?.quiet,Number(!!opts.delivered));
    assert.equal(r.historyFailed,!!opts.legacyError);
  }
});

Deno.test("a capped timeline is paginated exactly once per ID, repeated pages are rejected",async () => {
  const members=Array.from({length:51},(_,i)=>({...item,id:"fake"+i}));
  for (const repeatPage of [false,true]) {
    const {db,calls} = database({copies:6,repeatPage});
    const r=await dailyCoverage(db,"member",members,from,to,new Set(),new Set(["fake1"]),true);
    if (repeatPage) assert.equal(r.portfolio,undefined);
    else {
      assert.equal(r.portfolio?.quiet,50);
      assert.equal(r.portfolio?.completeWithNews,1);
      assert.deepEqual(r.rows.map((v)=>v.usable_confirmed_count),[51,51]);
      assert.equal(calls.filter((u)=>u.searchParams.get("offset")==="500").length,2);
    }
  }
});

Deno.test("only comparable checked days can establish recurring or resolved incidents", () => {
  const items = Array.from({length:5},(_,i)=>({...item,id:String(i)}));
  const readings:Reading[] = items.map((m,i)=>({...empty,work_item_id:m.id,status:i<2?"empty":"incomplete"}));
  const prior:Reading[] = readings.slice(0,4).map((r,i)=>({...r,status:i===0||i===2?"empty":"incomplete"}));
  const report=compareReadings(items,readings,prior,end,new Set(["0","3"]),true);
  assert.deepEqual(report.portfolio,{total:5,complete:2,partial:0,unconfirmed:3,quiet:1,completeWithNews:1,incompleteWithNews:1,feedComplete:true});
  assert.deepEqual(report.persistence.map((r)=>r.status),["RECOVERED_TODAY","JOINED_TODAY","CHRONIC","NO_BASELINE"]);
  assert.deepEqual(report.exceptions.map((r)=>r.work_item_id),["2","3","4"]);
  prior[3].enrollmentAt=to;
  const uncertain=compareReadings(items,readings,prior,end,new Set(),false);
  assert.equal(uncertain.portfolio.quiet,0);
  assert.equal(uncertain.persistence.find((r)=>r.work_item_id==="3")?.status,"NO_BASELINE");
});

Deno.test("repeated problems remain in coverage and changes remain visible", () => {
  const prior: Reading = { ...empty, status:"incomplete", incidentKey:"unresolved" };
  const result = (today: Reading, news = false, feed = true) =>
    compareReadings([item], [today], [prior], end, new Set(news ? [item.id] : []), feed);
  const recurring = result(prior);
  assert.equal(recurring.exceptions[0].recurringUnchanged, true);
  assert.equal(recurring.portfolio.unconfirmed, 1);
  assert.equal(recurring.portfolio.quiet, 0);
  for (const changed of [result({ ...prior, incidentKey: "different" }), result({ ...prior, status: "restricted" }),
    result({ ...prior, incidentKey: undefined }), result(prior, true), result(prior, false, false),
    result({ ...prior, attempts: 2 }), result({ ...prior, enrollmentAt: to })]) {
    assert.equal(changed.exceptions[0].recurringUnchanged, false);
  }
});

Deno.test("only an explicit zero is a confirmed absence of annexes",()=>{
  assert.equal(actDocumentAvailability(0,0,{estado:"desconocido"}),"INVENTARIO_PENDIENTE");
  assert.equal(actDocumentAvailability(0,0,{estado:"desconocido",anunciados:1}),"ANUNCIADO_SIN_ENLACE");
  const none={estado:"sin_anexos",anunciados:0,enlaces_registrados:0};
  assert.equal(actDocumentAvailability(0,0,none),"SIN_DOCUMENTO");
  assert.equal(actDocumentAvailability(0,1,none),"ANUNCIADO_SIN_ENLACE");
  assert.equal(actDocumentAvailability(1,1,none),"DISPONIBLE");
});

import { strict as assert } from "node:assert";
import { AuthClient } from "npm:@supabase/supabase-js@2";
import { buildDailySourceManifest } from "../_shared/dailySourceManifest.ts";
import { bogotaDay } from "../_shared/dailyCompletion.ts";

Deno.test("stored recovery verifies the original manifest, receipt, live enrollment and daily fenced attempt", async t => {
  const config = { SUPABASE_URL:"https://stored.unit.invalid", SUPABASE_SERVICE_ROLE_KEY:"fake-test-service",
    CRON_SERVICE_KEY:"fake-test-cron" };
  const previous = Object.keys(config).map(k=>[k,Deno.env.get(k)] as const);
  const originalFetch=globalThis.fetch, originalServe=Deno.serve, refresh=AuthClient.prototype.startAutoRefresh;
  let handler!: (r:Request)=>Promise<Response>;
  try {
    for(const [k,v] of Object.entries(config)) Deno.env.set(k,v);
    Deno.serve=((fn:typeof handler)=>{handler=fn;}) as unknown as typeof Deno.serve;
    AuthClient.prototype.startAutoRefresh=async()=>{};
    await import("./index.ts");
    for(const name of ["cpnu","samai","union","missing envelope","stale day","bad nonce","expired delivery","altered hash",
      "paused","changed enrollment","active retry","confirmed","expired attempt","commit uncertain","inflight",
      "late finish","uncertain reply","nonprivileged","partial"]) {
      await t.step(name, async()=>{
        const now=new Date().toISOString(),day=bogotaDay(), org=crypto.randomUUID(), id=crypto.randomUUID();
        const source=name==="samai"?"samai":name==="union"?"tutelas":"cpnu";
        const wi={id,radicado:"0".repeat(23),workflow_type:source==="samai"?"CPACA":source==="tutelas"?"TUTELA":"CGP"};
        const sources=source==="tutelas"?["cpnu","samai"]:[source];
        const bindings=sources.map(provider_key=>({work_item_id:id,provider_key,enabled:true}));
        const identity={run_date:day,organization_id:org,chain_id:"chain",run_cutoff_time:now};
        const manifest=await buildDailySourceManifest(identity,[wi],bindings);
        const receipt={nonce:"nonce",org,source,chain_id:"chain",manifest_sha256:manifest.sha256};
        if(name==="altered hash") manifest.entries[0].radicado="3".repeat(23);
        let claims=0,invocations=0,finishes=0,success=false;
        const failures: string[]=[];
        globalThis.fetch=async(input,init)=>{
          const req=new Request(input,init),u=new URL(req.url);
          try {
            assert.equal(u.host,"stored.unit.invalid");
            if (u.pathname.endsWith("/cron_state")) {
              assert.equal(u.searchParams.get("key"),["eq.stored_retry_20261211",day,id,2,1].join(":"));
              return Response.json([{value:receipt,updated_at:name==="expired delivery"?"2020-01-01T00:00:00Z":now}]);
            }
            if (u.pathname.endsWith("/auto_sync_daily_ledger")) {
              assert.equal(u.searchParams.get("chain_id"),"eq.chain");
              assert.equal(u.searchParams.get("organization_id"),"eq."+org);
              assert.equal(u.searchParams.get("run_date"),"eq."+day);
              assert.equal(u.searchParams.has("run_id"),false);
              assert.equal(u.searchParams.get("is_continuation"),"eq.false");
              return Response.json([{metadata:{source_manifest:manifest}}]);
            }
            if (u.pathname.endsWith("/work_items")) {
              assert.equal(u.searchParams.get("monitoring_enabled"),"eq.true");
              assert.equal(u.searchParams.get("scraping_enabled"),"eq.true");
              assert.equal(u.searchParams.get("lifecycle_state"),"eq.ACTIVE");
              return Response.json(name==="paused"?[]:[wi]);
            }
            if (u.pathname.endsWith("/work_item_provider_enrollment")) {
              assert.equal(u.searchParams.get("organization_id"),"eq."+org);
              return Response.json(name==="changed enrollment"?[]:bindings);
            }
            if (u.pathname.endsWith("/sync_retry_queue")) return Response.json(name==="active retry"?[{id:"claimed"}]:[]);
            if (u.pathname.endsWith("/daily_update_cycles")) return Response.json(name==="inflight"?[{channels:{acts:{status:"STARTED"}}}]:[]);
            if (u.pathname.endsWith("/daily_source_attempts")) return Response.json([{
              status:name==="confirmed"?"SUCCESS":"PENDING",attempts:name==="expired attempt"?3:2,
              updated_at:now,next_attempt_at:now,error_code:"NETWORK_ERROR",result:{commit_uncertain:name==="commit uncertain"},
            }]);
            if (u.pathname.endsWith("/rpc/claim_daily_source_attempt")) {
              claims++;
              assert.deepEqual(await req.json(),{_work_item_id:id,_source:source});
              return Response.json({acquired:true,run_date:day,lease_token:"claim",attempts:3});
            }
            if (u.pathname.endsWith("/sync-by-work-item")) {
              invocations++;
              assert.deepEqual(await req.json(),{work_item_id:id,_scheduled:true,allow_buscar:false,
                _stored_acts_only:true,force_refresh:false});
              assert.equal(req.headers.get("x-cron-key"),config.CRON_SERVICE_KEY);
              return Response.json({ok:true,source_complete:name!=="partial",commit_uncertain:name==="uncertain reply",
                inserted_count:0,skipped_count:1,errors:[]});
            }
            if (u.pathname.endsWith("/rpc/finish_daily_source_attempt")) {
              finishes++;
              const data=await req.json();
              assert.equal(data._token,"claim");
              success=data._success;
              return Response.json(name!=="late finish");
            }
            throw Error("unplanned request "+u.pathname);
          } catch(e) {
            failures.push(String(e));
            return Response.json({code:"fixture mismatch"},{status:400});
          }
        };
        const body={org_id:org,work_item_id:id,trigger_source:"STORED_RETRY",
          _stored_retry_day:name==="stale day"?"2020-01-01":day,_stored_retry_attempt:2,
          _stored_retry_delivery:1,_stored_retry_nonce:name==="bad nonce"?"other":"nonce"};
        const response=await handler(new Request("https://handler.unit.invalid",{
          method:"POST",headers:{"x-cron-key":name==="nonprivileged"?"wrong":config.CRON_SERVICE_KEY},
          body:JSON.stringify(name==="missing envelope"?{trigger_source:"STORED_RETRY"}:body),
        }));
        assert.deepEqual(failures,[]);
        const shouldClaim=["cpnu","samai","union","late finish","uncertain reply","partial"].includes(name);
        assert.equal(claims,Number(shouldClaim));
        assert.equal(invocations,claims);
        assert.equal(finishes,claims);
        assert.equal(success,["cpnu","samai","late finish"].includes(name));
        assert.equal(response.ok,["cpnu","samai"].includes(name));
      });
    }
  } finally {
    globalThis.fetch=originalFetch; Deno.serve=originalServe; AuthClient.prototype.startAutoRefresh=refresh;
    for(const [k,v] of previous) if(v===undefined) Deno.env.delete(k); else Deno.env.set(k,v);
  }
});

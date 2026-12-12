import { strict as assert } from "node:assert";
import { AuthClient } from "npm:@supabase/supabase-js@2";
import { buildDailySourceManifest } from "../_shared/dailySourceManifest.ts";
import { bogotaDay } from "../_shared/dailyCompletion.ts";

Deno.test("stored recovery verifies the original manifest, receipt, live enrollment and daily fenced attempt", async t => {
  const config = { SUPABASE_URL:"https://stored.unit.invalid", SUPABASE_SERVICE_ROLE_KEY:"fake-test-service",
    CRON_SERVICE_KEY:"fake-test-cron", ANDROMEDA_BASE_URL:"https://delta.unit.invalid", ANDROMEDA_API_KEY:"fake-read" };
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
      "late finish","uncertain reply","nonprivileged","partial",
      "delta cpnu","delta samai","delta pending history","delta empty history","delta old","delta future","delta gap",
      "delta withdrawn","delta signature","delta receipt","delta wrong day","delta persistence","delta partial",
      "delta legacy page","delta legacy mismatch","delta generic","delta no cursor"]) {
      await t.step(name, async()=>{
        const now=new Date().toISOString(),day=bogotaDay(), org=crypto.randomUUID(), id=crypto.randomUUID();
        const incremental=name.startsWith("delta ");
        const source=name==="samai"||name==="delta samai"||name.includes("history")?"samai":name==="union"?"tutelas":"cpnu";
        const history=name.includes("history"), cursor=name.includes("legacy")?"30":"0";
        const changed=name==="delta samai"||name==="delta pending history"||cursor==="30"||name==="delta gap"||name==="delta withdrawn";
        const next=changed?String(+cursor+1):cursor, run=source==="samai"?"312":null;
        const packet={day,source,after:cursor,next,head:next,run,pending:history,observed:now};
        const earlier={ok:false,partial:true,provider_used:source,work_item_id:id,source_query_attempted:false,
          source_complete:false,inserted_count:0,skipped_count:0,
          code:name==="delta generic"?"SOURCE_INCOMPLETE":source==="samai"?"DELTA_SOURCE_INCOMPLETE":"DELTA_CONFIRMATION_PENDING",
          ...(name==="delta persistence"?{persistence_unknown:["x"]}:{}),
          ...(cursor==="30"?{code:"DELTA_MORE_CHANGES",result_code:"PENDING_UPSTREAM",delta_revision:"30",
            changed_rows:30,persistencia_completa:false,source_run_id:null,source_observed_at:now}:{}),
        };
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
            if(incremental&&u.host==="delta.unit.invalid"){
              assert.equal(req.method,"GET");
              assert.equal(req.headers.get("X-API-Key"),config.ANDROMEDA_API_KEY);
              assert.equal(u.pathname,"/v1/cambios/"+wi.radicado);
              assert.equal(u.search,"?source="+source+"&after="+cursor+"&limit=30");
              return Response.json({ok:true,radicado:wi.radicado,source,after:cursor,head:next,next,
                proof:{observed:name==="delta old"?"2020-01-01T00:00:00Z":name==="delta future"?"2099-01-01T00:00:00Z":now,
                  run,complete:name!=="delta partial"},changes:changed?[{revision:next,
                  entity:source==="samai"?"samai_actuaciones":"cpnu_snapshots",ref:"1",
                  op:name==="delta gap"?"GAP":name==="delta withdrawn"?"DEL":"UPSERT"}]:[]});
            }
            assert.equal(u.host,"stored.unit.invalid");
            if(incremental&&u.pathname.endsWith("/work_item_acts")){
              assert.equal(u.searchParams.get("select"),"id,updated_at");
              assert.equal(u.searchParams.get("limit"),"1");
              return Response.json([{id:"latest",updated_at:now}],{headers:{"Content-Range":"0-0/1"}});
            }
            if (u.pathname.endsWith("/cron_state")) {
              if(incremental&&u.searchParams.get("key")==="eq.delta_verified_v1:"+id+":"+source) {
                return Response.json(name==="delta no cursor"?[]:[{value:{radicado:wi.radicado,organization_id:org,
                  verified:!history,mode:history?"pending_history":undefined,revision:cursor,source,run,
                  observed:name==="delta legacy mismatch"?"other":now,
                  signature:history?"pending":name==="delta signature"?"bad":"1/latest/"+Date.parse(now)}}]);
              }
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
            if (u.pathname.endsWith("/daily_update_cycles")) return Response.json(incremental?
              [{channels:{acts:{status:cursor==="30"?"PENDING_UPSTREAM":"PARTIAL"}}}]:name==="inflight"?[{channels:{acts:{status:"STARTED"}}}]:[]);
            if (u.pathname.endsWith("/daily_source_attempts")) return Response.json([{
              status:name==="confirmed"?"SUCCESS":"PENDING",attempts:name==="expired attempt"?3:2,
              updated_at:now,next_attempt_at:now,error_code:incremental?(cursor==="30"?"PENDING_UPSTREAM":
              source==="samai"?"SOURCE_INCOMPLETE":earlier.code):"NETWORK_ERROR",
              result:incremental?earlier:{commit_uncertain:name==="commit uncertain"},
            }]);
            if (u.pathname.endsWith("/rpc/claim_daily_source_attempt")) {
              claims++;
              assert.deepEqual(await req.json(),{_work_item_id:id,_source:source});
              return Response.json({acquired:true,run_date:day,lease_token:"claim",attempts:3});
            }
            if (u.pathname.endsWith("/sync-by-work-item")) {
              invocations++;
              assert.deepEqual(await req.json(),{work_item_id:id,_scheduled:true,allow_buscar:false,
                _stored_acts_only:true,force_refresh:false,...(incremental?{_stored_delta_only:packet}:{})});
              assert.equal(req.headers.get("x-cron-key"),config.CRON_SERVICE_KEY);
              if(incremental)return Response.json({work_item_id:id,ok:true,provider_used:source,source_complete:true,
                source_query_attempted:false,source_observed_at:name==="delta wrong day"?"wrong":now,source_run_id:run,
                persistencia_completa:true,delta_revision:name==="delta receipt"?"42":next,
                code:changed?"DELTA_CONFIRMED":"DELTA_UNCHANGED",result_code:changed?"SUCCESS_WITH_DATA":"SUCCESS_EMPTY",
                changed_rows:Number(changed),inserted_count:Number(changed),skipped_count:0,providers_confirmed:[source]});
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
        const shouldClaim=["cpnu","samai","union","late finish","uncertain reply","partial","delta cpnu","delta samai",
          "delta pending history","delta receipt","delta wrong day","delta legacy page"].includes(name);
        assert.equal(claims,Number(shouldClaim));
        assert.equal(invocations,claims);
        assert.equal(finishes,claims);
        assert.equal(success,["cpnu","samai","late finish","delta cpnu","delta samai","delta legacy page"].includes(name));
        assert.equal(response.ok,["cpnu","samai","delta cpnu","delta samai","delta legacy page"].includes(name));
      });
    }
  } finally {
    globalThis.fetch=originalFetch; Deno.serve=originalServe; AuthClient.prototype.startAutoRefresh=refresh;
    for(const [k,v] of previous) if(v===undefined) Deno.env.delete(k); else Deno.env.set(k,v);
  }
});

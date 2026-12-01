import { strict as assert } from 'node:assert';
Deno.test({name:'actual native bridge handlers respect source suspension and require compatible receipts',sanitizeOps:false,sanitizeResources:false,fn:async t=>{
 const rad='1'.repeat(12)+'2026'+'0'.repeat(7),id='00000000-0000-4000-8000-000000000001';
 const names=['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_ANON_KEY','GCP_LIFECYCLE_WEBHOOK_URL','GCP_LIFECYCLE_WEBHOOK_KEY'];
 const prior=Object.fromEntries(names.map(k=>[k,Deno.env.get(k)]));
 const values=['http://127.0.0.1:54321','synthetic-service-only','synthetic-anon-only','http://127.0.0.1:54322/lifecycle','synthetic-native-only'];names.forEach((k,i)=>Deno.env.set(k,values[i]));
 const originalFetch=globalThis.fetch,originalServe=Deno.serve;
 let handler:((req:Request)=>Promise<Response>)|undefined,ack=true,eligible=false,staleReply=false,superseded=false;
 const calls:Array<{path:string;method:string;body:any}>=[];
 const snapshot=()=>({version:1,scope:'GLOBAL_RADICADO',radicado:rad,observed_at:'2026-01-01T00:00:00Z',evaluated_work_items:2,
  providers:{cpnu:eligible,publicaciones:eligible,samai:false,samai_estados:false}});
 globalThis.fetch=async(input,init)=>{
  const req=new Request(input,init),path=new URL(req.url).pathname;
  const body=req.method!=='GET'&&req.method!=='HEAD'?await req.json().catch(()=>null):null;
  calls.push({path,method:req.method,body});
  const json=(x:unknown,status=200,headers={})=>new Response(JSON.stringify(x),{status,headers:{'content-type':'application/json',...headers}});
  if(path==='/radicados')return json([{radicado:rad,activo:true,en_cpnu:true,en_pp:true,en_samai:false,en_samai_estados:false}]);
  if(path==='/lifecycle'){
   if(superseded)return json({ok:false,error:'PROVIDER_ELIGIBILITY_STALE'},409);
   const receipt=staleReply?{...body.provider_eligibility,observed_at:'2025-12-31T23:59:59Z'}:body.provider_eligibility;
   return json({ok:true,...(ack?{acciones:{provider_eligibility:receipt}}:{})});
  }
  if(path==='/rest/v1/work_items')return json([{id,radicado:rad,lifecycle_state:'ACTIVE',workflow_type:'CGP',monitoring_enabled:true,scraping_enabled:false}]);
  if(path==='/rest/v1/rpc/gcp_provider_eligibility_snapshot')return json(snapshot());
  if(path==='/rest/v1/upstream_lifecycle_divergences')return new Response(null,{status:204});
  if(path==='/rest/v1/gcp_lifecycle_outbox'){
   if(req.method==='HEAD')return new Response(null,{headers:{'content-range':'0-0/1'}});
   if(req.method==='PATCH')return new Response(null,{status:204});
   return json([{id:1,work_item_id:id,radicado:rad,workflow_type:'CGP',new_state:'ACTIVE',actor:'SYSTEM',reason:'SYNTHETIC',occurred_at:'2026-01-01T00:00:00Z',metadata:{},delivery_attempts:0}]);
  }
  throw new Error('Unexpected request: '+path);
 };
 (Deno as any).serve=(fn:typeof handler)=>{handler=fn;};
 const invoke=async(body:unknown,headers={authorization:'Bearer synthetic-service-only'})=>{
  calls.length=0;const response=await handler!(new Request('http://127.0.0.1/test',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)}));
  return {response,body:await response.json()};
 };
 try{
  await import('../reconcile-upstream-lifecycle/index.ts');
  await t.step('unauthorized inspection does not expose global native inventory',async()=>{
   const r=await invoke({repair:false},{authorization:''});assert.equal(r.response.status,401);assert.equal(calls.length,0);
  });
  await t.step('unauthorized repair does not read or modify business data',async()=>{
   const r=await invoke({repair:true},{authorization:''});assert.equal(r.response.status,401);assert.equal(calls.length,0);
  });
  await t.step('ACTIVE matter with scraping suspended disables only native sources with receipt',async()=>{
   const r=await invoke({repair:true});assert.equal(r.body.reenrolados,1);
   const posted=calls.find(c=>c.path==='/lifecycle')!.body;assert.equal(posted.new_state,'ACTIVE');assert.equal(posted.provider_eligibility.providers.publicaciones,false);
  });
  await t.step('another eligible organization preserves the shared native subscription',async()=>{
   eligible=true;await invoke({repair:true});assert.equal(calls.some(c=>c.path==='/lifecycle'),false);eligible=false;
  });
  await t.step('old native HTTP200 without eligibility receipt is not declared repaired',async()=>{
   ack=false;const r=await invoke({repair:true});assert.equal(r.body.ok,false);assert.equal(r.body.reenrolados,0);ack=true;
  });
  await import('../gcp-lifecycle-broadcaster/index.ts');
  await t.step('broadcaster emits the same global eligibility assertion',async()=>{
   const r=await invoke({});assert.equal(r.body.delivered,1);
   const posted=calls.find(c=>c.path==='/lifecycle')!.body;assert.equal(posted.new_state,'ACTIVE');assert.equal(posted.provider_eligibility.providers.cpnu,false);
  });
  await t.step('unacknowledged eligibility retains the outbox instead of false delivery',async()=>{
   ack=false;const r=await invoke({});assert.equal(r.body.delivered,0);assert.equal(r.body.failed,1);assert.equal(r.body.ok,false);
   assert.equal(calls.some(c=>c.path==='/rest/v1/gcp_lifecycle_outbox'&&c.method==='PATCH'&&c.body?.delivered_at),false);
  });
  await t.step('a superseded or older observation cannot be marked delivered',async()=>{
   ack=true;
   for(const conflict of [false,true]){
    staleReply=!conflict;superseded=conflict;
    const run=await invoke({});assert.equal(run.body.delivered,0);assert.equal(run.body.failed,1);
    assert.equal(calls.some(c=>c.path==='/rest/v1/gcp_lifecycle_outbox'&&c.method==='PATCH'&&c.body?.delivered_at),false);
   }
  });
 }finally{
  globalThis.fetch=originalFetch;(Deno as any).serve=originalServe;
  for(const k of names){if(prior[k]===undefined)Deno.env.delete(k);else Deno.env.set(k,prior[k]!);}
 }
}});

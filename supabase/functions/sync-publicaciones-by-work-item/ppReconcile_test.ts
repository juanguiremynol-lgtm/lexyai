import { strict as assert } from 'node:assert';

Deno.test({name:"stored PP reconciliation is bounded, authenticated and independent of daily coverage",
  sanitizeOps:false, sanitizeResources:false, fn:async()=>{
  const original = {fetch:globalThis.fetch,serve:Deno.serve};
  const env={SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'service-test',
    PUBLICACIONES_BASE_URL:'https://stored.invalid',EXTERNAL_X_API_KEY:'mock',CRON_SERVICE_KEY:'cron-test'};
  const previous = Object.fromEntries(Object.keys(env).map(k=>[k,Deno.env.get(k)]));
  for(const [k,v] of Object.entries(env)) Deno.env.set(k,v);
  const now=Date.now(), day=new Date(now-18000000).toISOString().slice(0,10);
  const wi='11111111-1111-4111-8111-111111111111',rad='05001400300120250012300';
  let handler!: (r:Request)=>Promise<Response>, active=true, enabled=true, gate='FAILED', complete=true;
  const actions:string[]=[], unexpected:string[]=[];
  try {
    Deno.serve=((f:typeof handler)=>{handler=f;return {finished:Promise.resolve()};}) as unknown as typeof Deno.serve;
    await import('./index.ts');
    globalThis.fetch=async(input,init)=>{
      const req=new Request(input,init), u=new URL(req.url);
      const action=req.method+' '+u.host+u.pathname; actions.push(action);
      if(u.host==='stored.invalid' && req.method==='GET' && u.pathname==='/historico/'+rad){
        return Response.json({radicado:rad,backend_run_id:'21e9c43b-f2fd-4bb3-9247-01169937cad8',
          consulta_completa:complete,persistencia_completa:complete,run_status:'SUCCESS_EMPTY',actuaciones:[],
          ventana_solicitada:{desde:new Date(now-16*86400000).toISOString().slice(0,10),hasta:day},
          intento_observado_en:new Date(now).toISOString()});
      }
      if(u.host==='db.invalid'){
        if(req.method==='GET') switch(u.pathname){
          case '/rest/v1/work_items': return Response.json({id:wi,organization_id:'org',owner_id:'owner',radicado:rad,
            workflow_type:'TUTELA',monitoring_enabled:true,scraping_enabled:active,lifecycle_state:'ACTIVE',deleted_at:null});
          case '/rest/v1/daily_update_cycles': return Response.json({channels:{pubs:{status:gate}}});
          case '/rest/v1/work_item_provider_enrollment': return Response.json({enabled});
          case '/rest/v1/cron_state': return Response.json(null);
        }
        if(u.pathname==='/rest/v1/rpc/claim_pp_stored_result_read')return Response.json({claimed:true});
      }
      unexpected.push(action); return Response.json({},{status:500});
    };
    const call=async(overrides:Record<string,unknown>={})=>await handler(new Request('https://edge.invalid',{
      method:'POST',headers:{'x-cron-key':'cron-test','Content-Type':'application/json'},
      body:JSON.stringify({_scheduled:true,work_item_id:wi,_pp_reconcile_day:day,...overrides})}));
    assert.equal((await call({_scheduled:false})).status,403);
    assert.equal((await call({_pp_reconcile_day:'2000-01-01'})).status,400);
    assert.equal((await call({_samai_stored_only:true})).status,400);
    enabled=false;assert.equal((await call()).status,409);enabled=true;
    active=false;assert.equal((await call()).status,409);active=true;
    gate='STARTED';assert.equal((await call()).status,409);gate='FAILED';
    assert.ok(!actions.some(a=>a.includes('stored.invalid')));
    const response=await call();const result=await response.json();
    assert.equal(result.reconciliation,true,JSON.stringify(result));
    assert.equal(result.pp_window_confirmed,true);assert.equal(result.source_query_attempted,false);
    assert.equal(result.source_complete,false);assert.equal(result.aggregate_scope_complete,false);
    complete=false;
    const partial=await (await call()).json();
    assert.equal(partial.source_complete,false);assert.equal(partial.source_query_attempted,false);
    assert.deepEqual(unexpected,[]);
    assert.equal(actions.filter(a=>a.startsWith('GET stored.invalid')).length,2);
  }finally{
    Deno.serve=original.serve;globalThis.fetch=original.fetch;
    for(const [k,v] of Object.entries(previous))v===undefined?Deno.env.delete(k):Deno.env.set(k,v);
  }
}});

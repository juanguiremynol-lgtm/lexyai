import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { parseSamaiBatchRequest } from './samaiStoredBatches.ts';
import { deliveryInventory } from './samaiStoredDelivery.ts';

const run='11111111-1111-4111-8111-111111111111', id='22222222-2222-4222-8222-222222222222';
const observed='2026-01-15T08:00:00.000Z', prepared='2026-01-15T12:00:00.000Z';
const radicado='11001333300120250012300', organization_id='org', owner_id='owner';
const wi={id,radicado,organization_id,owner_id,workflow_type:'CPACA',lifecycle_state:'ACTIVE',
  monitoring_enabled:true,scraping_enabled:true,deleted_at:null};
const mode={run,mode:'recover' as const,observed_day:'2026-01-15',page:7};
const cycle={organization_id,owner_id,channels:{acts:{status:'PENDING_UPSTREAM',token:'bound'}}};
const inventory=Array.from({length:79},(_,i)=>({source_act_id:'samai_actuaciones:'+(i+1),row_version:'8000'}));
const manifest={organization:organization_id,radicado,run,observed,prepared_at:prepared,
  source_complete:true,snapshot_id:'1'.repeat(64),source_run_id:'91',expected:79,pages:8,cycle_token:'bound',inventory};
const part={...manifest,state:'ready',page:7};

Deno.test('stored delivery is bound to an older, certified, admitted case, day, token, inventory and page',()=>{
  assert.deepEqual(parseSamaiBatchRequest(mode),mode);
  for (const change of [{page:undefined},{page:50},{page:-1},{observed_day:'2026-02-30'},{run:'fake'}]) {
    assert.equal(parseSamaiBatchRequest({...mode,...change}),null);
  }
  const now=Date.parse('2026-02-01');
  assert.equal(deliveryInventory(manifest,part,cycle,wi,mode,now).length,9);
  for (const patch of [{source_complete:false},{organization:'alien'},{radicado:'0'.repeat(23)},{cycle_token:'other'},
    {inventory:inventory.slice(1)},{inventory:[inventory[1],...inventory.slice(1)]},{snapshot_id:''},{source_run_id:''}]) {
    assert.throws(()=>deliveryInventory({...manifest,...patch},part,cycle,wi,mode,now));
  }
  assert.throws(()=>deliveryInventory(manifest,part,cycle,wi,mode,Date.parse(prepared)+1000));
  assert.throws(()=>deliveryInventory(manifest,{...part,state:'running'},cycle,wi,mode,now));
  assert.throws(()=>deliveryInventory(manifest,part,{...cycle,owner_id:'alien'},wi,mode,now));
});

Deno.test({name:'real Edge handler delivers the missing 79th row, retains changed attachments and dates, and replays without writes',
  sanitizeOps:false,sanitizeResources:false,fn:async t=>{
  const env={SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'synthetic-service',
    SAMAI_FEED_API_KEY:'synthetic-provider',SAMAI_FEED_BASE_URL:'https://reader.invalid'};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,Deno.env.get(k)]));
  for (const [k,v] of Object.entries(env)) Deno.env.set(k,v);
  const saved={fetch:globalThis.fetch,serve:Deno.serve};
  let handler:((r:Request)=>Promise<Response>)|undefined;
  (Deno as any).serve=(fn:typeof handler)=>{handler=fn;};
  const actDate='2025-12-14',registration='2025-12-15';
  const acts:Record<string,any>[]=Array.from({length:78},(_,i)=>({
    id:'app-'+(i+1),source:'samai',hash_fingerprint:'original-'+i,act_date:actDate,fecha_registro_source:registration,
    description:'Acto '+(i+1),raw_data:{origen_indice:String(i+1),actuacion:'Acto '+(i+1)},recurso_consecutivo:'00',
    documentos_observados_en:'2026-01-24T12:00:00Z',documentos:[{name:'newer'}],
  }));
  const original=JSON.stringify(acts);
  const log:string[]=[],forbidden:string[]=[];
  const oldKey='samai_replay_active:'+id+':'+mode.observed_day, oldPart='samai_replay:'+id+':'+run+':7';
  const newKey='samai_delivery:'+id+':'+run+':7';
  let receipt:any=null, enabled=true, corrupt=false, changed=false, lostAck=false;
  const json=(v:unknown,status=200)=>new Response(JSON.stringify(v),{status,headers:{'Content-Type':'application/json'}});
  globalThis.fetch=async(input,init)=>{
    const req=new Request(input,init), url=new URL(req.url), params=url.searchParams;
    const body=req.method==='GET'||req.method==='HEAD'?null:await req.clone().json().catch(()=>null);
    const key=params.get('key')?.slice(3), table=url.pathname.replace('/rest/v1/','');
    const call=req.method+' '+table;
    log.push(call);
    if (url.host==='reader.invalid' && req.method==='GET' && url.pathname==='/stored/actuaciones'){
      assert.equal(params.get('numero_radicacion'),radicado);
      const i=Number(params.get('cursor')?.slice(1)??0);
      const current=inventory.map((ref,n)=>({...ref,row_version:n<75||changed?'9000':ref.row_version}));
      const snapshot_id='2'.repeat(64);
      const actuaciones=current.slice(i*10,i*10+10).map((ref,j)=>{
        const n=i*10+j+1;
        return {id:n,radicado,source_act_id:ref.source_act_id,source_row_version:ref.row_version,
          fuente:'expediente',categoria:'ACTUACION',indice:String(n).padStart(5,'0'),'Actuación':'Acto '+n,
          fecha_providencia_iso:actDate,fechaRegistro:registration,raw_inventory_ref:{stored_read_only:true,
            path:'/stored/actuaciones/'+n+'/inventory?numero_radicacion='+radicado+'&snapshot_id='+snapshot_id,
            sha256:'3'.repeat(64)}};
      });
      return json({contract:'samai-stored-act-pages/v1',radicado,stored_read_only:true,provider_queries:0,snapshot_id,
        source_run_id:'101',source_observed_at:'2026-01-25T07:20:00Z',source_complete:false,persistencia_completa:false,
        total_found:79,limit:10,page_index:i,offset:i*10,next_cursor:i<7?'c'+(i+1):null,inventory:current,actuaciones,
        page_sha256:corrupt?'0'.repeat(64):createHash('sha256').update(JSON.stringify(actuaciones)).digest('hex')});
    }
    if(url.host==='db.invalid'){
      if(call==='GET work_items')return json(wi);
      if(call==='GET daily_update_cycles'){
        assert.equal(params.get('run_date'),'eq.'+mode.observed_day);
        return json(cycle);
      }
      if(call==='GET daily_source_attempts')return json({organization_id,status:'PENDING'});
      if(call==='GET work_item_provider_enrollment')return params.get('scope') ? json({enabled}) : json([{provider_key:'samai',enabled}]);
      if(call==='GET cron_state' && key===oldKey)return json({value:manifest});
      if(call==='GET cron_state' && key===oldPart)return json({value:part});
      if(call==='GET cron_state' && key===newKey)return json(receipt);
      if(call==='POST cron_state' && body.key===newKey && !receipt){
        receipt=body;
        return json({key:newKey},201);
      }
      if(call==='PATCH cron_state' && key===newKey){
        if(params.get('value->>lease')) assert.equal(params.get('value->>lease'),'eq.'+receipt.value.lease);
        else assert.equal(params.get('updated_at'),'eq.'+receipt.updated_at);
        receipt=body;
        return json({key:newKey});
      }
      if(call==='GET sync_act_identity_candidates_20261108'){
        return json(acts.filter(a=>!params.get('id')||params.get('id')?.slice(4,-1).split(',').includes(a.id)));
      }
      if(call==='HEAD work_item_acts')return new Response(null);
      if(call==='GET work_item_acts')return json(acts.find(a=>'eq.'+a.hash_fingerprint===params.get('hash_fingerprint'))??null);
      if(call==='POST rpc/rpc_upsert_work_item_acts'){
        const input=JSON.parse(body.records);
        assert.equal(input.length,1);
        const act=input[0];
        assert.equal(act.raw_data.source_act_id,'samai_actuaciones:79');
        assert.equal(act.act_date,actDate);
        assert.equal(act.fecha_registro_source,registration);
        assert.equal(act.raw_data.source_row_version,'8000');
        acts.push({...act,id:'app-79'});
        if(lostAck)return json({code:'PGRST000',message:'synthetic lost response'},500);
        return json({inserted_count:1,updated_count:0,skipped_count:0,parsed_count:1,errors:[],outcomes:[{bucket:'INSERTED'}]});
      }
      if(call==='POST sync_traces'||call==='POST sync_persist_buckets')return json(null,201);
    }
    forbidden.push(call);
    return json({error:'Forbidden call '+call},400);
  };
  const invoke=async(patch:Record<string,unknown>={},token=env.SUPABASE_SERVICE_ROLE_KEY)=>{
    log.length=0;
    const response=await handler!(new Request('https://edge.invalid/',{
      method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
      body:JSON.stringify({work_item_id:id,_scheduled:true,allow_buscar:false,_stored_acts_only:true,_samai_stored_batch:mode,...patch})
    }));
    const result=await response.json();
    assert.deepEqual(forbidden,[]);
    return {status:response.status,...result};
  };
  try {
    await import('../sync-by-work-item/index.ts');
    await t.step('no user, disabled enrollment or extraction mode may enter this path',async()=>{
      assert.equal((await invoke({},'fake')).status,401);
      assert.equal((await invoke({allow_buscar:true})).status,400);
      assert.equal((await invoke({_scheduled:false})).status,403);
      enabled=false;
      assert.equal((await invoke()).status,409);
      enabled=true;
      assert.equal(receipt,null);
    });
    await t.step('corrupt transport is never ingested',async()=>{
      corrupt=true;
      assert.equal((await invoke()).code,'SAMAI_STORED_PAGE_HASH_MISMATCH');
      assert.equal(receipt,null);
      corrupt=false;
    });
    await t.step('changed unverified missing row is fenced but known rows are counted',async()=>{
      changed=true;
      const result=await invoke();
      assert.equal(result.code,'SAMAI_STORED_DELIVERY_PARTIAL',JSON.stringify(result));
      assert.equal(result.verified_count,8);
      assert.equal(result.unresolved_count,1);
      assert.equal(acts.length,78);
      changed=false;
      receipt=null;
    });
    await t.step('79th identity is delivered independently of old batch expiration and other changes',async()=>{
      const result=await invoke();
      assert.equal(result.code,'SAMAI_STORED_DELIVERY_CONFIRMED',JSON.stringify(result));
      assert.equal(result.verified_count,9);
      assert.equal(result.inserted_count,1);
      assert.equal(result.source_complete,false);
      assert.equal(result.observed,observed);
      assert.equal(receipt.value.receipt.entries[0].outcome,'EXISTING_IDENTITY_VERSION_CHANGED');
      assert.equal(receipt.value.receipt.entries[8].outcome,'INSERTED');
      assert.equal(JSON.stringify(acts.slice(0,78)),original);
      assert.equal(acts.length,79);
    });
    await t.step('a repeat uses bound read-back, without another provider read or act write',async()=>{
      const result=await invoke();
      assert.equal(result.cached,true,JSON.stringify(result));
      assert.equal(result.inserted_count,0);
      assert.equal(acts.length,79);
      assert.ok(!log.some(c=>c.startsWith('POST rpc/')||c.startsWith('PATCH')||c.includes('/stored/')));
    });
    await t.step('unknown commit stops immediately, repeated request cannot steal an active lease',async()=>{
      receipt=null;
      acts.pop();
      lostAck=true;
      const result=await invoke();
      assert.equal(result.code,'PERSISTENCE_UNKNOWN',JSON.stringify(result));
      assert.equal(acts.length,79);
      assert.equal((await invoke()).code,'SAMAI_STORED_DELIVERY_BUSY');
      receipt.updated_at='2026-01-31T00:00:00.000Z';
      const replay=await invoke();
      assert.equal(replay.inserted_count,0,JSON.stringify(replay));
      assert.equal(replay.verified_count,9);
      assert.equal(acts.length,79);
    });
  } finally {
    globalThis.fetch=saved.fetch;
    (Deno as any).serve=saved.serve;
    for (const [k,v] of Object.entries(before)) if(v==null) Deno.env.delete(k); else Deno.env.set(k,v);
  }
}});

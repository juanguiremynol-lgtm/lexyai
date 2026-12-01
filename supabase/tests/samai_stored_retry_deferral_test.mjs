/** PostgreSQL regression for the stored-SAMAI retry finisher.
 * No provider, live database, notification or deployment call is made.
 * Requires installed @electric-sql/pglite, or RETRY_SQL_PGLITE_MODULE pointing
 * to its local ESM entry. Optional RETRY_SQL_REPORT writes a JSON test report.
 * Run: node supabase/tests/samai_stored_retry_deferral_test.mjs
 */
import fs from 'node:fs';
import assert from 'node:assert/strict';
const {PGlite}=await import(process.env.RETRY_SQL_PGLITE_MODULE || '@electric-sql/pglite');

// No external connection string is read: all DDL/DML below is synthetic,
// exclusively in this disposable in-memory PostgreSQL engine.
const install=fs.readFileSync(new URL('../migrations/20261129180100_samai_stored_retry_deferral.sql',import.meta.url),'utf8');
const rollback=fs.readFileSync(new URL('../release/samai_stored_retry_deferral_rollback_20261129.sql',import.meta.url),'utf8');
const definition=sql=>{const match=sql.match(/\$definition\$([\s\S]*?)\$definition\$/);assert.ok(match);return match[1];};
const baseline=definition(rollback),target=definition(install);
const hashes={
 baseline_live:install.match(/v_baseline constant text := '([a-f0-9]+)'/)[1],
 target:install.match(/v_target constant text := '([a-f0-9]+)'/)[1],
 production_engine:'PostgreSQL 17.6 aarch64 (baseline inspected 2026-11-29)',
 note:'Real SQL in isolated PGlite; baseline serialization must match the inspected production function.',
};
const signature='public.finish_sync_retry(uuid,uuid,text,text,jsonb,integer)';
const ids={item:'00000000-0000-4000-8000-000000000001',org:'00000000-0000-4000-8000-000000000002',
 task:'00000000-0000-4000-8000-000000000003',token:'00000000-0000-4000-8000-000000000004',
 run:'00000000-0000-4000-8000-000000000005',other:'00000000-0000-4000-8000-000000000006'};
const radicado='00000000000000000000001';
const fixtureSql=`-- Synthetic fixture only. Loaded exclusively into a new in-memory PGlite.
CREATE SCHEMA auth;
CREATE ROLE service_role;
CREATE ROLE fixture_existing_executor;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT current_setting('fixture.jwt_role',true) $$;
SELECT set_config('fixture.jwt_role','service_role',false);
CREATE TABLE public.work_items (
 id uuid PRIMARY KEY, organization_id uuid, radicado text,
 deleted_at timestamptz, lifecycle_state text, workflow_type text,
 monitoring_enabled boolean, scraping_enabled boolean
);
CREATE TABLE public.cron_state (
 key text PRIMARY KEY,value jsonb NOT NULL DEFAULT '{}'::jsonb,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.sync_retry_queue (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), work_item_id uuid NOT NULL,
 organization_id uuid,radicado text NOT NULL,stage text,kind text NOT NULL,
 provider text NOT NULL,attempt integer NOT NULL DEFAULT 1,
 max_attempts integer NOT NULL DEFAULT 3,next_run_at timestamptz NOT NULL,
 last_error_code text,last_error_message text,scraping_job_id text,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 claimed_at timestamptz,lease_token uuid,UNIQUE(work_item_id,kind)
);
CREATE TABLE public.sync_retry_outcomes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),task_id uuid NOT NULL UNIQUE,
 work_item_id uuid NOT NULL,kind text NOT NULL,attempt integer NOT NULL,
 outcome text NOT NULL,error_code text,result jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
`;
const db=new PGlite();
const passed=[];
async function test(name,fn){await fn();passed.push(name);console.log('PASS '+name);}
async function meta(){return (await db.query(`SELECT md5(pg_get_functiondef(oid)) AS hash,proacl::text AS acl,proowner::regrole::text AS owner,proconfig,prosecdef FROM pg_proc WHERE oid=$1::regprocedure`,[signature])).rows[0];}
async function queue(){return (await db.query('SELECT to_jsonb(q) AS q FROM public.sync_retry_queue q WHERE id=$1',[ids.task])).rows[0]?.q??null;}
async function snapshot(){return (await db.query(`SELECT jsonb_build_object(
 'q',(SELECT to_jsonb(q) FROM public.sync_retry_queue q WHERE id=$1),
 'outcomes',(SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.task_id),'[]'::jsonb) FROM public.sync_retry_outcomes o),
 'work_items',(SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM public.work_items w),
 'cron',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.key) FROM public.cron_state c)) AS state`,[ids.task])).rows[0].state;}
async function seed(options={}){
 await db.exec("TRUNCATE public.sync_retry_outcomes,public.sync_retry_queue,public.cron_state,public.work_items; SELECT set_config('fixture.jwt_role','service_role',false);");
 const observed=new Date(Date.now()-2*3600000).toISOString();
 const prepared=new Date(Date.now()-(options.ageMs??30*60000)).toISOString();
 const expected=options.expected??21,pages=Math.ceil(expected/10),verified=options.verified??Math.min(1,pages);
 const day=new Date(new Date(observed).getTime()-5*3600000).toISOString().slice(0,10);
 const key=`samai_replay_active:${ids.item}:${day}`,prefix=`samai_replay:${ids.item}:${ids.run}:`;
 const manifest={run:ids.run,organization:ids.org,radicado,observed,prepared_at:prepared,expected,pages,
   continuation_task_id:ids.task,source_complete:true,snapshot_id:'a'.repeat(64),
   inventory:Array.from({length:expected},(_,i)=>({source_act_id:`samai_actuaciones:${i+1}`,row_version:'1'}))};
 const state={key,prefix,manifest,pages:[],result:{trace_id:ids.other,http_status:202,response:{
   pending_upstream:true,code:'SAMAI_STORED_BATCH_PENDING',provider_used:'samai',
   samai_batch_recovery:{run:ids.run,prepared_at:prepared,verified_pages:verified,expected_pages:pages}}}};
 await db.query("INSERT INTO public.work_items VALUES($1,$2,$3,NULL,'ACTIVE','CPACA',true,true)",[ids.item,ids.org,radicado]);
 await db.query(`INSERT INTO public.sync_retry_queue(id,work_item_id,organization_id,radicado,kind,provider,attempt,max_attempts,next_run_at,claimed_at,lease_token)
 VALUES($1,$2,$3,$4,$5,$6,$7,3,now(),now(),$8)`,[ids.task,ids.item,ids.org,radicado,options.kind??'ACT_SCRAPE_RETRY',options.provider??'samai',options.attempt??0,ids.token]);
 await db.query('INSERT INTO public.cron_state(key,value) VALUES($1,$2::jsonb)',[key,JSON.stringify(manifest)]);
 for(let i=0;i<pages;i++){
   const count=Math.min(10,expected-i*10);
   const receipt={ok:true,verified:true,observed,batch_count:count,inserted:0,skipped:count,errors:[],
      refs:Array.from({length:count},(_,j)=>({id:`00000000-0000-4000-8000-${String(100+i*10+j).padStart(12,'0')}`,fingerprint:`fixture-${i*10+j}`})),
      native_refs:Array.from({length:count},(_,j)=>`samai_actuaciones:${i*10+j+1}`)};
   const page={run:ids.run,organization:ids.org,radicado,observed,page:i,pages,expected,
      state:i<verified?'done':'ready',snapshot_id:manifest.snapshot_id,...(i<verified?{receipt}:{})};
   state.pages.push({value:page,receipt});
   await db.query('INSERT INTO public.cron_state(key,value) VALUES($1,$2::jsonb)',[prefix+i,JSON.stringify(page)]);
 }
 return state;
}
async function putManifest(s){await db.query('UPDATE public.cron_state SET value=$2::jsonb,updated_at=now() WHERE key=$1',[s.key,JSON.stringify(s.manifest)]);}
async function putPage(s,i){await db.query('UPDATE public.cron_state SET value=$2::jsonb,updated_at=now() WHERE key=$1',[s.prefix+i,JSON.stringify(s.pages[i].value)]);}
async function finish(s,options={}){return (await db.query('SELECT public.finish_sync_retry($1,$2,$3,$4,$5::jsonb,$6) AS done',[
 ids.task,options.token??ids.token,options.outcome??'DEFERRED',options.error??'SAMAI_STORED_BATCH_PENDING',JSON.stringify(options.result??s.result),options.delay??900])).rows[0].done;}
async function rejects(name,mutate,pattern=/SAMAI/){await test(name,async()=>{
 const s=await seed();await mutate(s);const before=await snapshot();
 await assert.rejects(()=>finish(s),pattern);assert.deepEqual(await snapshot(),before,'rejected statement changes no row');
});}
async function migrationRejects(sql,pattern){await assert.rejects(()=>db.exec(sql),pattern);await db.exec('ROLLBACK');}

try{
 await db.exec(fixtureSql);await db.exec(baseline);
 hashes.engine=(await db.query('SELECT version() AS version')).rows[0].version;
 await db.exec(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${signature} TO postgres,service_role,fixture_existing_executor;`);
 const beforeMeta=await meta();assert.equal(beforeMeta.hash,hashes.baseline_live);
 await test('baseline rejects the pending code and keeps the fenced row',async()=>{
   const s=await seed();const before=await snapshot();await assert.rejects(()=>finish(s),/invalid deferral/);assert.deepEqual(await snapshot(),before);
 });
 await test('install is idempotent and preserves ACL owner search_path and definer',async()=>{
   await db.exec(install);await db.exec(install);
   assert.deepEqual(await meta(),{...beforeMeta,hash:hashes.target});
 });
 await test('valid continuation clears lease without incrementing attempt or writing evidence',async()=>{
   const s=await seed({attempt:2});const before=await snapshot();assert.equal(await finish(s),true);
   const after=await snapshot();assert.equal(after.q.attempt,2);assert.equal(after.q.claimed_at,null);assert.equal(after.q.lease_token,null);
   assert.equal(after.q.last_error_code,'SAMAI_STORED_BATCH_PENDING');assert.equal(after.outcomes.length,0);
   assert.deepEqual(after.work_items,before.work_items);assert.deepEqual(after.cron,before.cron);
 });
 await test('zero-page admitted empty inventory may await finalization without success',async()=>{
   const s=await seed({expected:0,verified:0});assert.equal(await finish(s),true);assert.equal((await queue()).attempt,0);
   assert.equal((await db.query('SELECT count(*)::int AS n FROM sync_retry_outcomes')).rows[0].n,0);
 });
 await test('concurrent proved prefix may advance beyond the reported prefix',async()=>{
   const s=await seed();s.pages[1].value.state='done';s.pages[1].value.receipt=s.pages[1].receipt;await putPage(s,1);
   assert.equal(s.result.response.samai_batch_recovery.verified_pages,1);assert.equal(await finish(s),true);
 });
 await test('stale lease token returns false without any mutation',async()=>{
   const s=await seed();const before=await snapshot();assert.equal(await finish(s,{token:ids.other}),false);assert.deepEqual(await snapshot(),before);
 });
 await test('six-hour boundary caps next_run_at and subsequent deferrals never reset it',async()=>{
   const s=await seed({ageMs:6*3600000-120000});const deadline=new Date(new Date(s.manifest.prepared_at).getTime()+6*3600000).toISOString();
   assert.equal(await finish(s,{delay:1800}),true);assert.equal(new Date((await queue()).next_run_at).toISOString(),deadline);
   await db.query('UPDATE sync_retry_queue SET lease_token=$2,claimed_at=now(),updated_at=now() WHERE id=$1',[ids.task,ids.token]);
   assert.equal(await finish(s,{delay:86400}),true);assert.equal(new Date((await queue()).next_run_at).toISOString(),deadline);assert.equal((await queue()).attempt,0);
 });
 await rejects('forged response clock cannot reset the admitted budget',async s=>{s.result.response.samai_batch_recovery.prepared_at=new Date().toISOString();},/original clock/);
 await rejects('expired manifest remains expired despite freshly updated queue and pages',async s=>{
   s.manifest.prepared_at=new Date(Date.now()-6*3600000-60000).toISOString();s.result.response.samai_batch_recovery.prepared_at=s.manifest.prepared_at;await putManifest(s);
   await db.exec('UPDATE sync_retry_queue SET updated_at=now(),created_at=now(); UPDATE cron_state SET updated_at=now();');
 },/expired SAMAI/);
 await rejects('future original preparation is rejected',async s=>{s.manifest.prepared_at=new Date(Date.now()+60000).toISOString();s.result.response.samai_batch_recovery.prepared_at=s.manifest.prepared_at;await putManifest(s);},/expired SAMAI/);
 await rejects('other run cannot borrow a task',async s=>{s.result.response.samai_batch_recovery.run=ids.other;},/manifest missing/);
 await rejects('missing task pointer cannot borrow a manifest',async s=>{delete s.manifest.continuation_task_id;await putManifest(s);},/manifest identity/);
 await rejects('other task pointer cannot borrow a manifest',async s=>{s.manifest.continuation_task_id=ids.other;await putManifest(s);},/manifest identity/);
 await rejects('other organization cannot borrow a manifest',async s=>{s.manifest.organization=ids.other;await putManifest(s);},/manifest identity/);
 await rejects('moved work item invalidates queued organization',async()=>{await db.query('UPDATE work_items SET organization_id=$1',[ids.other]);},/task identity/);
 await rejects('changed radicado invalidates task identity',async()=>{await db.exec("UPDATE work_items SET radicado='00000000000000000000002'");},/task identity/);
 await rejects('paused matter is not deferred as an active replay',async()=>{await db.exec('UPDATE work_items SET monitoring_enabled=false');},/task identity/);
 await rejects('already finalized manifest cannot remain pending',async s=>{s.manifest.finalization={result:{ok:true}};await putManifest(s);},/manifest identity/);
 await rejects('page-count envelope must match manifest',async s=>{s.result.response.samai_batch_recovery.expected_pages=4;},/page totals/);
 await rejects('reported verification cannot exceed the stored prefix',async s=>{s.result.response.samai_batch_recovery.verified_pages=2;},/progress not verified/);
 await rejects('verification cannot exceed expected pages',async s=>{s.result.response.samai_batch_recovery.verified_pages=4;},/page totals/);
 await rejects('missing page is not a continuation proof',async s=>{await db.query('DELETE FROM cron_state WHERE key=$1',[s.prefix+'2']);},/page set/);
 await rejects('extra page is rejected',async s=>{await db.query('INSERT INTO cron_state(key,value) VALUES($1,$2)',[s.prefix+'3',JSON.stringify(s.pages[2].value)]);},/page set/);
 await rejects('same page count with a gap is rejected',async s=>{await db.query('UPDATE cron_state SET key=$2 WHERE key=$1',[s.prefix+'2',s.prefix+'3']);},/page identity/);
 await rejects('done pages beyond a gap cannot count as verified prefix',async s=>{s.pages[2].value.state='done';s.pages[2].value.receipt=s.pages[2].receipt;await putPage(s,2);},/not contiguous/);
 await rejects('page from another source snapshot is rejected',async s=>{s.pages[1].value.snapshot_id='b'.repeat(64);await putPage(s,1);},/page identity/);
 await rejects('done without verified receipt is rejected',async s=>{s.pages[0].value.receipt.verified=false;await putPage(s,0);},/receipt unverified/);
 await rejects('receipt errors prevent verified progress',async s=>{s.pages[0].value.receipt.errors=['fixture error'];await putPage(s,0);},/receipt count/);
 await rejects('receipt counts must correspond to exact page size',async s=>{s.pages[0].value.receipt.refs.pop();await putPage(s,0);},/receipt count/);
 await rejects('missing native inventory references cannot count as verified',async s=>{delete s.pages[0].value.receipt.native_refs;await putPage(s,0);},/native receipt/);
 await rejects('wrong provider cannot use SAMAI durable deferral',async()=>{await db.exec("UPDATE sync_retry_queue SET provider='cpnu'");},/invalid SAMAI/);
 await rejects('ordinary queue retries preserve the original service-only guard',async()=>{await db.exec("SELECT set_config('fixture.jwt_role','authenticated',false)");},/service only/);
 await db.exec("SELECT set_config('fixture.jwt_role','service_role',false)");
 const ppResult=(ageHours,overdue=false)=>({response:{pending_upstream:true,backend_trace:{backend_run_id:ids.run,estado:'EN_CURSO',backend_admitted_at:new Date(Date.now()-ageHours*3600000).toISOString()}}});
 async function ppCases(){
   const output=[];
   for(const [name,age,code,accepted] of [['pending',1,'PP_RUN_PENDING',true],['old_pending',25,'PP_RUN_PENDING',false],['overdue',25,'PP_RUN_OVERDUE',true],['expired',73,'PP_RUN_OVERDUE',false]]){
     const s=await seed({kind:'PUB_RETRY',provider:'publicaciones',attempt:1});
     const options={error:code,result:ppResult(age),delay:900};
     if(accepted){assert.equal(await finish(s,options),true);const q=await queue();output.push({name,attempt:q.attempt,lease:q.lease_token,code:q.last_error_code});}
     else{const before=await snapshot();await assert.rejects(()=>finish(s,options),/expired PP durable deferral/);assert.deepEqual(await snapshot(),before);output.push({name,rejected:true});}
   }
   return output;
 }
 let currentPp;
 await test('PP pending/overdue expiry and attempt rules remain intact',async()=>{currentPp=await ppCases();});
 await test('ordinary RETRY consumes one attempt; exhausted retry archives before deletion',async()=>{
   let s=await seed({attempt:0});assert.equal(await finish(s,{outcome:'RETRY',error:'FIXTURE_TRANSIENT'}),true);assert.equal((await queue()).attempt,1);
   s=await seed({attempt:2});assert.equal(await finish(s,{outcome:'RETRY',error:'FIXTURE_TRANSIENT'}),true);assert.equal(await queue(),null);
   const out=(await db.query('SELECT attempt,outcome,error_code FROM sync_retry_outcomes')).rows[0];assert.deepEqual(out,{attempt:3,outcome:'EXHAUSTED',error_code:'FIXTURE_TRANSIENT'});
 });
 await test('selective rollback is idempotent and restores exact baseline context',async()=>{
   await db.exec(rollback);await db.exec(rollback);assert.deepEqual(await meta(),beforeMeta);assert.deepEqual(await ppCases(),currentPp);
   const s=await seed();await assert.rejects(()=>finish(s),/invalid deferral/);
 });
 await test('reapply after rollback restores only the intended contract',async()=>{
   await db.exec(install);assert.deepEqual(await meta(),{...beforeMeta,hash:hashes.target});const s=await seed();assert.equal(await finish(s),true);
 });
 await test('unknown function drift refuses install and rollback atomically',async()=>{
   await db.exec(target.replace('DECLARE q ','-- fixture drift\nDECLARE q '));
   const drift=await meta();await migrationRejects(install,/unknown finish_sync_retry definition/);assert.deepEqual(await meta(),drift);
   await migrationRejects(rollback,/unknown finish_sync_retry definition/);assert.deepEqual(await meta(),drift);
   await db.exec(target);
 });
 await test('unexpected PUBLIC execute cannot be blessed by idempotent install',async()=>{
   await db.exec(`GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC`);const acl=await meta();
   await migrationRejects(install,/unexpected finish_sync_retry execution context/);assert.deepEqual(await meta(),acl);
   await db.exec(`REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC`);assert.deepEqual(await meta(),{...beforeMeta,hash:hashes.target});
 });
 const report={passed:passed.length,cases:passed,hashes,scope:'real PostgreSQL statements in new in-memory PGlite; synthetic identities only; no production writes or external calls'};
 if(process.env.RETRY_SQL_REPORT) fs.writeFileSync(process.env.RETRY_SQL_REPORT,JSON.stringify(report,null,2));
 console.log(JSON.stringify({passed:passed.length,target:hashes.target,scope:report.scope},null,2));
} finally {await db.close();}

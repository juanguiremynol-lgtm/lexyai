import {strict as assert} from 'node:assert';
import {storedTutelaCpnuMatch,storedTutelaCpnuReceipt,conflictingFiling,sameContent,acknowledgeChanges} from './actDeltaDelivery.ts';
const day='2026-12-14';
const row={id:'a',source:'cpnu',description:'Auto - UNO',act_date:day,fecha_registro_source:day,
  hash_fingerprint:'a',raw_data:{indice:'1',origen_indice:'1',_idProceso:'12',actuacion:'Auto',anotacion:'UNO'}};
const act={indice:'1',actuacion:'AUTO',anotacion:'UNO',fecha:day,fecha_registro:day,raw_data:{_idProceso:'12'}};
const old={...row,description:'Auto - DOS',event_summary:'Auto - UNO'};
const sibling={...row,id:'b',hash_fingerprint:'b',description:old.description,
  raw_data:{...row.raw_data,indice:'2',origen_indice:'2',anotacion:'DOS'}};
Deno.test('CPNU title case only; never change date, process, native id or annotation',()=>{
  assert(sameContent(row,act,'cpnu'));
  for(const patch of [{anotacion:'Uno'},{actuacion:'Otro'},{fecha:'2026-12-13'},{indice:'2'},
    {fecha_registro:null},{raw_data:{_idProceso:'13'}},{raw_data:{}}])
    assert(!sameContent(row,{...act,...patch},'cpnu'));
});
Deno.test('CPNU requires a separate, unambiguous owner of a historical caption',()=>{
  assert(sameContent(old,act,'cpnu',[old,sibling]));
  for(const peers of [[],[old],[sibling,{...sibling,id:'c'}],[{...sibling,act_date:'2026-12-13'}],
    [{...sibling,raw_data:{...sibling.raw_data,_idProceso:'13'}}],[{...sibling,hash_fingerprint:'a'}]])
    assert(!sameContent(old,act,'cpnu',peers));
  assert(!sameContent({...old,event_summary:'Otro'},act,'cpnu',[sibling]));
  assert(!sameContent(old,{...act,anotacion:'DOS'},'cpnu',[sibling]));
  const later={...sibling,fecha_registro_source:'2026-12-15'};
  assert(!sameContent(old,act,'cpnu',[later]));
  assert(sameContent(old,act,'cpnu',[{...later,confirmedInPage:true}]));
});
Deno.test('SAMAI rejects a sibling filing even if native index and immutable caption match',()=>{
  const a={...act,anotacion:'solicitud No. 1000123'};
  const r={...row,source:'samai',description:'AUTO - '+a.anotacion,
    raw_data:{indice:'00001',origen_solicitud:'1000123',anotacion:a.anotacion}};
  assert(sameContent(r,a,'samai'));
  const bad={...r,raw_data:{...r.raw_data,anotacion:'solicitud No. 1000124'}};
  assert(conflictingFiling(bad,a));
  assert(!sameContent(bad,a,'samai'));
  assert(conflictingFiling(r,{...a,anotacion:bad.raw_data.anotacion}));
});
Deno.test('failed or ambiguous secondary read never advances the cursor',async()=>{
  let writes=0;
  const records=[old,sibling].map(p=>({...p,indice:p.raw_data.indice,origin:p.raw_data.origen_indice,
    title:p.raw_data.actuacion,note:p.raw_data.anotacion,proc:'12'}));
  let proof:any={data:records};
  const db:any={from(table:string){return {select(){return this},eq(){return this},order(){return this},
    in(){return table==='work_item_acts'?this:{data:[old]}},limit(n:number){return n===201?proof:
      {count:2,data:[{id:'b',updated_at:'2026-12-14T08:00:00Z'}]}},
    update(){writes++;return this},maybeSingle(){return {data:{key:'key'}}}}}};
  const w={id:'w',organization_id:'org',radicado:'0'.repeat(23)};
  const feed:any={actuaciones:[act],source:'cpnu',page:{after:'0',next:'1'},prior:{signature:'s'}};
  const refs=[{id:'a',fingerprint:'a'}];
  for(const invalid of [{error:{}},{data:[]},{data:records.slice(0,1)},{data:Array(201).fill(records[0])}]){
    proof=invalid;
    assert(!await acknowledgeChanges(db,w,feed,refs));
  }
  assert.equal(writes,0);
  proof={data:records};
  assert(await acknowledgeChanges(db,w,feed,refs));
  assert.equal(writes,1);
  const later={...sibling,fecha_registro_source:'2026-12-15'};
  records[1].fecha_registro_source=later.fecha_registro_source;
  assert(!await acknowledgeChanges(db,w,feed,refs));
  const from=db.from;
  db.from=(name:string)=>{
    const q=from(name);
    if(name==='sync_act_identity_candidates_20261108')q.in=()=>({data:[old,later]});
    return q;
  };
  const two=[...refs,{id:'b',fingerprint:'b'}];
  feed.actuaciones.push({...act,indice:'2',anotacion:'DOS'});
  assert(!await acknowledgeChanges(db,w,feed,two));
  feed.actuaciones[1].fecha_registro=later.fecha_registro_source;
  assert(await acknowledgeChanges(db,w,feed,two));
  assert.equal(writes,2);
});

Deno.test('a verified CPNU snapshot replay acknowledges one source only, including a certified empty',()=>{
  const trace = crypto.randomUUID(), now = new Date().toISOString();
  for(const count of [0,1,9]){
    const refs = Array.from({length:count},(_,i)=>({id:'id'+i, fingerprint:'fp'+i}));
    const attempt = {provider:'cpnu',status:'success',actuacionesCount:count};
    const proof = {trace,observed:now,complete:true,attempts:[attempt],count,refs};
    const result=storedTutelaCpnuReceipt(proof);
    assert.equal(result?.source_only,'cpnu');
    assert.equal(result?.aggregate_scope_complete,false);
    assert.equal(result?.source_observed_at,now);
    assert.equal(result?.persistencia_completa,true);
    for(const patch of [{complete:false},{observed:'2020-01-01T10:00:00Z'},
       {observed:new Date(Date.now()+86_400_000).toISOString()},{attempts:[]},
       {attempts:[attempt,attempt]},{attempts:[{...attempt,provider:'samai'}]},
       {attempts:[{...attempt,status:'restricted'}]},{count:count+1}]){
      assert.equal(storedTutelaCpnuReceipt({...proof,...patch}),null);
    }
    if(count>1){
      assert.equal(storedTutelaCpnuReceipt({...proof,refs:refs.slice(1)}),null);
      assert.equal(storedTutelaCpnuReceipt({...proof,refs:refs.map(()=>refs[0])}),null);
    }
  }
});

Deno.test('CPNU stored receipt requires the full instance and unchanged native content',()=>{
  const rad='0'.repeat(23);
  const incoming={...act,raw_data:{...act.raw_data,llaveProceso:rad}};
  assert(storedTutelaCpnuMatch(row,incoming,rad));
  assert(!storedTutelaCpnuMatch(row,incoming,rad.slice(0,-1)+'1'));
  assert(!storedTutelaCpnuMatch(row,act,rad));
  for(const patch of [{source:'samai'},{hash_fingerprint:null},{act_date:null},{fecha_registro_source:null}])
    assert(!storedTutelaCpnuMatch({...row,...patch},incoming,rad));
});

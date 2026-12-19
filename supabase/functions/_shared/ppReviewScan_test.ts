import { strict as assert } from "node:assert";
import { deliverPPDelta } from "./ppDeltaDelivery.ts";
import { reviewHint } from "./ppReviewScan.ts";
const w = {id:"wi",organization_id:"org",radicado:"1".repeat(23)};
const key="pp_review_scan_v1:wi", cursor="pp_delta_v1:wi", day="2026-12-19";
function validRecord(ref:string) {
  const sha="a".repeat(64), order="autos/"+sha+".pdf", table="raw/estados/21.pdf";
  const root="https://storage.googleapis.com/andromeda-pp-documentos-2026/"+w.radicado+"/";
  const link=(file:string)=>"https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/"+
    btoa(w.radicado+"/"+file).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
  return {ref,estado:{article_id:ref,numero:"21",fecha_publicacion_portal:day,fecha_publicacion:day},
    sha256_auto:sha,gcs_url_auto:root+order,gcs_url_pdf_estado:root+table,
    documento_atribucion:{radicado:w.radicado,paginas_fuente:[1]},
    documentos_pdf:[{tipo:"auto",titulo:"Auto",pdf_url:link(order),fecha:day},
      {tipo:"estado",titulo:"Estado",pdf_url:link(table),fecha:day}]};
}
function fixture(){
  const state=new Map<string,any>([[cursor,{updated_at:"start",value:{
    ...w,work_item_id:w.id,source_radicado:w.radicado,source:"publicaciones",revision:"0"}}]]);
  const afters:string[]=[];
  const control={head:20, stamp:"a", queue:"b", enrollment:"e", race:false, badPage:false, valid:false};
  const saved:any[]=[];
  const db={rpc(){throw Error("unexpected RPC");},from(table:string){
    let action="get",body:any;
    const filters:any={};
    const q:any={
      select(){return q;},order(){return q;},or(){return q;},eq(k:string,v:any){filters[k]=v;return q;},
      update(row:any){action="update";body=row;return q;},insert(row:any){
        if(table==="work_item_publicaciones"){
          for(const r of row)saved.push({...r,is_archived:false,pdf_available:true,pdf_storage_path:"test",id:saved.length});
          return {error:null};
        }
        action="insert";body=row;return q;
      },
      limit(n:number){
        if(table==="work_item_publicaciones"&&n===101)return {data:saved};
        assert.equal(n,1);assert.equal(filters.work_item_id,w.id);assert.equal(filters.organization_id,w.organization_id);
        assert(["work_item_publicaciones","estado_attachment_queue"].includes(table));
        return {count:1,data:[{id:"row",updated_at:table==="work_item_publicaciones"?control.stamp:control.queue}]};
      },
      maybeSingle(){
        if(table==="judicial_inventory_v1")return {data:{owner_id:"owner",enrollment_id:control.enrollment,
          enrolled_at:"v1",marker_at:"a",baseline:"PENDING"}};
        assert.equal(table,"cron_state");
        const k=filters.key??body.key;
        if(action==="get")return {data:state.get(k)??null};
        assert.equal(k,key,"a blocked scan cannot advance delivery");
        if(control.race)return {data:null};
        if(action==="update")assert.equal(filters.updated_at,state.get(k).updated_at);
        else assert(!state.has(k));
        state.set(k,body);
        return {data:{key:k}};
      },
    };
    return q;
  }};
  const run=async()=>{
    const old=globalThis.fetch, env=Deno.env.get;
    Deno.env.get=k=>k==="ANDROMEDA_API_KEY"?"fixture":undefined;
    globalThis.fetch=async (input)=>{
      const u=new URL(String(input)),after=u.searchParams.get("after")!;
      assert.equal(u.searchParams.get("source"),"publicaciones");
      assert.equal(u.searchParams.get("details"),"1");
      afters.push(after);
      const start=Number(after),end=Math.min(control.head,start+20);
      const changes=Array.from({length:end-start},(_,i)=>({
        revision:String(i+1+start),ref:String(i+1+start),entity:"pp_actuaciones",op:"UPSERT"}));
      return Response.json({ok:true,after,radicado:w.radicado,source:"publicaciones",
        head:String(control.head),next:String(end),changes,
        records:control.badPage?[]:changes.map(c=>control.valid&&c.ref==="21"?validRecord(c.ref):
          {ref:c.ref,estado:{article_id:c.ref}}),
        proof:{complete:true,recent:true,run:"r",observed:day+"T13:00:00Z"}});
    };
    try{return await deliverPPDelta(db,w,day,undefined,true);}
    finally{globalThis.fetch=old;Deno.env.get=env;}
  };
  return {state,afters,control,run,saved};
}
Deno.test("PP saves a later valid order and listing once without acknowledging earlier conflicts",async()=>{
  const f=fixture();await f.run();f.control.head=21;f.control.valid=true;
  const next=await f.run();
  assert.equal(next.inserted_count,2);assert.equal(next.verified_count,2);
  assert.equal(next.ok,false);assert.equal(next.acknowledged_revision,"0");
  await f.run();await f.run();
  assert.equal(f.saved.length,2);assert.equal(f.state.get(cursor).value.revision,"0");
});
Deno.test("PP checks only new revisions past a held page, leaving the delivery receipt open",async()=>{
  const f=fixture();
  const first=await f.run();
  assert.equal(first.changed_rows,20);assert.equal(first.ok,false);
  assert.equal(f.state.get(key).value.through,"20");
  const unchanged=await f.run();
  assert.equal(unchanged.changed_rows,0);assert.equal(unchanged.ok,false);assert.equal(unchanged.withheld_count,20);
  f.control.head=21;
  const next=await f.run();
  assert.equal(next.changed_rows,1);assert.equal(next.ok,false);
  assert.equal(next.acknowledged_revision,"0");assert.equal(next.source_complete,false);
  assert.equal(f.state.get(key).value.through,"21");
  await f.run(); // Recheck the earliest conflict once after the source changed.
  await f.run();
  assert.deepEqual(f.afters,["0","20","20","21","0","21"]);
  assert.equal(f.state.get(cursor).value.revision,"0");
});
Deno.test("PP re-evaluates held changes after a file, local edit, or enrollment change",async()=>{
  const f=fixture();await f.run();
  f.control.queue="new";await f.run();
  f.control.stamp="new";await f.run();
  f.control.enrollment="other";await f.run();
  assert.deepEqual(f.afters,["0","20","0","20","0","0"]);
  assert.equal(f.state.get(cursor).value.revision,"0");
});
Deno.test("PP rejects a lost checkpoint update and incomplete sets, without delivery",async()=>{
  const f=fixture();await f.run();f.control.head=21;
  f.control.badPage=true;await assert.rejects(f.run(),/DELTA_ROW_SET/);
  f.control.badPage=false;f.control.race=true;await assert.rejects(f.run(),/DELTA_REVIEW_WRITE_UNCERTAIN/);
  assert.equal(f.state.get(cursor).value.revision,"0");assert.equal(f.state.get(key).value.through,"20");
});
Deno.test("PP scan hints bind work item, tenant, source, docket and exact prior revision",async()=>{
  const f=fixture();await f.run();
  const v=f.state.get(key).value;
  assert(reviewHint(v,w,"0"));assert(!reviewHint(v,w,"1"));
  for(const bad of [{source:"samai"},{work_item_id:"w2"},{radicado:"2".repeat(23)},
    {organization_id:"x"},{through:"0"},{held:0},{through:"2.1"},{stamp:null}]){
    assert.equal(reviewHint({...v,...bad},w,"0"),null);
  }
});

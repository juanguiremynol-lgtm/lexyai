import { strict as assert } from "node:assert";
import { actChanges, acknowledgeChanges } from "./actDeltaDelivery.ts";

const day="2026-12-30", observed=day+"T08:00:00.000Z";
const w={id:"fixture",organization_id:"org",radicado:"0".repeat(21)+"01"};
const earlier="2026-12-28T18:00:00Z";

function fixture(){
  const acts=Array.from({length:11},(_,i)=>({
    id:i+1, source_act_id:"samai_actuaciones:"+(i+1), source_row_version:"8", radicado:w.radicado,
    indice:String(i+1),fecha_providencia_iso:"2026-12-02","Fecha Providencia":"2026-12-02",
    fecha_registro:"2026-12-03","Actuación":"Prueba "+i,"Docum. a notif.":"Detalle áé "+i,
    fuente:"expediente",categoria:"ACTUACION",
  }));
  const rows=acts.map((a,i)=>({
    id:"local"+i,hash_fingerprint:"fp"+i,source:"samai",source_radicado:w.radicado,recurso_consecutivo:"01",
    updated_at:i===0?"2026-12-29T15:00:00Z":earlier,act_date:a.fecha_providencia_iso,fecha_registro_source:a.fecha_registro,
    indice:a.indice,origen_indice:a.indice,actuacion:a["Actuación"],anotacion:a["Docum. a notif."],
    description:a["Actuación"]+" - "+a["Docum. a notif."],source_act_id:i===0?a.source_act_id:null,
  }));
  const state={signature:"11/local1/"+Date.parse(earlier),revision:"6",verified:true,source:"samai",
    radicado:w.radicado,organization_id:w.organization_id};
  const delta={ok:true,radicado:w.radicado,source:"samai",after:"6",head:"8",next:"7",
    proof:{run:"32",observed,complete:true},changes:[{ref:"1",entity:"samai_actuaciones",revision:"7",op:"UPSERT"}],
    records:[{ref:"1",act:{...acts[0]}}]};
  type Ack = {value:{revision:string;observed:string}};
  const writes:Ack[]=[], urls:string[]=[];
  const options={offline:false, changed:false, incomplete:false, swapped:false, count:11, concurrent:false};
  const db={from(table:string){
    let change:Ack|undefined;
    return {select(){return this},eq(){return this},order(){return this},
      in(){return {data:[{...rows[0],raw_data:rows[0]}]}},
      limit(n:number){return {data:structuredClone(rows.slice(0,n)),count:options.count}},
      update(next:Ack){change=next;return this},
      maybeSingle(){
        assert.equal(table,"cron_state");
        if(!change)return {data:{value:state}};
        if(options.concurrent)return {data:null};
        writes.push(change);
        return {data:{key:"saved"}};
      }};
  }};
  globalThis.fetch=async (input,init)=>{
    const url=new URL(String(input)); urls.push(url.pathname);
    assert.equal(init?.method,"GET");
    if(url.pathname==="/v1/cambios/"+w.radicado)return Response.json(delta);
    assert.equal(url.pathname,"/stored/actuaciones");
    const cursor=url.searchParams.get("cursor");
    if(cursor){
      assert.equal(cursor,"page2");
      if(options.offline)throw Error("connection lost");
    }
    const offset=cursor?10:0;
    const items=acts.slice(offset,offset+10);
    const inventory=acts.map(({source_act_id,source_row_version})=>({source_act_id,row_version:source_row_version}));
    if(options.swapped && offset)inventory.reverse();
    const bytes=new TextEncoder().encode(JSON.stringify(items));
    const hash=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(b=>b.toString(16).padStart(2,"0")).join("");
    return Response.json({contract:"samai-stored-act-pages/v1",radicado:w.radicado,stored_read_only:true,
      provider_queries:0,snapshot_id:(options.changed&&offset?"b":"a").repeat(64),
      source_run_id:"32",source_observed_at:observed,source_complete:!options.incomplete,persistencia_completa:true,
      total_found:11,offset,page_index:offset/10,limit:10,next_cursor:cursor?null:"page2",actuaciones:items,
      page_sha256:hash,inventory});
  };
  return {db,rows,acts,options,urls,delta,writes};
}

Deno.test("stale SAMAI signature cannot authorize success on its own",async t=>{
  const saved=globalThis.fetch, get=Deno.env.get, time=Date.now;
  try {
    Date.now=()=>Date.parse(day+"T12:00:00Z");
    Deno.env.get=(key:string)=>key.endsWith("_API_KEY")?"synthetic":undefined;
    await t.step("full stored comparison permits delivery but only CAS acknowledges the current page",async()=>{
      const f=fixture();
      f.rows[7].description="Prueba 7 - Deta…"; f.rows[9].description="Prueba 9";
      const d=await actChanges(f.db,w,"samai",day,true);
      assert(d?.rechecked?.size===11);
      assert.equal(f.urls.filter(u=>u==="/stored/actuaciones").length,2);
      assert.equal(f.writes.length,0);
      assert.equal(d.page.next,"7"); assert.equal(d.page.head,"8");
      assert(await acknowledgeChanges(f.db,w,d,[{id:"local0",fingerprint:"fp0"}]));
      assert.equal(f.writes.length,1);assert.equal(f.writes[0].value.revision,"7");
      assert.equal(f.writes[0].value.observed,observed);
    });
    await t.step("ordinary probes, unchanged pages, restrictions and changed counts fail closed",async()=>{
      for(const mode of ["no-authorization","empty","restricted","count","gap"]){
        const f=fixture();
        if(mode==="empty")Object.assign(f.delta,{head:"6",next:"6",records:[],changes:[]});
        if(mode==="restricted")f.delta.proof.complete=false;
        if(mode==="count")f.options.count=10;
        if(mode==="gap")f.delta.changes[0].op="GAP";
        await assert.rejects(()=>actChanges(f.db,w,"samai",day,mode!=="no-authorization"));
        assert.equal(f.urls.length,1); assert.equal(f.writes.length,0);
      }
    });
    await t.step("every stored row must match, including the untouched last page",async()=>{
      for(const patch of [{act_date:"2026-12-04"},{fecha_registro_source:null},{source_act_id:"alien"},
        {hash_fingerprint:"fp1"},{indice:"2"},{origen_indice:"3"},{recurso_consecutivo:"00"},
        {source_radicado:"0".repeat(23)},{description:"Otro"},{anotacion:"Otra"}]){
        const f=fixture();Object.assign(f.rows[10],patch);
        await assert.rejects(()=>actChanges(f.db,w,"samai",day,true));assert.equal(f.writes.length,0);
      }
    });
    await t.step("partial page, interrupted connection, snapshot movement, duplicate and mismatched versions",async()=>{
      for(const key of ["incomplete","offline","changed","swapped","duplicate","rowVersion","native","clock"]){
        const f=fixture();
        if(key==="duplicate")f.acts[10].indice="10";
        else if(key==="rowVersion")f.delta.records[0].act.source_row_version="7";
        else if(key==="native")f.acts[10].radicado="0".repeat(23);
        else if(key==="clock")f.delta.proof.observed=day+"T07:00:00Z";
        else Object.assign(f.options,{[key]:true});
        await assert.rejects(()=>actChanges(f.db,w,"samai",day,true));assert.equal(f.writes.length,0);
      }
    });
    await t.step("unrelated edit or concurrent acknowledgement blocks commit",async()=>{
      for(const key of ["edit","concurrent"]){
        const f=fixture();
        const d=await actChanges(f.db,w,"samai",day,true);
        assert(d);
        if(key==="edit")f.rows[7].updated_at="2026-12-29T13:00:00Z";
        else f.options.concurrent=true;
        assert.equal(await acknowledgeChanges(f.db,w,d,[{id:"local0",fingerprint:"fp0"}]),false);
        assert.equal(f.writes.length,0);
      }
    });
  }finally{ globalThis.fetch=saved; Deno.env.get=get; Date.now=time; }
});

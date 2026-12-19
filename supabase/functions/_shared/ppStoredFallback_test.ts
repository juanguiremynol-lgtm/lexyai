import assert from "node:assert/strict";
import { localPPInventory, judgePPInventory, compareWithoutRoutine } from "./ppStoredFallback.ts";
import { dailyObservation } from "./dailyObservation.ts";

Deno.test("single source grades are calculated at insert and scoped to the observation day",()=>{
 const data={source_complete:true,persistencia_completa:true,commit_uncertain:false,persistence_uncertain:false,
   source_observed_at:"2026-01-20T05:02:00Z"};
 const s={source:"cpnu",providers:["cpnu"],operation:"acts",started:"2026-01-20T05:04:00Z",
   finished:"2026-01-20T05:06:00Z",status:"empty",error:null,metadata:data};
 assert.equal(dailyObservation(s)?.outcome,"OBSERVED_EMPTY");
 assert.equal(dailyObservation({...s,providers:["cpnu","samai"]})?.outcome,"INCOMPLETE");
 assert.equal(dailyObservation({...s,status:"success",source:"samai",providers:["samai"]})?.outcome,"OBSERVED");
 assert.equal(dailyObservation({...s,metadata:{...data,source_observed_at:"2026-01-20T04:59:59Z"}})?.outcome,"INCOMPLETE");
 const pp={...s,source:"publicaciones",providers:["publicaciones"],operation:"publicaciones"};
 assert.equal(dailyObservation(pp)?.outcome,"INCOMPLETE");
 const m={...data,pp_window:{to:"2026-01-20",daily_plan_complete:true}};
 assert.equal(dailyObservation({...pp,metadata:m})?.outcome,"OBSERVED_EMPTY");
 assert.equal(dailyObservation({...pp,metadata:{...m,persistence_uncertain:true}})?.outcome,"INCOMPLETE");
});

Deno.test("a changed document, date or origin is not an exact match",async()=>{
 const rad="9".repeat(23);
 const state={article:"1",tipo_publicacion:"Estado Electrónico",pdf_url:"https://fixture.invalid/s",
   fecha_fijacion:"2026-01-14T00:00Z",published_at:"2026-01-13T22:00Z",sha:"a".repeat(64),
   hash_fingerprint:"version",source:"publicaciones",source_radicado:rad,is_canonical:true};
 const order={...state,tipo_publicacion:"Providencia",pdf_url:"https://fixture.invalid/a"};
 const facts=await localPPInventory([state,order],rad);
 assert.equal(facts.unresolved,0);
 assert.deepEqual(await localPPInventory([order,state],rad),facts);
 const cloud={...facts,head:"7",states:1,unique:1,held:0,unknown:0,undated:0,unbound:0};
 assert.equal(judgePPInventory(cloud,facts,"7",false),"MATCH_REQUIRES_LOCK");
 assert.equal(judgePPInventory({...cloud,held:1},facts,"7",false),"ATTRIBUTION_PENDING");
 assert.equal(judgePPInventory(cloud,facts,"6",false),"DELTA_PENDING");
 assert.equal(judgePPInventory(cloud,await localPPInventory([order,state],rad.slice(1)),"7",false),"DOCUMENT_PENDING");
 assert.equal(judgePPInventory(cloud,await localPPInventory([order,{...state,pdf_url:"other"}],rad),"7",false),"DOCUMENT_PENDING");
 assert.equal(judgePPInventory({...cloud,dates:"x"},facts,"7",false),"DATE_PENDING");
});

Deno.test("portable comparison records only a changed fact and refuses partial reads",async()=>{
 const radicado="9".repeat(23),w={id:"i",organization_id:"o",radicado};
 const shape={...w,work_item_id:w.id,source_radicado:radicado,source:"publicaciones",revision:"0"};
 const rows:any[]=[{key:"pp_delta_v1:i",value:shape},{key:"delta_scope_v1:i:publicaciones",value:{...shape,verified:false}}];
 const empty=await localPPInventory([],radicado);
 const proof={...empty,key:"scope",head:"0",states:0};
 let writes=0,count=0;
 const db:any={from:(table:string)=>{
   let inserted=false;
   const q:any={select:()=>q,eq:()=>q,or:()=>q,limit:()=>({data:[],count}),in:()=>({data:rows}),
     maybeSingle:()=>({data:inserted?{key:"pp_comparison_v1:i"}:table==="v_monitored_work_items"?
       {owner_id:"user",workflow_type:"CGP"}:{id:"enrollment",created_at:"time"}}),
     insert:(value:any)=>{assert.equal(table,"cron_state");assert.equal(value.key,"pp_comparison_v1:i");
       writes++;inserted=true;rows.push({...value,updated_at:"time"});return q;}};
   return q;
 }};
 assert.equal((await compareWithoutRoutine(db,w,proof))?.result,"EMPTY_BOTH");
 assert.equal((await compareWithoutRoutine(db,w,proof))?.verified,false);
 count=1;
 assert.equal(await compareWithoutRoutine(db,w,proof),null);
 assert.equal(writes,1);
});

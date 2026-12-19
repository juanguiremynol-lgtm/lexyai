import assert from "node:assert/strict";
import { compareStoredPP } from "./ppStoredComparison.ts";
Deno.test("a mismatched inventory cannot acknowledge or verify another case",async()=>{
 const w={organization_id:"org",id:"test",radicado:"0".repeat(23)};
 const tag=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("v1/"+w.radicado))),n=>n.toString(16).padStart(2,"0")).join("");
 const proof={head:"3",key:"other",states:1,total:1,unique:1,held:0,unknown:0,undated:0,unbound:0,
    ids:tag,roles:tag,versions:tag,dates:tag};
 const env=Deno.env.get,fetch=globalThis.fetch;
 let calls=0;
 const db={rpc:(proc:string,params:any)=>{
   assert.equal(proc,"pp_reconcile_stored_v1");assert.equal(params._item,w.id);assert.equal(params._org,w.organization_id);
   calls++;return {data:{verified:true,current:true,head_matches:true,cursor:"3",result:"EXACT"}}}};
 try{
  Deno.env.get=(k:string)=>k==="ANDROMEDA_API_KEY"?"fake":undefined;
  globalThis.fetch=async(_url,opts)=>{
    assert.deepEqual(JSON.parse(String(opts?.body)),{radicados:[w.radicado]});
    return Response.json({ok:true,format:"pp-inventory-1",data:[proof]})};
  assert.equal(await compareStoredPP(db,w),null);assert.equal(calls,0);
  proof.key=tag;
  assert.equal((await compareStoredPP(db,w))?.result,"EXACT");assert.equal(calls,1);
  proof.head="4";assert.equal(await compareStoredPP(db,w),null);
  await assert.rejects(()=>compareStoredPP({rpc:()=>({error:true})},w),/COMMIT_UNKNOWN/);
 }finally{globalThis.fetch=fetch;Deno.env.get=env}
});

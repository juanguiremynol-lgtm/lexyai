import assert from "node:assert/strict";
import { byIds, independentRecipients, ownerScope } from "./ownerBatch.ts";
import { notYetDispatched } from "../_shared/notificationChannel.ts";
const ids=Array.from({length:250},(_,i)=>"00000000-0000-0000-0000-"+String(i).padStart(12,"0"));
Deno.test("wide membership signs the same case set irrespective of order and rejects duplicates",async()=>{
  const a=await ownerScope("owner",ids);
  assert.equal(a?._signature.length,64);
  assert.deepEqual(await ownerScope("owner",[...ids].reverse()),a);
  assert.notEqual((await ownerScope("owner",ids.slice(1)))?._signature,a?._signature);
  await assert.rejects(()=>ownerScope("owner",[...ids,ids[0]]));
});
Deno.test("recipient isolation does not create per-event emails or duplicate a claim",async()=>{
  const seen=new Set<string>();
  let n=0,peak=0;
  await independentRecipients(new Map(ids.map(id=>[id,[id]])),async (owner,items)=>{
    n++;peak=Math.max(peak,n);
    await Promise.resolve();
    assert.deepEqual(items,[owner]);
    assert.ok(!seen.has(owner));seen.add(owner);n--;
  });
  assert.equal(peak,3);assert.equal(seen.size,250);
});
Deno.test("large reference lists and notification ledger are bounded, never silently ignore a failed send check",async()=>{
  const batch=await byIds([...ids,ids[0]],async part=>{assert.ok(part.length<=75);return {data:part}});
  assert.deepEqual(batch.data,ids);
  const m:any={from(){return this},select(){return this},eq(){return this},
    in(_key:string,part:string[]){assert.ok(part.length<=100);return {data:part.map(entity_id=>({entity_id}))}}};
  assert.equal((await notYetDispatched(m,"owner","ACT",ids,true)).size,0);
  m.in=()=>({data:null,error:{message:"unavailable"}});
  await assert.rejects(()=>notYetDispatched(m,"owner","ACT",ids,true),/LEDGER_UNAVAILABLE/);
});

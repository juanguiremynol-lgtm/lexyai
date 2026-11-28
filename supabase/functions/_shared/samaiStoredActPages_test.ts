import {strict as assert} from 'node:assert';
import {verifyStoredSamaiPage,fetchStoredSamaiPage} from './samaiStoredActPages.ts';

const radicado='0'.repeat(23);
const expected={radicado,page:0,count:12};
async function fixture(page=0) {
  const count=page===0?10:2;
  const actuaciones=Array.from({length:count},(_,i)=>({source_act_id:`synthetic:${page*10+i}`,
    source_row_version:'7',actuacion:'Actuación sintética áéñ 😀',fecha:'2026-01-01',
    raw_inventory_ref:{path:'/stored/inventory/synthetic',stored_read_only:true,sha256:'c'.repeat(64)}}));
  const bytes=new TextEncoder().encode(JSON.stringify(actuaciones));
  const page_sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(v=>v.toString(16).padStart(2,'0')).join('');
  return {contract:'samai-stored-act-pages/v1',radicado,stored_read_only:true,provider_queries:0,
    snapshot_id:'a'.repeat(64),source_run_id:'synthetic-run',source_observed_at:'2026-01-02T12:00:00Z',
    source_complete:true,persistencia_completa:true,total_found:12,offset:page*10,page_index:page,limit:10,
    next_cursor:page===0?'opaque-next':null,actuaciones,page_sha256,
    inventory:Array.from({length:12},(_,i)=>({source_act_id:`synthetic:${i}`,row_version:'7'}))};
}

Deno.test('stored pages preserve Unicode, exact inventory and original observation',async()=>{
  const first=await verifyStoredSamaiPage(await fixture(),expected);
  const last=await verifyStoredSamaiPage(await fixture(1),{...expected,page:1,snapshot:first.snapshot_id,
    observed:first.source_observed_at,sourceRun:first.source_run_id});
  assert.equal(first.actuaciones.length+last.actuaciones.length,12);
  assert.equal(last.next_cursor,null);
  assert.equal(last.source_observed_at,'2026-01-02T12:00:00Z');
  assert.equal(first.actuaciones[0].raw_inventory_ref!==undefined,true);
});

Deno.test('wrong case, missing page, partial source or changed snapshot never certify',async()=>{
  for (const change of [{radicado:'1'.repeat(23)},{source_complete:false},{persistencia_completa:false},
    {page_index:1},{total_found:11},{next_cursor:null},{source_observed_at:'not-a-date'},
    {inventory:[{source_act_id:'synthetic:0',row_version:'7'}]}]) {
    await assert.rejects(async()=>verifyStoredSamaiPage({...await fixture(),...change},expected));
  }
  await assert.rejects(async()=>verifyStoredSamaiPage(await fixture(1),{...expected,page:1,snapshot:'b'.repeat(64)}));
});

Deno.test('a body changed after receipt hash fails before normalization',async()=>{
  const p=await fixture();
  p.actuaciones[0].actuacion='Changed';
  await assert.rejects(()=>verifyStoredSamaiPage(p,expected),/HASH_MISMATCH/);
});

Deno.test('GET transport never falls back to extraction after disconnect or snapshot conflict',async()=>{
  const previous=Deno.env.get('SAMAI_FEED_API_KEY');
  Deno.env.set('SAMAI_FEED_API_KEY','synthetic-test-key');
  let calls=0;
  try {
    const transport:typeof fetch=async(input,init)=>{
      calls++; assert.equal(init?.method,'GET');
      assert.equal(new URL(String(input)).pathname,'/stored/actuaciones');
      throw new Error('synthetic disconnect');
    };
    await assert.rejects(()=>fetchStoredSamaiPage(expected,null,transport),/disconnect/);
    assert.equal(calls,1);
    await assert.rejects(()=>fetchStoredSamaiPage(expected,null,async()=>new Response('{}',{status:409})),/SNAPSHOT_CHANGED/);
    const badStream=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('{'));controller.error(new Error('synthetic page lost'));}});
    await assert.rejects(()=>fetchStoredSamaiPage(expected,null,async()=>new Response(badStream)),/page lost/);
  } finally {
    if(previous===undefined)Deno.env.delete('SAMAI_FEED_API_KEY');else Deno.env.set('SAMAI_FEED_API_KEY',previous);
  }
});

Deno.test('oversized single row is explicitly rejected before JSON parsing',async()=>{
  const previous=Deno.env.get('SAMAI_FEED_API_KEY');
  Deno.env.set('SAMAI_FEED_API_KEY','synthetic-test-key');
  try {
    await assert.rejects(()=>fetchStoredSamaiPage(expected,null,async()=>new Response('x'.repeat(4*1024*1024+1))),/EXCEEDS_BOUND/);
  }finally{if(previous===undefined)Deno.env.delete('SAMAI_FEED_API_KEY');else Deno.env.set('SAMAI_FEED_API_KEY',previous);}
});

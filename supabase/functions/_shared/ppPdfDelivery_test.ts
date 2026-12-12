import { strict as assert } from 'node:assert';
import { pdfDelivery } from './ppPdfDelivery.ts';

const asset='YXNzZXQ';
const url='https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/'+asset;
const data='%PDF-1.7\nverification fixture\n%%EOF';
const field='X-Andromeda-PDF-Proof';
const hash=async(s:string)=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))].map(x=>x.toString(16).padStart(2,'0')).join('');
const proof=['v1',await hash(data),'3',await hash('abc'),await hash(asset)].join('.');
const env=(k:string)=>k==='PUBLICACIONES_X_API_KEY'?'fake-auth':undefined;
const local=async()=>{throw Error('local reader');};
function withResponse(header:string|null=proof, body=data, status=200) {
  return pdfDelivery(env,local,async (input,init)=>{
    assert.equal(String(input),url);
    assert.equal(new Headers(init?.headers).get('X-API-Key'),'fake-auth');
    assert.equal(new Headers(init?.headers).get(field),'v1');
    return new Response(body, { status, headers:header===null?{}:{[field]:header} });
  });
}
Deno.test('one PP response yields one receipt only for its exact bytes without a second fetch',async()=>{
 const x=withResponse(),bytes=await x.fetchOrigin(url,true);
 await assert.rejects(()=>x.inspect(bytes.slice()),/local reader/);
 const got=await x.inspect(bytes);
 assert.equal(got.sha256,await hash(data));
 assert.equal(got.pagesRead,3);
 assert.equal(got.pages,3);
 assert.equal(got.textSha256,await hash('abc'));
 await assert.rejects(()=>x.inspect(bytes),/local reader/);
});
Deno.test('changed byte stream, wrong asset, invalid count, redirect or truncated response is rejected',async()=>{
 for(const header of ['', proof.replace('v1.','v2.'),proof.replace('.3.','.0.'),proof.replace('.3.','.1001.'),proof.slice(0,-64)+await hash('other')])
  await assert.rejects(()=>withResponse(header).fetchOrigin(url,true),/pp_pdf_receipt_mismatch/);
 await assert.rejects(()=>withResponse(proof,data+'x').fetchOrigin(url,true),/pp_pdf_receipt_mismatch/);
 await assert.rejects(()=>withResponse(proof,data,302).fetchOrigin(url,true),/pp_proof_redirect/);
 await assert.rejects(()=>withResponse(proof,data,206).fetchOrigin(url,true),/pp_partial_pdf_response/);
});
Deno.test('missing support, package text and public links stay on the original reader',async()=>{
 const old=withResponse(null), oldBytes=await old.fetchOrigin(url,true);
 await assert.rejects(()=>old.inspect(oldBytes),/local reader/);
 const one=withResponse(),body=await one.fetchOrigin(url,true);
 await assert.rejects(()=>one.inspect(body,[1]),/local reader/);
 const x=pdfDelivery(env,local,async(input,init)=>{
   const h=new Headers(init?.headers);
   assert.equal(h.get(field),null);
   if(String(input)!==url)assert.equal(h.get('X-API-Key'),null);
   return new Response(data,{headers:{[field]:proof}});
 });
 for(const bytes of [await x.fetchOrigin(url,false),await x.fetchOrigin('https://publicacionesprocesales.ramajudicial.gov.co/c/document_library/get_file?uuid=test',true)])
  await assert.rejects(()=>x.inspect(bytes),/local reader/);
});

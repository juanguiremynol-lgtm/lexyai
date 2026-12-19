/** Both adapters select the same columns. The RPC is declared RETURNS SETOF
 * the underlying table, which the ungenerated client cannot infer. */
export function ownerQuery<T>(small:()=>T, wide:(()=>unknown)|null):T {
  return wide ? wide() as T : small();
}

/** The server verifies the exact monitored set before resolving large reads. */
export async function ownerScope(owner: string, ids: string[]) {
  if(ids.length<=100)return null;
  if(new Set(ids).size!==ids.length||ids.some(id=>!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)))
    throw Error("DIGEST_MEMBER_SET");
  const raw=new TextEncoder().encode([...ids].sort().join(","));
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",raw));
  return {_owner:owner,_signature:Array.from(bytes,n=>n.toString(16).padStart(2,"0")).join("")};
}

/** Additional references (attachments, related acts) may also be numerous.
 * No partial page is allowed to masquerade as a complete lookup. */
export async function byIds<T>(ids:string[], read:(part:string[])=>PromiseLike<{data:T[]|null;error?:{message:string}|null}>) {
  const keys=[...new Set(ids)],rows:T[]=[];
  for(let i=0;i<keys.length;i+=75){
    const {data,error}=await read(keys.slice(i,i+75));
    if(error||!Array.isArray(data))return {data:null,error:error??{message:"REFERENCE_READ_INCOMPLETE"}};
    rows.push(...data);
  }
  return {data:rows,error:null};
}

/** The daily claim and message stay scoped to a single recipient. */
export async function independentRecipients<T>(groups:Map<string,T>, work:(owner:string,items:T)=>Promise<void>, serial=false) {
  const queue=groups.entries();
  const run=async()=>{
    for(const [owner,items] of queue)await work(owner,items);
  };
  // Each owner has its own error handling. Preview order remains deterministic.
  await Promise.all(Array.from({length:Math.min(groups.size,serial?1:3)},run));
}

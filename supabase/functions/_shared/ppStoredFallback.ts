/** Read-only verification with a comparison receipt for pre-migration
 * deployments. Never verifies a positive baseline without the transactional
 * database routine. No provider traffic or source-row edits. */
const digest = async (value:string) => Array.from(new Uint8Array(
  await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))
), v=>v.toString(16).padStart(2,"0")).join("");
const lines = (values:string[])=>digest(values.sort().join("\n"));
const day = (v:string|null)=>v==null ? "-" : new Date(v).toISOString().slice(0,10);
const native = (r:any)=>r.article||r.state_article||r.nested_article||
  (/^(estado|individual):[0-9]+:/.test(r.source_key??"") ? r.source_key.split(":")[1] : null);

export async function localPPInventory(input:any[],rad:string) {
  const grouped=new Map<string,any[]>(), roles:string[]=[];
  for(const r of input){
    const article=native(r);
    const role=r.tipo_publicacion==="Estado Electrónico"?"E":r.tipo_publicacion==="Providencia"?"A":null;
    const portal=day(r.published_at), sha=r.nested_sha??r.sha;
    if(article && role && portal!=="-" && r.pdf_url!=null)
      roles.push([article,role,portal,day(r.fecha_fijacion),day(r.fecha_providencia),await digest(r.pdf_url)].join("|"));
    const entries=grouped.get(article)??[];
    entries.push({role,portal,sha,local:r.source==="publicaciones" && r.is_canonical===true &&
      r.source_radicado===rad && r.hash_fingerprint!=null && role && r.pdf_url!=null});
    grouped.set(article,entries);
  }
  const ids:string[]=[],dates:string[]=[],versions:string[]=[];
  let unresolved=0;
  for(const [id,items] of grouped){
    const portals=items.map(x=>x.portal).filter(x=>x!=="-").sort();
    const hashes=items.map(x=>x.sha).filter(x=>x!=null).sort();
    if(!/^[1-9][0-9]{0,17}$/.test(id)||items.length!==2||items.some(x=>!x.local)||
      items[0].role===items[1].role||portals.length!==2||portals[0]!==portals[1]||
      hashes.length!==2||hashes[0]!==hashes[1]||!/^[0-9a-f]{64}$/.test(hashes[0]))unresolved++;
    if(!id)continue;
    ids.push(id);
    if(portals.length)dates.push([id,portals[0]].join("|"));
    if(portals.length && hashes.length)versions.push([id,portals[0],hashes[0]].join("|"));
  }
  return {total:grouped.size,copies:input.length,unresolved,ids:await lines(ids),dates:await lines(dates),
    versions:await lines(versions),roles:await lines(roles)};
}

export function judgePPInventory(p:any,l:any,cursor:string,archived:boolean) {
  if(cursor!==p.head)return "DELTA_PENDING";
  if(!p.total&&!p.states&&!l.copies&&!archived&&p.head==="0"&&p.ids===l.ids&&p.roles===l.roles)return "EMPTY_BOTH";
  if(!p.total||!p.states)return "INCOMPLETE_INVENTORY";
  if(p.held||p.unknown||p.total!==p.unique)return "ATTRIBUTION_PENDING";
  if(p.ids!==l.ids||p.total!==l.total)return "ARTICLE_DIFFERENCE";
  if(p.undated||p.dates!==l.dates)return "DATE_PENDING";
  if(p.unbound||l.unresolved||p.versions!==l.versions||p.roles!==l.roles)return "DOCUMENT_PENDING";
  return "MATCH_REQUIRES_LOCK";
}

const canonical=(x:any):string=>x!==null&&typeof x==="object"?
  JSON.stringify(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):JSON.stringify(x);
const fields="source,is_canonical,source_radicado,pdf_url,hash_fingerprint,tipo_publicacion,published_at,"+
  "fecha_fijacion,fecha_providencia,is_archived,article:raw_data->>article_id,state_article:raw_data->estado->>article_id,"+
  "nested_article:raw_data->raw_data->estado->>article_id,source_key:raw_data->>key,"+
  "nested_sha:raw_data->raw_data->>sha256_auto,sha:raw_data->>sha256_auto";

export async function compareWithoutRoutine(db:any,w:{id:string;organization_id:string;radicado:string},proof:any) {
  const source="publicaciones", org=w.organization_id, key="pp_comparison_v1:"+w.id;
  const cursor="pp_delta_v1:"+w.id, marker="delta_scope_v1:"+w.id+":"+source;
  const [active,enrollment,local,state]=await Promise.all([
    db.from("v_monitored_work_items").select("owner_id,workflow_type").eq("organization_id",org).eq("id",w.id)
      .eq("radicado",w.radicado).eq("lifecycle_state","ACTIVE").eq("scraping_enabled",true).maybeSingle(),
    db.from("work_item_provider_enrollment").select("id,updated_at,created_at").eq("organization_id",org)
      .eq("work_item_id",w.id).eq("provider_key",source).eq("scope","PUBS").eq("enabled",true).maybeSingle(),
    db.from("work_item_publicaciones").select(fields,{count:"exact"}).eq("organization_id",org).eq("work_item_id",w.id)
      .or("source.eq.publicaciones,sources.cs.{publicaciones}").limit(500),
    db.from("cron_state").select("key,value,updated_at").in("key",[key,cursor,marker]),
  ]);
  if(active.error||!active.data?.owner_id||!["CGP","EJECUTIVO","LABORAL","PENAL_906","TUTELA"].includes(active.data.workflow_type)
    ||enrollment.error||!enrollment.data?.id||local.error||!Array.isArray(local.data)||local.count!==local.data.length
    ||state.error||!Array.isArray(state.data))return null;
  const row=(k:string)=>state.data.find((x:any)=>x.key===k);
  const c=row(cursor)?.value,v=row(marker)?.value,prior=row(key),e=enrollment.data;
  if(!c||!v||c.work_item_id!==w.id||c.source_radicado!==w.radicado||typeof c.revision!=="string"||
      !/^(0|[1-9][0-9]{0,18})$/.test(c.revision)||v.verified!==false||v.revision!=="0"||
      [c,v].some(x=>x.organization_id!==org||x.radicado!==w.radicado||x.source!==source))return null;
  const rows=local.data.filter((r:any)=>r.is_archived!==true);
  const facts=await localPPInventory(rows,w.radicado);
  const result=judgePPInventory(proof,facts,c.revision,rows.length!==local.data.length);
  const value={version:1,organization_id:org,owner:active.data.owner_id,enrollment:e.id,
    enrolled_at:e.updated_at??e.created_at,key:proof.key,cursor:c.revision,result,origin:proof,local:facts};
  if(prior && (prior.value?.organization_id!==org||prior.value?.owner!==value.owner||!prior.updated_at))return null;
  if(!prior||canonical(prior.value)!==canonical(value)){
    try{
      const save=prior?db.from("cron_state").update({value}).eq("key",key).eq("updated_at",prior.updated_at):
        db.from("cron_state").insert({key,value});
      const {error,data}=await save.select("key").maybeSingle();
      if(error||data?.key!==key)throw Error("missing confirmation");
    }catch{throw Error("DELTA_INVENTORY_COMMIT_UNKNOWN")}
  }
  return {verified:false,current:false,head_matches:c.revision===proof.head,cursor:c.revision,result};
}

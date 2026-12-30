import { type DeltaPage } from "./deltaClient.ts";
import { fetchStoredSamaiPage } from "./samaiStoredActPages.ts";
import { compareOrigins, extractActOrigin, originFromRow, sameStoredEvidence } from "./actOriginIdentity.ts";

// Keep this recovery bounded. Larger inventories need the ordinary durable batch
// route. Neither a changed timestamp nor an unchanged count is evidence of identity.
const MAX_ROWS = 50;
type Matter = { id: string; organization_id: string; radicado: string };
type Local = {
  id: string; hash_fingerprint: string; source_radicado: string; recurso_consecutivo: string;
  act_date: string; fecha_registro_source: string; description: string; updated_at: string;
  indice: string | null; origen_indice: string; source_act_id: string | null;
  actuacion: string; anotacion: string | null; origen_solicitud: string | null; origen_radicada_en: string | null;
};
type LocalQuery = {
  eq(field:string,value:string|boolean): LocalQuery;
  order(field:string,options:{ascending:boolean}): LocalQuery;
  limit(n:number): PromiseLike<{data:Local[]|null;error:unknown;count:number|null}>;
};
type Client = {from(table:"work_item_acts"):{select(fields:string,options:{count:"exact"}):LocalQuery}};
type Evidence = { row: Local; native: string };
export type SamaiRecheck = Map<string, Evidence>;
const projection = "id,hash_fingerprint,source_radicado,recurso_consecutivo,act_date,fecha_registro_source,description,updated_at," +
  ["indice","origen_indice","source_act_id","actuacion","anotacion","origen_solicitud","origen_radicada_en"]
    .map(k => k + ":raw_data->>" + k).join(",");
const trim = (v:unknown) => typeof v === "string" ? v.trim() : "";
const index = (v:unknown) => String(v ?? "").replace(/^0+(?=\d)/, "");
const date = (v:unknown) => {
  const text = trim(v);
  const day = text.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(text) && Number.isFinite(Date.parse(text)) &&
    new Date(day+"T00:00:00Z").toISOString().slice(0,10) === day ? day : null;
};

// The projection never transfers stored document histories or changes a row.
async function local(db:Client, w:Matter, n:number, signature:string) {
  const { data, count, error } = await db.from("work_item_acts").select(projection, { count: "exact" })
    .eq("work_item_id", w.id).eq("organization_id", w.organization_id)
    .eq("source","samai").eq("is_archived",false)
    .order("updated_at",{ascending:false}).order("id",{ascending:false}).limit(n+1);
  if(error || count!==n || !Array.isArray(data) || data.length!==n ||
    signature!==n+"/"+data[0].id+"/"+Date.parse(data[0].updated_at)) return null;
  const rows = new Map<string,Local>();
  const fps = new Set<string>(), ids = new Set<string>();
  for (const r of data) {
    const i = index(r.origen_indice);
    if(!/^[1-9]\d{0,29}$/.test(i) || (r.indice!=null && index(r.indice)!==i) ||
      rows.has(i) || !r.id || ids.has(r.id) || !r.hash_fingerprint || fps.has(r.hash_fingerprint) ||
      r.source_radicado!==w.radicado || r.recurso_consecutivo!==w.radicado.slice(-2) ||
      !trim(r.actuacion) || !r.act_date || !r.fecha_registro_source || !Number.isFinite(Date.parse(r.updated_at))) return null;
    rows.set(i,r); ids.add(r.id); fps.add(r.hash_fingerprint);
  }
  return rows;
}

function matches(r:Local, a:Record<string,unknown>) {
  const title=trim(a["Actuación"]), note=trim(a["Docum. a notif."]);
  const stored={description:r.description,raw_data:{...r}};
  return (!r.source_act_id || r.source_act_id===a.source_act_id) &&
    r.act_date===date(a.fecha_providencia_iso) && r.act_date===date(a["Fecha Providencia"]) &&
    r.fecha_registro_source===date(a.fecha_registro) &&
    trim(r.actuacion)===title && trim(r.anotacion)===note &&
    compareOrigins(originFromRow(stored),extractActOrigin({indice:index(a.indice),anotacion:note}))==="equivalent" &&
    sameStoredEvidence(stored,title+(note?" - "+note:""),true);
}

// Recovery is only for a verified CPACA cursor with real changes waiting.
// Compare every live row against the same certified read-only snapshot. This
// authorizes normal delivery of the pending page, never a synthetic success.
export async function recheckStoredSamai(db:Client,w:Matter,prior:string,current:string,page:DeltaPage):Promise<SamaiRecheck|null> {
  const [nText, previous, stamp] = prior.split("/");
  const n=Number(nText), run=page.proof?.run, observed=page.proof?.observed;
  if(!/^[1-9]\d*\/[^/]+\/\d+$/.test(prior) || n>MAX_ROWS || !current.startsWith(nText+"/") ||
      !run || !/^[1-9]\d*$/.test(run) || !observed || !page.proof?.complete ||
      !page.changes.length || !page.records?.length || page.source!=="samai" || page.radicado!==w.radicado ||
      page.changes.some(c=>c.op!=="UPSERT")) return null;
  const rows=await local(db,w,n,current);
  if(!rows || ![...rows.values()].some(r=>r.id===previous && Date.parse(r.updated_at)>=Number(stamp))) return null;
  const result:SamaiRecheck=new Map(), versions=new Map<string,string>();
  const start=Date.now();
  let snapshot:string|undefined, cursor:string|null=null, inventory:string|undefined;
  for(let p=0;p<Math.ceil(n/10);p++){
    if(Date.now()-start>30_000)return null;
    const part=await fetchStoredSamaiPage({radicado:w.radicado,page:p,count:n,snapshot,observed,sourceRun:run},cursor);
    snapshot=part.snapshot_id; cursor=part.next_cursor;
    const identity=JSON.stringify(part.inventory.map(r=>[r.source_act_id,r.row_version]));
    if(p && inventory!==identity)return null;
    inventory=identity;
    for(const [j,a] of part.actuaciones.entries()){
      const ref=part.inventory[part.offset+j], key=index(a.indice), r=rows.get(key);
      if(!r || result.has(key) || versions.has(ref.source_act_id) ||
        a.fuente!=="expediente" || a.categoria!=="ACTUACION" || a.radicado!==w.radicado ||
        !/^[1-9]\d*$/.test(String(a.id)) || ref.source_act_id!=="samai_actuaciones:"+a.id ||
        a.source_act_id!==ref.source_act_id || a.source_row_version!==ref.row_version || !matches(r,a))return null;
      versions.set(ref.source_act_id,ref.row_version);
      result.set(key,{row:r,native:ref.source_act_id});
    }
  }
  if(cursor!==null || result.size!==n)return null;
  for(const change of page.records){
    const a=change.act as Record<string,unknown>, native="samai_actuaciones:"+change.ref;
    const entry=result.get(index(a?.indice));
    if(!entry || a.radicado!==w.radicado || a.source_act_id!==native || entry.native!==native ||
        versions.get(native)!==a.source_row_version || !matches(entry.row,a))return null;
  }
  return result;
}

// Re-read the projection after enrichment. A change to an uninvolved row,
// re-keying, a moved instance or an unexpected insert cannot be acknowledged.
export async function confirmRecheck(db:Client,w:Matter,proof:SamaiRecheck,signature:string,ids:string[]) {
  const rows=await local(db,w,proof.size,signature);
  if(!rows)return false;
  const touched=new Set(ids);
  for(const [i,{row:before,native}] of proof){
    const r=rows.get(i);
    if(!r || r.id!==before.id || r.hash_fingerprint!==before.hash_fingerprint ||
      r.act_date!==before.act_date || r.fecha_registro_source!==before.fecha_registro_source ||
      r.description!==before.description || r.actuacion!==before.actuacion || r.anotacion!==before.anotacion ||
      r.origen_solicitud!==before.origen_solicitud || r.origen_radicada_en!==before.origen_radicada_en ||
      (r.source_act_id!=null && r.source_act_id!==native) || (before.source_act_id && !r.source_act_id) ||
      (r.updated_at!==before.updated_at && !touched.has(r.id)))return false;
  }
  return true;
}

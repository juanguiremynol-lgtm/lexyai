// A scan hint can move ahead of delivery. Only the original ordered delivery
// path can acknowledge a revision. Neither this hint nor a matching local
// version is evidence of persistence, a verified inventory or daily coverage.
type Scope = { id: string; organization_id: string; radicado: string };
type Review = {
  work_item_id:string; organization_id:string; source:"publicaciones"; radicado:string;
  anchor:string; through:string; retry:boolean; held:number; stamp:string;
};
const revision = (x:unknown): x is string => typeof x==="string" && /^(0|[1-9][0-9]{0,18})$/.test(x);

export function reviewHint(v:Review|undefined,w:Scope,anchor:string): Review|null {
  if(!v || v.work_item_id!==w.id || v.organization_id!==w.organization_id ||
     v.source!=="publicaciones" || v.radicado!==w.radicado || !revision(anchor) ||
     v.anchor!==anchor || !revision(v.through) || BigInt(v.through)<=BigInt(anchor) ||
     !Number.isSafeInteger(v.held) || v.held<1 || typeof v.retry!=="boolean" ||
     typeof v.stamp!=="string" || !v.stamp) return null;
  return v;
}

// A version change triggers bounded re-evaluation of the oldest pending page.
// This reads one row per table, never the historical documents or their URLs.
async function localStamp(db:any,w:Scope) {
  const latest=async(table:string)=>{
    const r=await db.from(table).select("id,updated_at",{count:"exact"})
      .eq("organization_id",w.organization_id).eq("work_item_id",w.id)
      .order("updated_at",{ascending:false}).order("id",{ascending:false}).limit(1);
    if(r.error || !Number.isSafeInteger(r.count) || r.count<0 || !Array.isArray(r.data) ||
       r.data.length!==Math.min(1,r.count) || (r.count && (!r.data[0].id || !r.data[0].updated_at)))
      throw Error("DELTA_REVIEW_VERSION_UNAVAILABLE");
    return [r.count,r.data[0]?.id,r.data[0]?.updated_at];
  };
  const [scope,pubs,files]=await Promise.all([
    db.from("judicial_inventory_v1").select("owner_id,enrollment_id,enrolled_at,marker_at,baseline")
      .eq("organization_id",w.organization_id).eq("work_item_id",w.id).eq("source","publicaciones").maybeSingle(),
    latest("work_item_publicaciones"),latest("estado_attachment_queue"),
  ]);
  const s=scope.data;
  if(scope.error || s?.baseline!=="PENDING" || !s.owner_id || !s.enrollment_id || !s.enrolled_at || !s.marker_at)
    throw Error("DELTA_REVIEW_SCOPE_UNAVAILABLE");
  return JSON.stringify([s.owner_id,s.enrollment_id,s.enrolled_at,s.marker_at,pubs,files]);
}

export async function reviewScan(db:any,w:Scope,anchor:string) {
  const key="pp_review_scan_v1:"+w.id;
  const {data,error}=await db.from("cron_state").select("value,updated_at").eq("key",key).maybeSingle();
  if(error || (data && !data.updated_at))throw Error("DELTA_REVIEW_READ");
  // A stale hint may not be used to resume in another enrollment or matter.
  if(data && (data.value?.work_item_id!==w.id || data.value?.organization_id!==w.organization_id ||
    data.value?.source!=="publicaciones" || data.value?.radicado!==w.radicado))return null;
  let old=reviewHint(data?.value,w,anchor);
  let stamp:string|undefined;
  async function prepare(){
    stamp=await localStamp(db,w);
    if(old){
      const identity=(s:string)=>{
        try { const fields=JSON.parse(s);return Array.isArray(fields) ? JSON.stringify(fields.slice(0,4)) : null; }
        catch { return null; }
      };
      if(identity(old.stamp)!==identity(stamp))old=null;
      else if(old.stamp===stamp && !old.retry)return "unchanged";
    }
    return "review";
  }
  async function remember(next:string,held:number,forward:boolean,retry:boolean) {
    if(!stamp || !revision(next) || BigInt(next)<=BigInt(anchor) || (forward && !old))
      throw Error("DELTA_REVIEW_SCOPE_UNAVAILABLE");
    const value:Review={work_item_id:w.id,organization_id:w.organization_id,source:"publicaciones",
      radicado:w.radicado,anchor,through:old && BigInt(old.through)>BigInt(next)?old.through:next,
      retry:retry||forward,held:forward?old!.held:held,stamp};
    if(!reviewHint(value,w,anchor))throw Error("DELTA_REVIEW_SCOPE_UNAVAILABLE");
    if(old && old.stamp===value.stamp && old.retry===value.retry &&
       old.held===value.held && old.through===value.through)return;
    const row={value,updated_at:new Date().toISOString()};
    const write=data?db.from("cron_state").update(row).eq("key",key).eq("updated_at",data.updated_at):
      db.from("cron_state").insert({...row,key});
    const saved=await write.select("key").maybeSingle();
    if(saved.error || saved.data?.key!==key)throw Error("DELTA_REVIEW_WRITE_UNCERTAIN");
  }
  return {get old(){return old;},prepare,remember};
}

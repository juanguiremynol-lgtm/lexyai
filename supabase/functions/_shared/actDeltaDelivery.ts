import {observedTodayInBogota} from './samaiStoredBatches.ts';
import {confirmRecheck} from './samaiStoredBaseline.ts';
import {deltaStatus,deltaSignature} from './deltaGate.ts';
import {normalizeCpnuActuaciones} from './providerAdapters/cpnuAdapter.ts';
import {normalizeSamaiActuaciones} from './providerAdapters/samaiAdapter.ts';
import {toOrchestratorResult} from './providerAdapters/bridge.ts';
import {extractActOrigin,originFromRow, sameStoredEvidence} from './actOriginIdentity.ts';
import {ACT_IDENTITY_SELECT_COLUMNS} from './actBatchState.ts';
type Matter={id:string,organization_id:string,radicado:string};
const clean=(s:unknown)=>String(s??'').trim().replace(/^0+(?=\d)/,'');
export async function actChanges(db:any,w:Matter,source:'cpnu'|'samai',day:string,allowRecheck=false){
  const d=await deltaStatus(db,w,source,day,true,allowRecheck);
  if(!d)return null;
  const records=d.page.records??[];
  const rows=records.map(r=>{
    const a=r.act as Record<string,unknown>;
    if(!a || (source==='cpnu'?
      clean(a._idProceso)+'/'+(clean(a.consActuacion)||clean(a.idRegActuacion))!==r.ref:
      (a.source_act_id!=='samai_actuaciones:'+r.ref||a.radicado!==w.radicado)))throw Error('DELTA_WRONG_ID');
    return a;
  });
  const normalized=source==='cpnu'?normalizeCpnuActuaciones(rows,w.radicado,'',{workItemId:w.id}):
    normalizeSamaiActuaciones(rows,{workItemId:w.id});
  const {actuaciones}=toOrchestratorResult({actuaciones:normalized,provider:source,status:'SUCCESS'} as any);
  if(actuaciones.length!==rows.length||actuaciones.some(a=>a.indice_posicional||!/^\d{1,30}$/.test(String(a.indice))||
      !/^\d{4}-\d\d-\d\d$/.test(a.fecha)||!a.actuacion?.trim()))throw Error('DELTA_INVALID_ACT');
  return {...d,source,actuaciones};
}
export type ActChanges=NonNullable<Awaited<ReturnType<typeof actChanges>>>;

/** Canonical identity candidates for the changed native IDs and their possible
 * semantic twins only. A changed date must not create a second copy. */
export async function readCandidates(db:any,w:Matter,d:ActChanges){
  const days=[...new Set(d.actuaciones.map(a=>a.fecha))].join(',');
  const ids=[...new Set(d.actuaciones.flatMap(a=>[String(a.indice),clean(a.indice),clean(a.indice).padStart(5,'0')]))].join(',');
  const filters=['act_date.in.('+days+')','raw_data->>indice.in.('+ids+')','raw_data->>origen_indice.in.('+ids+')'];
  if(d.source==='samai')filters.push('raw_data->>source_act_id.in.('+d.page.records!.map(r=>'samai_actuaciones:'+r.ref).join(',')+')');
  const {data,error}=await db.from('sync_act_identity_candidates_20261108').select(ACT_IDENTITY_SELECT_COLUMNS)
    .eq('work_item_id',w.id).eq('is_archived',false).or(filters.join(',')).limit(201);
  if(error||!Array.isArray(data)||data.length>=201)throw Error('DELTA_IDENTITY_INCOMPLETE');
  return data;
}
export function sameNative(row:any,act:any,source:string){
  if(row.source!==source)return false;
  const raw=row.raw_data??{};
  if(source==='samai'&&raw.source_act_id&&raw.source_act_id===act.raw_data?.source_act_id)return true;
  return originFromRow(row).indice===clean(act.indice);
}
const text=(s:unknown)=>String(s??'').trim();
const caption=(t:string,n:string)=>t+(n?' - '+n:'');
const proc=(r:any)=>clean(r.raw_data?._idProceso??r.raw_data?.idProceso);
export function sameContent(row:any,act:any,source:string,peers:any[]=[]){
  if(!sameNative(row,act,source)||row.act_date!==act.fecha||
    (row.fecha_registro_source||null)!==(act.fecha_registro||null))return false;
  const raw=row.raw_data??{};
  const title=text(act.actuacion), note=text(act.anotacion);
  if(source==='cpnu'){
    const process=clean(act.raw_data?._idProceso);
    if(!process||proc(row)!==process||!title)return false;
    const storedTitle=text(raw.actuacion), storedNote=text(raw.anotacion);
    if(storedNote && storedNote!==note)return false;
    if(storedTitle && storedTitle.toLowerCase()!==title.toLowerCase())return false;
    if(sameStoredEvidence(row,caption(title,note),true))return true;
    if(!storedTitle||storedNote!==note)return false;
    const canonical=caption(storedTitle,note);
    if(sameStoredEvidence(row,canonical,true))return true;
    // A legacy consolidation sometimes copied a sibling's immutable caption.
    // The canonical summary and full native fields must independently agree.
    // Require a unique, separate owner for that caption in the same process.
    if(!note||text(row.event_summary)!==canonical||clean(raw.origen_indice)!==clean(act.indice)||
      clean(raw.indice)!==clean(act.indice)||!row.hash_fingerprint)return false;
    return peers.filter(p=>p.id!==row.id&&p.source==='cpnu'&&proc(p)===process&&p.act_date===row.act_date&&
      (p.fecha_registro_source===row.fecha_registro_source || p.confirmedInPage===true)&&
      p.hash_fingerprint&&p.hash_fingerprint!==row.hash_fingerprint&&
      clean(p.raw_data?.indice)&&clean(p.raw_data.indice)!==clean(act.indice)&&
      clean(p.raw_data.origen_indice)===clean(p.raw_data.indice)&&text(p.raw_data.actuacion)===storedTitle&&
      text(p.raw_data.anotacion)&&text(p.raw_data.anotacion)!==note&&
      p.description===row.description&&p.description===caption(storedTitle,text(p.raw_data.anotacion))).length===1;
  }
  if(source==='samai'&&row.raw_data?.source_act_id&&row.raw_data.source_act_id!==act.raw_data?.source_act_id)return false;
  if(source==='samai'&&conflictingFiling(row,act))return false;
  return sameStoredEvidence(row,act.actuacion+(act.anotacion?' - '+act.anotacion:''),true);
}

// A matching immutable description alone used to mask another filing in raw_data.
export function conflictingFiling(row:any,act:any){
  const ids=[originFromRow(row).solicitud,text(row.raw_data?.origen_solicitud),
    extractActOrigin({anotacion:row.raw_data?.anotacion}).solicitud,
    extractActOrigin({anotacion:act.anotacion}).solicitud].filter(Boolean);
  return new Set(ids).size>1;
}
export async function acknowledgeChanges(db:any,w:Matter,d:ActChanges,refs:{id:string,fingerprint:string}[]){
  const ids=refs.map(r=>r.id);
  if(!ids.length||new Set(ids).size!==ids.length||ids.length!==d.actuaciones.length)return false;
  const {data,error}=await db.from('sync_act_identity_candidates_20261108').select(ACT_IDENTITY_SELECT_COLUMNS)
    .eq('work_item_id',w.id).eq('is_archived',false).in('id',ids);
  if(error||!Array.isArray(data)||data.length!==ids.length)return false;
  const exceptions=[];
  for(const [i,r] of refs.entries()){
    const row=data.find(row=>row.id===r.id);
    if(!row||!r.fingerprint||row.hash_fingerprint!==r.fingerprint)return false;
    if(!sameContent(row,d.actuaciones[i],d.source))exceptions.push({row,act:d.actuaciones[i]});
  }
  if(exceptions.length){
    if(d.source!=='cpnu')return false;
    const days=[...new Set(exceptions.map(e=>e.row.act_date))];
    // Only the affected dates, without documents or full provider payloads.
    const extra=await db.from('work_item_acts').select('id,source,act_date,fecha_registro_source,hash_fingerprint,description,event_summary,indice:raw_data->>indice,origin:raw_data->>origen_indice,proc:raw_data->>_idProceso,title:raw_data->>actuacion,note:raw_data->>anotacion')
      .eq('work_item_id',w.id).eq('organization_id',w.organization_id).eq('source','cpnu')
      .eq('is_archived',false).in('act_date',days).limit(201);
    if(extra.error||!Array.isArray(extra.data)||extra.data.length>=201)return false;
    const peers=extra.data.map((p:any)=>{
      const peer={...p,raw_data:{indice:p.indice,origen_indice:p.origin,
        _idProceso:p.proc,actuacion:p.title,anotacion:p.note}};
      // Two filings on one day may be registered on different days. Accept
      // that only if this page also verifies the sibling's own native dates.
      const i=refs.findIndex(r=>r.id===p.id&&r.fingerprint===p.hash_fingerprint);
      return {...peer,confirmedInPage:i>=0 && sameContent(peer,d.actuaciones[i],'cpnu')};
    });
    for(const {row,act} of exceptions){
      const fresh=peers.find((p:any)=>p.id===row.id&&p.hash_fingerprint===row.hash_fingerprint);
      if(!fresh||!sameContent(fresh,act,d.source,peers))return false;
    }
  }
  const signature=await deltaSignature(db,w,d.source);
  if(!signature||signature==='0/cpnu/empty')return false;
  if(d.rechecked && !await confirmRecheck(db,w,d.rechecked,signature,ids))return false;
  const {data:saved,error:failure}=await db.from('cron_state').update({value:{...d.prior,revision:d.page.next,
    signature,observed:d.observed,run:d.run},updated_at:new Date().toISOString()})
    .eq('key','delta_verified_v1:'+w.id+':'+d.source).eq('value->>organization_id',w.organization_id)
    .eq('value->>radicado',w.radicado).eq('value->>revision',d.page.after).eq('value->>signature',d.prior.signature)
    .select('key').maybeSingle();
  return !!saved?.key&&!failure;
}


export function storedTutelaCpnuMatch(row:{hash_fingerprint?:string|null},act:Record<string,unknown>,rad:string){
  return !!row.hash_fingerprint && /^\d{23}$/.test(rad) &&
    (act.raw_data as Record<string, unknown> | undefined)?.llaveProceso===rad && sameContent(row,act,'cpnu');
}

// A stored CPNU replay of a dual-source tutela cannot close its SAMAI scope.
// Only pass refs confirmed by sameContent at the actual read-back points.
export function storedTutelaCpnuReceipt(input:{
  trace:string; observed?:string; complete?:boolean; count:number;
  attempts:{provider:string;status:string;actuacionesCount?:number}[];
  refs:{id:string;fingerprint:string}[];
}){
  const {trace,observed,complete,count,attempts,refs}=input;
  if(!trace||complete!==true||!observedTodayInBogota(observed)||attempts.length!==1||
    attempts[0].provider!=='cpnu'||attempts[0].status!=='success'||attempts[0].actuacionesCount!==count||
    refs.length!==count||refs.some(r=>!r.id||!r.fingerprint)||
    new Set(refs.map(r=>r.id)).size!==count||new Set(refs.map(r=>r.fingerprint)).size!==count)return null;
  return {trace_id:trace,source_observed_at:observed,source_only:'cpnu',aggregate_scope_complete:false,
    source_query_attempted:false,source_complete:true,persistencia_completa:true,
    commit_uncertain:false,persistence_uncertain:false,verified_rows:count};
}

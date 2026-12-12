import {deltaStatus,deltaSignature} from './deltaGate.ts';
import {normalizeCpnuActuaciones} from './providerAdapters/cpnuAdapter.ts';
import {normalizeSamaiActuaciones} from './providerAdapters/samaiAdapter.ts';
import {toOrchestratorResult} from './providerAdapters/bridge.ts';
import {originFromRow, sameStoredEvidence} from './actOriginIdentity.ts';
import {ACT_IDENTITY_SELECT_COLUMNS} from './actBatchState.ts';
type Matter={id:string,organization_id:string,radicado:string};
const clean=(s:unknown)=>String(s??'').trim().replace(/^0+(?=\d)/,'');
export async function actChanges(db:any,w:Matter,source:'cpnu'|'samai',day:string){
  const d=await deltaStatus(db,w,source,day,true);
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
export function sameContent(row:any,act:any,source:string){
  if(!sameNative(row,act,source)||row.act_date!==act.fecha||
    (row.fecha_registro_source||null)!==(act.fecha_registro||null))return false;
  if(source==='cpnu' && clean(row.raw_data?._idProceso??row.raw_data?.idProceso)!==clean(act.raw_data?._idProceso))return false;
  if(source==='samai'&&row.raw_data?.source_act_id&&row.raw_data.source_act_id!==act.raw_data?.source_act_id)return false;
  return sameStoredEvidence(row,act.actuacion+(act.anotacion?' - '+act.anotacion:''),true);
}
export async function acknowledgeChanges(db:any,w:Matter,d:ActChanges,refs:{id:string,fingerprint:string}[]){
  const ids=refs.map(r=>r.id);
  if(!ids.length||new Set(ids).size!==ids.length||ids.length!==d.actuaciones.length)return false;
  const {data,error}=await db.from('sync_act_identity_candidates_20261108').select(ACT_IDENTITY_SELECT_COLUMNS)
    .eq('work_item_id',w.id).eq('is_archived',false).in('id',ids);
  if(error||!Array.isArray(data)||data.length!==ids.length||!refs.every((r,i)=>data.some(row=>
    row.id===r.id&&r.fingerprint&&row.hash_fingerprint===r.fingerprint&&sameContent(row,d.actuaciones[i],d.source))))return false;
  const signature=await deltaSignature(db,w,d.source);
  if(!signature)return false;
  const {data:saved,error:failure}=await db.from('cron_state').update({value:{...d.prior,revision:d.page.next,
    signature,observed:d.observed,run:d.run},updated_at:new Date().toISOString()})
    .eq('key','delta_verified_v1:'+w.id+':'+d.source).eq('value->>organization_id',w.organization_id)
    .eq('value->>radicado',w.radicado).eq('value->>revision',d.page.after).eq('value->>signature',d.prior.signature)
    .select('key').maybeSingle();
  return !!saved?.key&&!failure;
}

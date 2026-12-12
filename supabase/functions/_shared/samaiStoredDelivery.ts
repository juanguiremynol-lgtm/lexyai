/** A delivery receipt proves only individual active rows. It is never a daily
 * source certificate, a historical batch receipt, or a reason to advance a
 * synchronization timestamp. The certified source and transport may differ. */
import { compareOrigins, extractActOrigin, originFromRow, sameStoredEvidence, type CandidateRow, type IdentityDecision } from './actOriginIdentity.ts';
import { readSamaiDeliveryRows } from './samaiStoredActPages.ts';
import { samaiBatchPrefix, SAMAI_BATCH_SIZE, type SamaiBatchRequest } from './samaiStoredBatches.ts';

type Request = Extract<SamaiBatchRequest,{mode:'recover'}>;
type Native = {source_act_id:string; row_version:string};
type DeliveryManifest = {
  organization:string; radicado:string; run:string; observed:string; prepared_at:string;
  snapshot_id:string; source_run_id:string; expected:number; pages:number;
  inventory:Native[]; cycle_token:string; source_complete:boolean;
  finalization?:{result?:unknown};
};
type Identity = {id:string; organization_id:string; owner_id:string; radicado:string};
type ReceiptRow = {
  source_act_id:string; original_version:string; transport_version?:string;
  index?:string; event?:string; registration?:string; id?:string; fingerprint?:string;
  outcome:string;
};
type Enrollment = {organization_id:string; owner_id:string; channels:{acts?:{token?:string;status?:string}}};
type DeliveryAct = {indice?:string; fecha:string; fecha_registro?:string; actuacion:string; anotacion?:string; raw_data?:unknown};
export type Delivery = {
  key:string; lease:string; value:Record<string,unknown>; observed:string;
  rows:Record<string,unknown>[]; entries:ReceiptRow[];
};

const validDay = (s:unknown):s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;
const bogota = (ms:number) => new Date(ms-5*3600000).toISOString().slice(0,10);
const sameTitle = (a:string,b:string) => a.trim().replace(/\s+/g,' ').toUpperCase() === b.trim().replace(/\s+/g,' ').toUpperCase();

export function deliveryInventory(m:DeliveryManifest, part:DeliveryManifest & {page:number;state:string},
  cycle:Enrollment, w:Identity, r:Request, now=Date.now()) {
  const observed=Date.parse(m?.observed), prepared=Date.parse(m?.prepared_at);
  if (!m || !part || !cycle || !w.owner_id || !w.organization_id || !w.radicado ||
      cycle.owner_id!==w.owner_id || cycle.organization_id!==w.organization_id ||
      !['DONE','FAILED','PARTIAL','PENDING_UPSTREAM'].includes(cycle.channels?.acts?.status??'') ||
      !m.cycle_token || cycle.channels?.acts?.token!==m.cycle_token || m.run!==r.run ||
      m.organization!==w.organization_id || m.radicado!==w.radicado || m.source_complete!==true ||
      !/^[a-f0-9]{64}$/.test(m.snapshot_id) || !/^\d+$/.test(m.source_run_id) ||
      !Number.isFinite(observed) || !Number.isFinite(prepared) || observed>prepared || prepared>now ||
      bogota(observed)!==r.observed_day || r.observed_day>=bogota(now) ||
      !Number.isInteger(m.expected) || m.expected<1 || m.expected>500 ||
      m.pages!==Math.ceil(m.expected/SAMAI_BATCH_SIZE) || r.page>=m.pages ||
      !Array.isArray(m.inventory) || m.inventory.length!==m.expected ||
      new Set(m.inventory.map(ref=>ref?.source_act_id)).size!==m.expected ||
      m.inventory.some(ref=>!/^samai_actuaciones:\d+$/.test(ref?.source_act_id) ||
        typeof ref.row_version!=='string' || !/^\d+$/.test(ref.row_version)) ||
      part.page!==r.page || !['ready','failed','done'].includes(part.state) ||
      (['organization','radicado','run','observed','prepared_at','snapshot_id','source_run_id',
        'expected','pages','cycle_token','source_complete'] as const).some(k=>part[k]!==m[k])) {
    throw new Error('SAMAI_STORED_DELIVERY_MANIFEST_INVALID');
  }
  return m.inventory.slice(r.page*SAMAI_BATCH_SIZE,(r.page+1)*SAMAI_BATCH_SIZE);
}

// Supabase client supplied by the authenticated scheduled handler.
// deno-lint-ignore no-explicit-any
type DB = any;
async function verifiedRefs(db:DB, wi:string, rows:ReceiptRow[]) {
  if (!rows.length || !rows.every(r=>r.id && r.fingerprint && r.index && r.event && r.registration)
      || new Set(rows.map(r=>r.id)).size!==rows.length) return false;
  const {data,error} = await db.from('sync_act_identity_candidates_20261108')
    .select('id,hash_fingerprint,act_date,fecha_registro_source,source,raw_data')
    .eq('work_item_id',wi).eq('is_archived',false).in('id',rows.map(r=>r.id));
  if (error || !Array.isArray(data) || data.length!==rows.length) return false;
  return rows.every(r=>data.some(row=>row.id===r.id && row.source==='samai' &&
    row.hash_fingerprint===r.fingerprint && row.act_date===r.event && row.fecha_registro_source===r.registration &&
    originFromRow(row).indice===r.index && (!row.raw_data?.source_act_id || row.raw_data.source_act_id===r.source_act_id)));
}

export async function beginDelivery(db:DB,w:Identity,r:Request,cycle:Enrollment) {
  const prefix=samaiBatchPrefix(w.id,r.run);
  const key='samai_delivery:'+w.id+':'+r.run+':'+r.page;
  const [m,p,prior,attempt] = await Promise.all([
    db.from('cron_state').select('value').eq('key','samai_replay_active:'+w.id+':'+r.observed_day).maybeSingle(),
    db.from('cron_state').select('value').eq('key',prefix+r.page).maybeSingle(),
    db.from('cron_state').select('value,updated_at').eq('key',key).maybeSingle(),
    db.from('daily_source_attempts').select('organization_id,status,lease_expires_at')
      .eq('work_item_id',w.id).eq('run_date',r.observed_day).eq('source','samai').maybeSingle(),
  ]);
  const manifest=m.data?.value as DeliveryManifest;
  if (m.error || p.error || prior.error || attempt.error || attempt.data?.organization_id!==w.organization_id ||
      attempt.data.status==='CLAIMED' || !manifest || manifest.run!==r.run || manifest.organization!==w.organization_id ||
      manifest.radicado!==w.radicado) throw new Error('SAMAI_STORED_DELIVERY_NOT_AUTHORIZED');
  if (manifest.finalization?.result) return {cached:true as const,code:'SAMAI_STORED_ALREADY_FINALIZED',matched:0};
  const requested=deliveryInventory(manifest,p.data?.value,cycle,w,r);
  const old = prior.data?.value;
  if (prior.data && (!old || old.run!==r.run || old.page!==r.page || old.snapshot_id!==manifest.snapshot_id ||
      old.organization!==w.organization_id || old.observed!==manifest.observed ||
      !['done','partial','running'].includes(old.state))) throw new Error('SAMAI_STORED_DELIVERY_KEY_CONFLICT');
  if (old?.state==='done' && Array.isArray(old.receipt?.entries) && old.receipt.entries.length===requested.length &&
      requested.every((ref,n)=>ref.source_act_id===old.receipt.entries[n]?.source_act_id &&
        ref.row_version===old.receipt.entries[n].original_version) &&
      await verifiedRefs(db,w.id,old.receipt.entries)) {
    return {cached:true as const,code:'SAMAI_STORED_DELIVERY_CONFIRMED',matched:requested.length};
  }
  if (old?.state==='running' && !(Date.parse(prior.data.updated_at)<Date.now()-180000)) {
    throw new Error('SAMAI_STORED_DELIVERY_BUSY');
  }
  const {rows,hashes,transportSnapshot,transportRun}=await readSamaiDeliveryRows(w.radicado,requested);
  const entries=requested.map(ref=>{
    const current=rows.find(row=>row.source_act_id===ref.source_act_id);
    return {source_act_id:ref.source_act_id,original_version:ref.row_version,
      transport_version:current ? String(current.source_row_version) : undefined,
      outcome:current ? 'UNVERIFIED':'MISSING_FROM_STORAGE'};
  });
  const lease=crypto.randomUUID();
  const value = {
    run:r.run, page:r.page, organization:w.organization_id, observed:manifest.observed,
    snapshot_id:manifest.snapshot_id, source_run_id:manifest.source_run_id,
    transport_snapshot_id:transportSnapshot, transport_run_id:transportRun, transport_hashes:hashes,
    state:'running', lease, prior_inserted:old?.receipt?.inserted_total ?? old?.prior_inserted ?? 0,
  };
  const now=new Date().toISOString();
  const write=prior.data
    ? db.from('cron_state').update({value,updated_at:now}).eq('key',key).eq('updated_at',prior.data.updated_at)
      .eq('value->>state',old.state)
    : db.from('cron_state').insert({key,value,updated_at:now});
  const {data,error}=await write.select('key').maybeSingle();
  if (error || data?.key!==key) throw new Error('SAMAI_STORED_DELIVERY_BUSY');
  return {cached:false as const,delivery:{key,lease,value,observed:manifest.observed,rows,entries} as Delivery};
}

/** A changed storage version may corroborate an existing row, never authorize
 * inserting a missing one. Ambiguity does not block other rows on the page. */
export function assessDeliveryRow(delivery:Delivery, act:DeliveryAct, candidates:CandidateRow[],
  decision:IdentityDecision, instance:string) {
  const raw=act.raw_data as Record<string,unknown>;
  const entry=delivery.entries.find(r=>r.source_act_id===raw?.source_act_id);
  if (!entry || !entry.transport_version || entry.transport_version!==raw.source_row_version) {
    throw new Error('SAMAI_STORED_DELIVERY_ROW_MISMATCH');
  }
  const incoming=extractActOrigin(act);
  entry.index=incoming.indice??undefined;
  entry.event=act.fecha;
  entry.registration=act.fecha_registro;
  const blocked=(reason:string)=>{entry.outcome=reason;return {kind:'blocked' as const,entry};};
  if (!entry.index || !/^\d+$/.test(entry.index) || !validDay(entry.event) || !validDay(entry.registration) ||
      !act.actuacion.trim()) return blocked('MISSING_OFFICIAL_FIELDS');
  const possible=candidates.filter(row=>row.source==='samai' && (row.raw_data?.source_act_id===entry.source_act_id ||
    originFromRow(row).indice===entry.index));
  if (possible.length>1) return blocked('AMBIGUOUS_ACTIVE_IDENTITY');
  if (possible.length===1) {
    const row=possible[0], origin=originFromRow(row);
    const [event,,registration,stream]=row.semantic_key?.split('|')??[];
    const title=String(row.raw_data?.actuacion || row.description?.split(' - ')[0] || '');
    if (!row.hash_fingerprint || event!==entry.event || registration!==entry.registration || stream!==instance ||
        origin.indice!==entry.index || compareOrigins(origin,incoming)!=='equivalent' || !sameTitle(title,act.actuacion) ||
        (row.raw_data?.source_act_id && row.raw_data.source_act_id!==entry.source_act_id) ||
        (decision.kind==='match' && decision.row.id!==row.id) ||
        (!row.raw_data?.source_act_id && !sameStoredEvidence(row,act.actuacion+(act.anotacion?' - '+act.anotacion:''),true))) {
      return blocked('ACTIVE_IDENTITY_CONFLICT');
    }
    entry.id=row.id;entry.fingerprint=row.hash_fingerprint;
    entry.outcome=entry.original_version===entry.transport_version ? 'EXISTING_IDENTITY':'EXISTING_IDENTITY_VERSION_CHANGED';
    return {kind:'existing' as const,entry};
  }
  if (decision.kind!=='insert') return blocked('ACTIVE_IDENTITY_CONFLICT');
  if (entry.original_version!==entry.transport_version) return blocked('SOURCE_VERSION_CHANGED');
  return {kind:'insert' as const,entry};
}

export async function finishDelivery(db:DB,wi:string,d:Delivery,inserted:number,trace:string,
  errors:string[],hearingReviews:unknown[]) {
  const confirmed=d.entries.filter(e=>!!e.id);
  const verified=confirmed.length>0 && await verifiedRefs(db,wi,confirmed);
  const complete=verified && confirmed.length===d.entries.length && errors.length===0;
  const code=complete ? 'SAMAI_STORED_DELIVERY_CONFIRMED' : 'SAMAI_STORED_DELIVERY_PARTIAL';
  const receipt={entries:d.entries,trace,inserted,inserted_total:inserted+Number(d.value.prior_inserted??0),
    verified,matched:verified?confirmed.length:0,error_count:errors.length,hearing_reviews:hearingReviews};
  const {data,error}=await db.from('cron_state').update({value:{...d.value,state:complete?'done':'partial',receipt},
    updated_at:new Date().toISOString()}).eq('key',d.key).eq('value->>lease',d.lease)
    .eq('value->>state','running').select('key').maybeSingle();
  if (error || data?.key!==d.key) throw new Error('SAMAI_STORED_DELIVERY_RECEIPT_UNKNOWN');
  return {ok:complete,partial:!complete,code,delivery_only:true,source_complete:false,source_query_attempted:false,
    observed:d.observed,run:d.value.run,page:d.value.page,inserted_count:inserted,verified_count:receipt.matched,
    expected_count:d.entries.length,unresolved_count:d.entries.length-receipt.matched,hearing_review_count:hearingReviews.length};
}

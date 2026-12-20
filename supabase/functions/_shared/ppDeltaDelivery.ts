import { readDelta } from './deltaClient.ts';
import { compareStoredPP } from './ppStoredComparison.ts';
import { planPP } from './ppInventory.ts';
import { reviewScan } from './ppReviewScan.ts';
import { scopedRecoveredRows, verifiedRecoveredPair } from './ppRecoveredPair.ts';
import { pubArticleIdFromRow } from './canonicalPublicacionMapper.ts';

import { persistEstados, refreshAttached, type Matter } from './samaiEstadosDelta.ts';
const endpoint='https://andromeda-read-api-11974381924.us-central1.run.app';
const check=(b:boolean,c:string)=>{if(!b)throw new Error(c);};
const project='id,source,source_radicado,raw_data,hash_fingerprint,tipo_publicacion,title,pdf_url,pdf_available,pdf_storage_path,published_at,fecha_fijacion,fecha_providencia,is_archived,recurso_consecutivo';

// Only changed rows, or an explicit finite set of missing native articles.
// The consumer has no URL, credentials, PDF bytes or dates supplied by the caller.
export async function deliverPPDelta(db:any,w:Matter,day:string,articles?:string[],pendingScope=false){
  const source='publicaciones',key='pp_delta_v1:'+w.id;
  const {data:prior,error}=await db.from('cron_state').select('value,updated_at').eq('key',key).maybeSingle();
  check(!error && (!prior || (prior.value?.organization_id===w.organization_id && prior.value.radicado===w.radicado &&
    typeof prior.value.revision==='string')),'DELTA_SCOPE');
  const after=prior?.value.revision??'0';
  const read=(revision:string|null)=>readDelta(Deno.env.get('ANDROMEDA_BASE_URL')||endpoint,
    Deno.env.get('ANDROMEDA_API_KEY')||'',w.radicado,source,revision,20,articles??'details');
  // An unresolved page must not starve new changes. A scan ahead may deliver
  // new records but cannot advance the ordered cursor or confirm coverage.
  const scan=pendingScope && !articles && prior && typeof db.rpc==='function'
    ? await reviewScan(db,w,after) : null;
  const prepared=!!scan?.old;
  const mode=prepared?await scan!.prepare():'review';
  const hint=scan?.old;
  let page=await read(articles?null:hint?.through??after);
  const forward=!!hint && page.changes.length>0;
  if(hint && !forward && mode!=='unchanged')page=await read(after);
  if(scan && !prepared && page.changes.length)await scan.prepare();
  const records:any[]=page.records??[];
  const ctx={work_item_id:w.id,organization_id:w.organization_id,source_radicado:w.radicado};
  const select=()=>db.from('work_item_publicaciones').select(project).eq('work_item_id',w.id).eq('organization_id',w.organization_id);
  // Preflight rejects collisions within the incoming page before any writes.
  const preflight=planPP(records,[],ctx,day);
  const safe=new Set(preflight.insert.map(r=>pubArticleIdFromRow(r)));
  let inserted=0,known=0,withheld=preflight.withheld,verified=0,queued=0,recovered=0;
  const held = new Set<string>();
  const pending=page.changes.filter(x=>x.op!=='UPSERT').length;
  let retryReview=false;
  for(const record of records){
    const id=String(record.estado?.article_id);
    if(!safe.has(id)){held.add(id);continue;}
    const rows=preflight.insert.filter(r=>pubArticleIdFromRow(r)===id);
    const date=rows[0].published_at!.slice(0,10);
    const sha=String(record.sha256_auto);
    check(/^\d+$/.test(id)&&/^[a-f0-9]{64}$/.test(sha),'DELTA_UNTRUSTED_KEY');
    // Query only possible conflicts. No SELECT of unrelated case history.
    const filter=['raw_data->>article_id.eq.'+id,'raw_data->estado->>article_id.eq.'+id,
      'raw_data->raw_data->estado->>article_id.eq.'+id,'raw_data->raw_data->>sha256_auto.eq.'+sha,
      'raw_data->>sha256_auto.eq.'+sha,'raw_data->>key.like.estado:'+id+':*','raw_data->>key.like.individual:'+id+':*',
      'published_at.is.null','and(published_at.gte.'+date+'T00:00:00Z,published_at.lte.'+date+'T23:59:59.999999Z)'];
    for(const row of rows){
      if(/^[a-zA-Z0-9_-]+$/.test(row.hash_fingerprint))filter.push('hash_fingerprint.eq.'+row.hash_fingerprint);
      if(row.pdf_url)filter.push('pdf_url.eq.'+JSON.stringify(row.pdf_url));
    }
    const lookup=async()=>{
      const result=await select().or(filter.join(',')).limit(101);
      check(!result.error && Array.isArray(result.data)&&result.data.length<101,'DELTA_CANDIDATE_READ');
      return result.data as any[];
    };
    const existing=await lookup();
    const plan=planPP([record],existing,ctx,day);
    if(plan.withheld){held.add(id);withheld++;continue;}
    if(plan.insert.length){
      // Ordinary upsert can overwrite evidence on structural conflict.
      // One transactional insert for both roles, retaining the database uniqueness checks.
      const saved=await db.from('work_item_publicaciones').insert(plan.insert);
      if(saved.error&&saved.error.code!=='23505') throw new Error('DELTA_INSERT_'+(saved.error.code||'UNKNOWN'));
      if(!saved.error)inserted+=plan.insert.length;
    }else known++;
    const readback=plan.insert.length?await lookup():existing;
    check(planPP([record],readback,ctx,day).known===1,'DELTA_PERSISTENCE_UNKNOWN');
    for(const row of readback.filter(x=>pubArticleIdFromRow(x)===id)){
      verified++;
      if(!row.pdf_url || (row.pdf_available===true && row.pdf_storage_path))continue;
      const job=await db.from('estado_attachment_queue').upsert({
        work_item_id:w.id,organization_id:w.organization_id,publicacion_id:row.id,remote_url:row.pdf_url,
        filename:(row.tipo_publicacion==='Providencia'?'providencia-':'estado-')+id+'.pdf',
        status:'pending',attempt_count:0,max_attempts:5,next_retry_at:new Date().toISOString()
      },{onConflict:'publicacion_id,remote_url',ignoreDuplicates:true}).select('id');
      check(!job.error,'DELTA_ATTACHMENT_QUEUE');
      queued+=job.data?.length??0;
    }
  }
  // A native order and its table extract may arrive as two references. Only
  // read back the exact reviewed pair. This path cannot write publications,
  // merge ambiguous references or advance a cursor across an unresolved row.
  for(const id of held){
    const group=records.filter(x=>String(x.estado?.article_id)===id);
    const first=group[0],sha=first?.sha256_auto,date=first?.estado?.fecha_publicacion_portal;
    if(!/^[1-9]\d{0,17}$/.test(id)||!group.length||group.length>2||group.length>withheld||
      !/^[a-f0-9]{64}$/.test(sha)||!/^\d{4}-\d{2}-\d{2}$/.test(date)||
      group.some(x=>x.sha256_auto!==sha)||records.some(x=>String(x.estado?.article_id)!==id&&
        (x.sha256_auto===sha||x.estado?.fecha_publicacion_portal===date)))continue;
    const filter=['raw_data->>article_id.eq.'+id,'raw_data->estado->>article_id.eq.'+id,
      'raw_data->raw_data->estado->>article_id.eq.'+id,'raw_data->raw_data->>sha256_auto.eq.'+sha,
      'raw_data->>sha256_auto.eq.'+sha,'raw_data->>key.like.estado:'+id+':*','raw_data->>key.like.individual:'+id+':*',
      'published_at.is.null','and(published_at.gte.'+date+'T00:00:00Z,published_at.lte.'+date+'T23:59:59.999999Z)'];
    const found=await db.from('work_item_publicaciones').select(project+',organization_id,work_item_id,is_canonical,instancia_grado,provenance,archived_reason')
      .eq('organization_id',w.organization_id).eq('work_item_id',w.id).or(filter.join(',')).limit(11);
    if(found.error||!Array.isArray(found.data)){retryReview=true;continue;}
    if(found.data.length>10)continue;
    const pair=scopedRecoveredRows(group,found.data,ctx);
    if(pair.length!==2||!pair.some((p:any)=>p.provenance?.pp_original_sheet_recovery))continue;
    const receipts=await db.from('estado_attachment_queue')
      .select('id,organization_id,work_item_id,publicacion_id,remote_url,status,storage_path,validation_evidence')
      .eq('organization_id',w.organization_id).eq('work_item_id',w.id).in('publicacion_id',pair.map((p:any)=>p.id)).limit(21);
    if(receipts.error||!Array.isArray(receipts.data)){retryReview=true;continue;}
    if(receipts.data.length>20||
      !verifiedRecoveredPair(group,pair,receipts.data,ctx,day))continue;
    withheld-=group.length;known++;verified+=2;recovered++;
  }
  const blocked=hint && page.after!==after ? hint.held : 0;
  const ok=!withheld&&!pending&&!blocked;
  if(scan && !ok && page.changes.length)
    await scan.remember(page.next,withheld+pending,forward,retryReview);
  // Explicit gap repair never moves the forward cursor.
  if(!articles && ok && (page.next!==after||!prior)){
    const stamp={value:{...ctx,radicado:w.radicado,revision:page.next,source},updated_at:new Date().toISOString()};
    const write=prior?db.from('cron_state').update(stamp).eq('key',key).eq('updated_at',prior.updated_at):
      db.from('cron_state').insert({...stamp,key});
    const r=await write.select('key').maybeSingle();
    check(!r.error&&r.data?.key===key,'DELTA_COMMIT_UNCERTAIN');
  }
  return {ok,code:ok?'PP_DELTA_ACCOUNTED':'PP_DELTA_REVIEW',reconciliation:true,source_only:source,
    source_complete:false,aggregate_scope_complete:false,source_query_attempted:false,
    inserted_count:inserted,verified_count:verified,known_count:known,withheld_count:withheld+pending+blocked,
    review_pending:!ok,scan_revision:articles?null:page.next,
    queued_count:queued,recovered_pairs:recovered,changed_rows:records.length,source_observed_at:page.proof?.observed??null,
    pp_window_confirmed:false,inventory_accounted:ok,more:page.next!==page.head,
    origin:page.proof,origin_revision:page.head,acknowledged_revision:articles?null:ok?page.next:after};
}

// Establish an empty historical baseline only from two independent negative
// inventories, a certified plan and a pristine gap-free cursor. No date inference.
export async function proveEmptyPP(db:any,w:Matter,prior:any,result:Awaited<ReturnType<typeof deliverPPDelta>>,day:string){
  const base=prior.value,p=result.origin;
  if(base.verified!==false||base.revision!=='0'||base.signature!==null||base.radicado!==w.radicado||
    base.organization_id!==w.organization_id||base.source!=='publicaciones'||!prior.updated_at||
    !result.ok||result.more||result.changed_rows!==0||result.acknowledged_revision!=='0'||
    !p?.run||!p.observed||p.complete!==true||p.recent!==true||p.inventory_empty!==true||
    !(Date.parse(p.observed)<=Date.now())||new Date(Date.parse(p.observed)-18000000).toISOString().slice(0,10)!==day)return false;
  const local=await db.from('work_item_publicaciones').select('id')
    .eq('work_item_id',w.id).eq('organization_id',w.organization_id)
    .or('source.eq.publicaciones,sources.cs.{publicaciones}').limit(1);
  if(local.error||!Array.isArray(local.data)||local.data.length)return false;
  const key='delta_scope_v1:'+w.id+':publicaciones';
  const write=await db.from('cron_state').update({value:{...base,verified:true,empty_inventory_proof:{
    run:p.run,observed:p.observed,day,revision:'0'}},updated_at:new Date().toISOString()})
    .eq('key',key).eq('updated_at',prior.updated_at).eq('value->>revision','0').eq('value->>verified','false')
    .select('key').maybeSingle();
  check(!write.error&&write.data?.key===key,'DELTA_COMMIT_UNCERTAIN');
  return true;
}

// The strict monitor has already checked daily admission, active monitoring,
// scraping and the exact PUBS enrollment. Newly enrolled matters can lack the
// initial scope. Never infer a verified historical baseline from that absence.
async function initialScope(db:any,w:Matter,source:'publicaciones'|'samai_estados',key:string){
  if(!w.id||!w.organization_id||!/^\d{23}$/.test(w.radicado))return null;
  // Include archived and shared records. Existing history must be reconciled.
  const local=await db.from('work_item_publicaciones').select('id')
    .eq('work_item_id',w.id).eq('organization_id',w.organization_id)
    .or('source.eq.'+source+',sources.cs.{'+source+'}').limit(1);
  check(!local.error&&Array.isArray(local.data),'DELTA_SCOPE_UNAVAILABLE');
  if(local.data.length)return null;
  if(source==='publicaciones'){
    const cursor=await db.from('cron_state').select('value').eq('key','pp_delta_v1:'+w.id).maybeSingle();
    check(!cursor.error,'DELTA_SCOPE_UNAVAILABLE');
    const c=cursor.data?.value;
    if(cursor.data!==null&&(!c||c.organization_id!==w.organization_id||c.work_item_id!==w.id||
      c.radicado!==w.radicado||c.source_radicado!==w.radicado||c.source!==source||c.revision!=='0'))return null;
  }
  const value={organization_id:w.organization_id,radicado:w.radicado,source,revision:'0',verified:false,signature:null};
  // Insert only. A concurrent initializer or an uncertain write cannot grant
  // this invocation a verified scope or allow it to reset a delivery cursor.
  const made=await db.from('cron_state').insert({key,value,updated_at:new Date().toISOString()})
    .select('value,updated_at').maybeSingle();
  if(made.error?.code==='23505')throw Error('DELTA_SCOPE_RACE');
  check(!made.error&&!!made.data?.updated_at&&made.data.value?.revision==='0'&&
    made.data.value.verified===false&&made.data.value.signature===null,'DELTA_COMMIT_UNCERTAIN');
  return made.data;
}

/** Use only after the normal authenticated daily admission. The enrolled
 * case's historical check is independent from its current source run. */
export async function monitorDelta(db:any,w:Matter,day:string,source:'publicaciones'|'samai_estados', strict=false){
  const key='delta_scope_v1:'+w.id+':'+source;
  const {data:stored,error}=await db.from('cron_state').select('value,updated_at').eq('key',key).maybeSingle();
  if(error)throw Error('DELTA_SCOPE_UNAVAILABLE');
  const data=strict&&stored===null?await initialScope(db,w,source,key):stored;
  const baseline=data?.value;
  if(!baseline || baseline.radicado!==w.radicado || baseline.organization_id!==w.organization_id ||
      baseline.source!==source)return null;
  const common={work_item_id:w.id,provider_used:source,source_query_attempted:false,inserted_count:0,skipped_count:0,
    delta:true,errors:[] as string[]};
  const current=(v:string|null|undefined)=>!!v && Date.parse(v)<=Date.now() &&
    new Date(Date.parse(v)-18000000).toISOString().slice(0,10)===day;
  if(source==='samai_estados'){
    const page=await readDelta(Deno.env.get('ANDROMEDA_BASE_URL')||endpoint,Deno.env.get('ANDROMEDA_API_KEY')||'',
      w.radicado,source,baseline.revision,30,strict?'details':undefined);
    // readDelta accepts only bounded provider codes. Keep the recovery code
    // independent from a provider-side reason and never promote a partial proof.
    const detail=page.proof?.complete===false&&page.proof.cause?{provider_cause:page.proof.cause}:{};
    const prior=strict&&page.proof?.complete===true&&current(page.proof.observed)?await refreshAttached(db,w,data):data;
    if(page.changes.length){
      if(!strict)return null; // Native adapter also binds URL-only orders.
      if(baseline.verified!==true)return {...common,...detail,ok:false,partial:true,
        code:'DELTA_SAMAI_BASELINE',error_code:'DELTA_SAMAI_BASELINE',
        source_observed_at:page.proof?.observed,source_run_id:page.proof?.run,
        source_complete:false,persistencia_completa:false};
      return {...common,...await persistEstados(db,w,page,day,prior)};
    }
    const verified=baseline.verified===true && page.proof?.complete===true && current(page.proof.observed);
    const proof=page.proof;
    const {data:last,error:err}=await db.from('work_item_publicaciones').select('id,updated_at')
      .eq('work_item_id',w.id).eq('organization_id',w.organization_id).eq('source',source)
      .order('updated_at',{ascending:false}).order('id',{ascending:false}).limit(1);
    if(err)throw Error('DELTA_SIGNATURE_UNAVAILABLE');
    const ok=verified&&!!last?.[0]&&prior.value.signature===last[0].id+'/'+Date.parse(last[0].updated_at);
    if(verified&&!ok)throw Error('DELTA_LOCAL_BASELINE_CHANGED');
    return {...common,...detail,source_observed_at:proof?.observed,source_run_id:proof?.run,source_complete:ok,
      ok,persistencia_completa:ok,partial:!ok,code:ok?'DELTA_UNCHANGED':'SAMAI_INVENTORY_INCOMPLETE',
      result_code:ok?'SUCCESS_EMPTY':'PENDING_UPSTREAM',delta_revision:page.head};
  }
  const result=await deliverPPDelta(db,w,day,undefined,strict && baseline.verified===false);
  // A completed transfer is not the same as a reconciled starting point.
  // Keep previously audited legacy scopes intact. Recheck v1 positives
  // against both stores, also on subsequent local edits or late changes.
  const fingerprinted=typeof baseline.inventory_fingerprint==='string';
  let inventory=null;
  if(strict && (baseline.verified!==true || fingerprinted)){
    const blockedDelivery = baseline.verified !== true && !result.ok && result.acknowledged_revision !== null
      ? { cursor: result.acknowledged_revision, head: result.origin_revision }
      : undefined;
    try { inventory=await compareStoredPP(db,w,blockedDelivery); }
    catch(e) {
      if(e instanceof Error && e.message==='DELTA_INVENTORY_COMMIT_UNKNOWN') throw e;
      // A reader outage never creates evidence. A stored positive keeps its
      // original delivery acknowledgement and the current check stays open.
    }
  }
  const proof=result.origin;
  const detail={...(proof?.complete===false&&proof.cause?{provider_cause:proof.cause}:{}),
    review_pending:result.review_pending,scan_revision:result.scan_revision};
  if(!proof?.run || !current(proof.observed)){
    if(!strict)return null;
    // Changed articles may have been saved. Keep their receipts without
    // treating their existence as proof of a current-day observation.
    const code='PP_DAILY_WINDOW_UNVERIFIED';
    return {...common,...detail,ok:false,partial:true,source_complete:false,persistencia_completa:result.ok,
      inserted_count:result.inserted_count,changed_rows:result.changed_rows,verified_count:result.verified_count,
      withheld_count:result.withheld_count,delta_revision:result.acknowledged_revision,
      source_observed_at:proof?.observed,pp_window_confirmed:false,result_code:'PENDING_UPSTREAM',code,error_code:code};
  }
  const recent=result.ok&&!result.more&&proof.recent===true;
  const plan=recent&&proof.complete===true;
  const compared=inventory?.current===true && inventory.result==='EXACT' &&
    inventory.cursor===result.acknowledged_revision;
  const emptyAllowed=!fingerprinted && (!inventory || inventory.result==='EMPTY_BOTH');
  const complete=plan&&((!fingerprinted&&baseline.verified===true)||compared||
    (strict&&emptyAllowed&&await proveEmptyPP(db,w,data,result,day)));
  const cause=result.withheld_count?'PP_DELTA_REVIEW':!recent?proof.cause??'PP_DAILY_WINDOW_UNVERIFIED':
    !plan?'PP_DAILY_PLAN_UNVERIFIED':'PP_BASELINE_UNVERIFIED';
  return {...common,...detail,inserted_count:result.inserted_count,changed_rows:result.changed_rows,
    delta_revision:result.acknowledged_revision,verified_count:result.verified_count,withheld_count:result.withheld_count,
    trace_source:'CLOUD_DELTA',source_observed_at:proof.observed,source_complete:complete,persistencia_completa:result.ok,
    pp_window_confirmed:recent,ok:complete,partial:!complete,code:complete?'PP_DELTA_CONFIRMED':cause,
    error_code:complete?null:cause,result_code:complete?(result.changed_rows?'SUCCESS_WITH_DATA':'SUCCESS_EMPTY'):'PENDING_UPSTREAM',
    backend_trace:{backend_run_id:proof.run,intento_observado_en:proof.observed,consulta_completa:recent,consulta_completa_plan_diario:plan},
    pp_window:{to:day,daily_plan_complete:plan,daily_plan_reason:proof.cause??null,
      outcome:recent?(result.changed_rows?'SUCCESS_WITH_DATA':'SUCCESS_EMPTY'):'PARTIAL'}};
}

-- Inventory and coverage are independent. A stored match never counts as today's observation.
-- No provider requests, new schedules, mail dispatch, or application record rewrites.
set local lock_timeout='4s';

create view public.judicial_inventory_v1 with (security_invoker=true) as
select m.id as work_item_id, m.organization_id, m.owner_id, m.workflow_type, e.id as enrollment_id,
  e.provider_key as source, e.scope,
  coalesce(e.updated_at,e.created_at) as enrolled_at,
  case when c.key is null then 'MISSING'
       when (c.value->>'organization_id'=m.organization_id::text and c.value->>'radicado'=m.radicado and
             c.value->>'source'=e.provider_key and (c.value->>'revision') ~ '^(0|[1-9][0-9]{0,18})$') is not true then 'INVALID_SCOPE'
       when c.value->'verified'='true'::jsonb and
          ((coalesce(c.value->>'signature','') not in ('','pending')) or
           (e.provider_key='publicaciones' and c.value->'empty_inventory_proof'->>'run' is not null)) then 'VERIFIED'
       else 'PENDING' end as baseline,
  case when e.provider_key='publicaciones' and a.value->>'organization_id'=m.organization_id::text and
    a.value->>'enrollment'=e.id::text and a.value->>'owner'=m.owner_id::text and
    a.value->>'key'=encode(sha256(convert_to('v1/'||m.radicado,'UTF8')),'hex') and
    a.updated_at>=coalesce(e.updated_at,e.created_at) then a.value->>'result' end as last_comparison,
  c.updated_at as marker_at,a.updated_at as compared_at
from public.v_monitored_work_items m
join public.work_item_provider_enrollment e on e.work_item_id=m.id and e.organization_id=m.organization_id and e.enabled
left join public.cron_state c on c.key=(case when e.scope='ACTS' then 'delta_verified_v1:' else 'delta_scope_v1:' end)||m.id::text||':'||e.provider_key
left join public.cron_state a on e.provider_key='publicaciones' and a.key='pp_comparison_v1:'||m.id::text
where m.lifecycle_state='ACTIVE' and m.scraping_enabled and m.workflow_type::text not in ('PETICION','GOV_PROCEDURE')
 and ((e.scope='ACTS' and e.provider_key in ('cpnu','samai')) or (e.scope='PUBS' and e.provider_key in ('publicaciones','samai_estados')));
revoke all on public.judicial_inventory_v1 from public,anon,authenticated;
grant select on public.judicial_inventory_v1 to service_role;

-- Compute the digest over both native roles in the database. Never send historical
-- document URLs to another tenant or infer a changed date from a nearby event.
create function public.pp_local_facts_v1(_item uuid,_org uuid,_rad text)
returns jsonb language sql stable security invoker set search_path=pg_catalog,public as $facts$
with rows as (
 select b.id, b.source,b.is_canonical,b.source_radicado, b.pdf_url,b.hash_fingerprint,
   coalesce(nullif(b.raw_data->>'article_id',''),nullif(b.raw_data#>>'{estado,article_id}',''),
     nullif(b.raw_data#>>'{raw_data,estado,article_id}',''),
     case when (b.raw_data->>'key') ~ '^(estado|individual):[0-9]+:' then split_part(b.raw_data->>'key',':',2) end) article,
   case b.tipo_publicacion when 'Estado Electrónico' then 'E' when 'Providencia' then 'A' end as role,
   coalesce(b.raw_data#>>'{raw_data,sha256_auto}',b.raw_data->>'sha256_auto') sha,
   to_char(b.published_at at time zone 'UTC','YYYY-MM-DD') portal,
   coalesce(to_char(b.fecha_fijacion at time zone 'UTC','YYYY-MM-DD'),'-') fixed,
   coalesce(to_char(b.fecha_providencia at time zone 'UTC','YYYY-MM-DD'),'-') ruling
 from public.work_item_publicaciones b
 where b.organization_id=_org and b.work_item_id=_item and b.is_archived is not true and
   (b.source='publicaciones' or 'publicaciones'=any(b.sources))
), grouped as (
 select article, min(portal) as portal,min(sha) as sha,
    count(*) as n,count(distinct role) as roles,
    count(distinct portal)=1 and count(portal)=count(*) as dated,
    count(distinct sha)=1 and count(sha)=count(*) and bool_and(sha ~ '^[0-9a-f]{64}$') as bound,
    bool_and((source='publicaciones' and is_canonical and source_radicado=_rad and hash_fingerprint is not null
       and role is not null and pdf_url is not null) is true) as trusted
 from rows group by article
)
select jsonb_build_object(
 'total', count(*),'copies',coalesce(sum(n),0)::integer,
 'unresolved',count(*) filter(where (article ~ '^[1-9][0-9]{0,17}$' and n=2 and roles=2 and dated and bound and trusted) is not true),
 'ids',encode(sha256(convert_to(coalesce(string_agg(article,E'\n' order by article collate "C"),''),'UTF8')),'hex'),
 'dates',encode(sha256(convert_to(coalesce(string_agg(article||'|'||portal,E'\n' order by (article||'|'||portal) collate "C"),''),'UTF8')),'hex'),
 'versions',encode(sha256(convert_to(coalesce(string_agg(article||'|'||portal||'|'||sha,E'\n' order by (article||'|'||portal||'|'||sha) collate "C"),''),'UTF8')),'hex'),
 'roles',(select encode(sha256(convert_to(coalesce(string_agg(v,E'\n' order by v collate "C"),''),'UTF8')),'hex') from (
     select article||'|'||role||'|'||portal||'|'||fixed||'|'||ruling||'|'||encode(sha256(convert_to(pdf_url,'UTF8')),'hex') v from rows) vals)
) from grouped
$facts$;
revoke all on function public.pp_local_facts_v1(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.pp_local_facts_v1(uuid,uuid,text) to service_role;

-- The service supplies only an authenticated snapshot. It cannot use this RPC
-- to set a caller-provided verdict, issue a daily receipt or advance a revision.
create function public.pp_reconcile_stored_v1(_item uuid,_org uuid,_rad text,_proof jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $fn$
declare
  v public.cron_state%rowtype; cur public.cron_state%rowtype;
  target uuid; enrollment uuid; registered timestamptz; k text; decision text; field text;
  local_rows jsonb; receipt jsonb; fingerprint text; matches boolean; ready boolean;
begin
  if (_rad ~ '^[0-9]{23}$' and jsonb_typeof(_proof)='object'
    and _proof->>'key'=encode(sha256(convert_to('v1/'||_rad,'UTF8')),'hex')
    and jsonb_typeof(_proof->'head')='string' and _proof->>'head' ~ '^(0|[1-9][0-9]{0,18})$'
    and not (_proof ? 'unavailable')) is not true then raise exception 'INVALID_INVENTORY'; end if;
  foreach field in array array['states','total','unique','held','unknown','undated','unbound'] loop
    if (jsonb_typeof(_proof->field)='number' and _proof->>field ~ '^(0|[1-9][0-9]{0,8})$') is not true then
      raise exception 'INVALID_COUNTS'; end if;
  end loop;
  foreach field in array array['ids','dates','versions','roles'] loop
    if (_proof->>field ~ '^[0-9a-f]{64}$') is not true then raise exception 'INVALID_SIGNATURE'; end if;
  end loop;
  if (select count(*) from jsonb_object_keys(_proof))<>13 then raise exception 'INVALID_FIELDS'; end if;
  perform 1 from public.work_items where id=_item and organization_id=_org and radicado=_rad for share;
  select m.owner_id,e.id,coalesce(e.updated_at,e.created_at) into strict target,enrollment,registered
    from public.v_monitored_work_items m join public.work_item_provider_enrollment e on e.work_item_id=m.id
      and e.organization_id=m.organization_id and e.scope='PUBS' and e.enabled and e.provider_key='publicaciones'
    where m.id=_item and m.organization_id=_org and m.radicado=_rad and m.owner_id is not null
      and m.lifecycle_state='ACTIVE' and m.scraping_enabled
      and m.workflow_type::text in ('CGP','LABORAL','EJECUTIVO','TUTELA','PENAL_906') for share of e;
  select * into strict v from public.cron_state where key='delta_scope_v1:'||_item::text||':publicaciones' for update;
  select * into strict cur from public.cron_state where key='pp_delta_v1:'||_item::text for update;
  if (v.value->>'organization_id'=_org::text and v.value->>'radicado'=_rad and v.value->>'source'='publicaciones'
     and cur.value->>'work_item_id'=_item::text and cur.value->>'organization_id'=_org::text
     and cur.value->>'radicado'=_rad and cur.value->>'source'='publicaciones' and cur.value->>'source_radicado'=_rad
     and cur.value->>'revision' ~ '^(0|[1-9][0-9]{0,18})$' and v.value->>'revision'='0'
     and jsonb_typeof(v.value->'verified')='boolean') is not true then raise exception 'INVALID_SCOPE'; end if;
  -- Lock existing associations until the comparison and any status write agree.
  perform 1 from public.work_item_publicaciones where work_item_id=_item and organization_id=_org for share;
  local_rows:=public.pp_local_facts_v1(_item,_org,_rad);
  matches:=_proof->>'head'=cur.value->>'revision';
  decision:=case
    when not matches then 'DELTA_PENDING'
    when _proof->>'total'='0' and _proof->>'states'='0' and local_rows->>'copies'='0'
      and _proof->>'head'='0' and _proof->>'ids'=local_rows->>'ids' and _proof->>'roles'=local_rows->>'roles'
      and not exists(select 1 from public.work_item_publicaciones where work_item_id=_item and organization_id=_org
         and (source='publicaciones' or 'publicaciones'=any(sources))) then 'EMPTY_BOTH'
    when _proof->>'total'='0' or _proof->>'states'='0' then 'INCOMPLETE_INVENTORY'
    when _proof->>'held'<>'0' or _proof->>'unknown'<>'0' or _proof->>'total'<>_proof->>'unique' then 'ATTRIBUTION_PENDING'
    when local_rows->>'ids'<>_proof->>'ids' or local_rows->>'total'<>_proof->>'total' then 'ARTICLE_DIFFERENCE'
    when _proof->>'undated'<>'0' or local_rows->>'dates'<>_proof->>'dates' then 'DATE_PENDING'
    when _proof->>'unbound'<>'0' or local_rows->>'unresolved'<>'0' or local_rows->>'versions'<>_proof->>'versions'
      or local_rows->>'roles'<>_proof->>'roles' then 'DOCUMENT_PENDING'
    else 'EXACT' end;
  k:='pp_comparison_v1:'||_item::text;
  receipt:=jsonb_build_object('version',1,'organization_id',_org,'owner',target,'enrollment',enrollment,
     'enrolled_at',registered,'key',_proof->>'key','cursor',cur.value->>'revision',
     'result',decision,'origin',_proof,'local',local_rows);
  fingerprint:=encode(sha256(convert_to(receipt::text,'UTF8')),'hex');
  insert into public.cron_state as existing(key,value,updated_at) values(k,receipt,clock_timestamp())
    on conflict(key) do update set value=excluded.value,updated_at=excluded.updated_at
    where existing.value is distinct from excluded.value;
  -- Empty comparisons still require the current plan and the existing empty proof.
  ready:=v.value->'verified'='true'::jsonb;
  if decision='EXACT' and not ready and v.value->>'signature' is null then
    update public.cron_state set value=v.value||jsonb_build_object('verified',true,'signature','pp1/'||fingerprint,
      'inventory_fingerprint',fingerprint),updated_at=clock_timestamp()
      where key=v.key and value=v.value and updated_at=v.updated_at;
    if not found then raise exception 'INVENTORY_WRITE_UNCERTAIN'; end if;
    ready:=true;
  end if;
  return jsonb_build_object('result',decision,'verified',ready,'head_matches',matches,
    'cursor',cur.value->>'revision','current',decision='EXACT' or (decision='EMPTY_BOTH' and ready));
end $fn$;
revoke all on function public.pp_reconcile_stored_v1(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.pp_reconcile_stored_v1(uuid,uuid,text,jsonb) to service_role;

-- One bounded current source result per enrollment and local day. This is a
-- lossless fast path for the final reviewer, never a substitute for its checks.
create table public.judicial_observation_day_v1 (
  day date not null, organization_id uuid not null, owner_id uuid not null, work_item_id uuid not null,
  enrollment_id uuid not null, registered_at timestamptz not null, source text not null,
  latest uuid not null, finished_at timestamptz not null, last_write timestamptz not null,
  max_observed timestamptz, last_observed timestamptz, outcome text not null,
  attempts int not null, had_success boolean not null, replay boolean not null,
  primary key(organization_id,work_item_id,source,day)
);
alter table public.judicial_observation_day_v1 enable row level security;
revoke all on public.judicial_observation_day_v1 from public,anon,authenticated;
grant select on public.judicial_observation_day_v1 to service_role;

create function public.roll_judicial_day_v1() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $roll$
declare
  org uuid; recipient uuid; enrolled uuid; registered timestamptz; d date;
  observed timestamptz; verdict text:='INCOMPLETE'; meta jsonb; replay_required boolean:=false;
begin
  if tg_op<>'INSERT' then
    delete from public.judicial_observation_day_v1 where work_item_id=old.work_item_id and source=old.provider
       and day=(old.started_at at time zone 'America/Bogota')::date;
    if tg_op='UPDATE' then
      delete from public.judicial_observation_day_v1 where work_item_id=new.work_item_id and source=new.provider
       and day=(new.started_at at time zone 'America/Bogota')::date;
    end if;
    return null;
  end if;
  if new.work_item_id is null or new.provider is null or new.provider not in ('cpnu','publicaciones','samai','samai_estados')
     or new.status='skipped' or new.created_at is null or new.started_at is null or new.finished_at is null or new.started_at>new.finished_at then return null; end if;
  select w.organization_id,w.owner_id,e.id,coalesce(e.updated_at,e.created_at)
    into org,recipient,enrolled,registered
    from public.work_items w join public.work_item_provider_enrollment e on e.work_item_id=w.id and e.organization_id=w.organization_id
    where w.id=new.work_item_id and e.provider_key=new.provider and e.enabled
      and ((new.operation='acts' and e.scope='ACTS') or (new.operation='publicaciones' and e.scope='PUBS'))
      and w.lifecycle_state='ACTIVE' and w.scraping_enabled and w.monitoring_enabled and w.deleted_at is null
      and (new.organization_id is null or new.organization_id=w.organization_id);
  if org is null or recipient is null or registered is null or registered>new.started_at then return null; end if;
  meta:=new.metadata;
  d:=(new.started_at at time zone 'America/Bogota')::date;
  if (new.finished_at at time zone 'America/Bogota')::date<>d then return null; end if;
  if coalesce(meta->>'source_observed_at','') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' then
    observed:=(meta->>'source_observed_at')::timestamptz;
  elsif meta->>'source_observed_at' is not null then replay_required:=true;
  end if;
  if new.status in ('success','empty') and new.error_code is null and new.providers=array[new.provider]
   and (meta->>'source_only' is null or meta->>'source_only'=new.provider)
   and (meta->'aggregate_scope_complete' is distinct from 'false'::jsonb or meta->>'source_only'=new.provider)
   and meta->'source_complete'='true'::jsonb and meta->'persistencia_completa'='true'::jsonb
   and meta->'commit_uncertain'='false'::jsonb and meta->'persistence_uncertain'='false'::jsonb
   and observed<=new.finished_at and (observed at time zone 'America/Bogota')::date=d
   and (new.provider<>'publicaciones' or (meta#>'{pp_window,daily_plan_complete}'='true'::jsonb and meta#>>'{pp_window,to}'=d::text))
  then verdict:=case when new.status='success' then 'OBSERVED' else 'OBSERVED_EMPTY' end; end if;
  insert into public.judicial_observation_day_v1 as p
  values(d,org,recipient,new.work_item_id,enrolled,registered,new.provider,new.id,new.finished_at,new.created_at,
    observed,observed,verdict,1,coalesce(new.status='success',false),replay_required)
  on conflict (organization_id,work_item_id,source,day) do update set
    attempts=p.attempts+1, last_write=greatest(p.last_write,excluded.last_write),
    max_observed=greatest(p.max_observed,excluded.max_observed),had_success=p.had_success or excluded.had_success,
    replay=p.replay or excluded.replay or p.enrollment_id<>excluded.enrollment_id or p.owner_id<>excluded.owner_id
       or p.registered_at<>excluded.registered_at or date_trunc('milliseconds',p.finished_at)=date_trunc('milliseconds',excluded.finished_at),
    latest=case when excluded.finished_at>p.finished_at then excluded.latest else p.latest end,
    outcome=case when excluded.finished_at>p.finished_at then excluded.outcome else p.outcome end,
    last_observed=case when excluded.finished_at>p.finished_at then excluded.last_observed else p.last_observed end,
    finished_at=greatest(p.finished_at,excluded.finished_at);
  return null;
exception when others then
  -- The original receipt is authoritative. A missing projection always takes
  -- the complete-read path below. Do not interrupt judicial ingestion.
  raise warning 'JUDICIAL_DAY_FALLBACK %',sqlstate;
  return null;
end $roll$;
revoke all on function public.roll_judicial_day_v1() from public,anon,authenticated;
create trigger judicial_roll_day_v1 after insert or update or delete on public.work_item_sync_timeline
for each row execute function public.roll_judicial_day_v1();

-- The only consumer is the existing daily digest. The server resolves
-- ownership, source, cutoff and current enrollment in a single snapshot.
create function public.digest_day_slice_v1(_owner uuid,_ids uuid[],_from timestamptz,_to timestamptz)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $slice$
declare d date; answer jsonb;
begin
  d:=(_from at time zone 'America/Bogota')::date;
  if (_owner is not null and cardinality(_ids) between 1 and 100
    and _from=d::timestamp at time zone 'America/Bogota' and (_to at time zone 'America/Bogota')::date=d and _to>_from)
     is not true then raise exception 'DIGEST_BOUNDS'; end if;
  with members as materialized (
    select w.id,w.organization_id,w.workflow_type::text wt
    from public.v_monitored_work_items w
    where w.owner_id=_owner and w.id=any(_ids) and w.lifecycle_state='ACTIVE' and w.scraping_enabled
      and w.workflow_type::text not in ('PETICION','GOV_PROCEDURE')
  ), reg as materialized (
    select e.* from public.work_item_provider_enrollment e join members m on m.id=e.work_item_id and m.organization_id=e.organization_id
    where e.provider_key in ('cpnu','samai','publicaciones','samai_estados')
  ), raw as materialized (
    select t.id,t.work_item_id,t.provider,t.status,m.organization_id,m.wt,
      count(*) over(partition by t.work_item_id,t.provider)::int n
    from members m join public.work_item_sync_timeline t on t.work_item_id=m.id
    where (t.organization_id is null or t.organization_id=m.organization_id)
      and t.provider in ('cpnu','samai','publicaciones','samai_estados')
      and t.started_at>=_from and t.finished_at between _from and _to and t.created_at<=_to
      and t.started_at<=t.finished_at and t.status is distinct from 'skipped'
      and t.operation=case when t.provider in ('cpnu','samai') then 'acts' else 'publicaciones' end
  ), compact as (
    select r.id,r.work_item_id,r.provider,p.latest,p.attempts,
      coalesce(p.latest is not null and p.attempts=r.n and not p.replay and p.owner_id=_owner
        and p.finished_at<=_to and p.last_write<=_to and p.max_observed is not distinct from p.last_observed
        and (p.outcome='OBSERVED' or not p.had_success),false)
        and r.wt<>'TUTELA' and exists(select 1 from reg e where e.id=p.enrollment_id and e.enabled
           and e.work_item_id=r.work_item_id and e.provider_key=r.provider and coalesce(e.updated_at,e.created_at)=p.registered_at)
        and bool_or(r.id=p.latest) over(partition by r.work_item_id,r.provider) as use_latest
    from raw r left join public.judicial_observation_day_v1 p
      on p.work_item_id=r.work_item_id and p.organization_id=r.organization_id and p.source=r.provider and p.day=d
  ), facts as (
    select t.id,t.work_item_id,t.organization_id,t.provider,t.providers,t.operation,t.status,t.error_code,t.started_at,t.finished_at,t.created_at,
      t.adapter_version,t.function_name,t.records_inserted,t.records_skipped,
      t.metadata#>>'{pp_window,outcome}' plan_outcome, t.metadata->>'trace_id' trace_id,
      t.metadata->'aggregate_scope_complete' aggregate_complete,t.metadata->'source_query_attempted' queried,
      t.metadata->>'source_observed_at' observed,t.metadata->'source_complete' complete,
      t.metadata->'persistencia_completa' persisted,t.metadata#>'{pp_window,daily_plan_complete}' plan_complete,
      t.metadata#>>'{pp_window,to}' plan_day,t.metadata->>'source_only' source_only,
      t.metadata->'commit_uncertain' commit_uncertain,t.metadata->'persistence_uncertain' persistence_uncertain,
      case when c.use_latest then c.attempts else 1 end as represented
    from compact c join public.work_item_sync_timeline t on t.id=c.id where c.use_latest is not true or c.id=c.latest
  )
  select jsonb_build_object('version',1,'owner',_owner,'members',(select count(*) from members),
    'enrolled',coalesce((select jsonb_agg(to_jsonb(e)) from reg e),'[]'::jsonb),
    'count',(select count(*) from raw),'facts',coalesce((select jsonb_agg(to_jsonb(f)) from facts f),'[]'::jsonb)) into answer;
  if (answer->>'members')::int<>cardinality(_ids) then raise exception 'DIGEST_OWNER_SCOPE';end if;
  return answer;
end $slice$;
revoke all on function public.digest_day_slice_v1(uuid,uuid[],timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function public.digest_day_slice_v1(uuid,uuid[],timestamptz,timestamptz) to service_role;

-- Resolve the owner's original list on the server for portfolios over
-- 100 items. A changed membership invalidates this cut, never broadens it.
create function public.digest_owner_ids_v1(_owner uuid,_signature text,_judicial boolean)
returns table(work_item_id uuid,organization_id uuid)
language plpgsql stable security invoker set search_path=pg_catalog,public as $members$
declare actual text;
begin
  select encode(sha256(convert_to(string_agg(w.id::text,',' order by w.id),'UTF8')),'hex') into actual
    from public.v_monitored_work_items w where w.owner_id=_owner and w.lifecycle_state='ACTIVE' and
      (not _judicial or w.workflow_type::text not in ('PETICION','GOV_PROCEDURE'));
  if actual is null or actual is distinct from _signature then raise exception 'DIGEST_MEMBERSHIP_CHANGED';end if;
  return query select w.id,w.organization_id from public.v_monitored_work_items w
    where w.owner_id=_owner and w.lifecycle_state='ACTIVE' and
      (not _judicial or w.workflow_type::text not in ('PETICION','GOV_PROCEDURE'));
end $members$;
revoke all on function public.digest_owner_ids_v1(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.digest_owner_ids_v1(uuid,text,boolean) to service_role;

create function public.digest_work_item_acts_v1(_owner uuid,_signature text)
returns setof public.work_item_acts language sql stable security invoker as $owner$
  select a.* from public.work_item_acts a join public.digest_owner_ids_v1(_owner,_signature,true) m
    on m.work_item_id=a.work_item_id and m.organization_id=a.organization_id
$owner$;
revoke all on function public.digest_work_item_acts_v1(uuid,text) from public,anon,authenticated;
grant execute on function public.digest_work_item_acts_v1(uuid,text) to service_role;

create function public.digest_work_item_publicaciones_v1(_owner uuid,_signature text)
returns setof public.work_item_publicaciones language sql stable security invoker as $owner$
  select a.* from public.work_item_publicaciones a join public.digest_owner_ids_v1(_owner,_signature,true) m
    on m.work_item_id=a.work_item_id and m.organization_id=a.organization_id
$owner$;
revoke all on function public.digest_work_item_publicaciones_v1(uuid,text) from public,anon,authenticated;
grant execute on function public.digest_work_item_publicaciones_v1(uuid,text) to service_role;

create function public.digest_work_item_hearings_v1(_owner uuid,_signature text)
returns setof public.work_item_hearings language sql stable security invoker as $owner$
  select a.* from public.work_item_hearings a join public.digest_owner_ids_v1(_owner,_signature,false) m
    on m.work_item_id=a.work_item_id and m.organization_id=a.organization_id
$owner$;
revoke all on function public.digest_work_item_hearings_v1(uuid,text) from public,anon,authenticated;
grant execute on function public.digest_work_item_hearings_v1(uuid,text) to service_role;

create function public.digest_work_item_deadlines_v1(_owner uuid,_signature text)
returns setof public.work_item_deadlines language sql stable security invoker as $owner$
  select a.* from public.work_item_deadlines a join public.digest_owner_ids_v1(_owner,_signature,false) m
    on m.work_item_id=a.work_item_id and m.organization_id=a.organization_id
$owner$;
revoke all on function public.digest_work_item_deadlines_v1(uuid,text) from public,anon,authenticated;
grant execute on function public.digest_work_item_deadlines_v1(uuid,text) to service_role;

create function public.digest_v_deadline_attribution_v1(_owner uuid,_signature text)
returns setof public.v_deadline_attribution language sql stable security invoker as $owner$
  select a.* from public.v_deadline_attribution a join public.digest_owner_ids_v1(_owner,_signature,false) m
    on m.work_item_id=a.work_item_id and m.organization_id=a.organization_id
$owner$;
revoke all on function public.digest_v_deadline_attribution_v1(uuid,text) from public,anon,authenticated;
grant execute on function public.digest_v_deadline_attribution_v1(uuid,text) to service_role;

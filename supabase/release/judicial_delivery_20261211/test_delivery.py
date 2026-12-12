"""Run next to acts.sql, pubs.sql and samai.sql with Python 3.10+.
Set LOCAL_PG_BIN to the PostgreSQL 16 bin directory if it is not on PATH.
Runs the rendered cron commands on an isolated local cluster with stub
pg_cron, Vault and pg_net implementations. No HTTP or remote DB calls.
"""
import concurrent.futures
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import hashlib

HERE=Path(__file__).resolve().parent
DIR=Path(os.environ.get('DELIVERY_SQL_DIR',HERE))
BIN=Path(os.environ.get('LOCAL_PG_BIN') or Path(shutil.which('initdb') or 'initdb').parent)
ORG='00000000-0000-0000-0000-000000000111'
FOREIGN='00000000-0000-0000-0000-000000000222'
def load(name):
    b=(DIR/(name+'.sql')).read_bytes()
    print(name,hashlib.sha256(b).hexdigest())
    s=b.decode('utf8')
    assert s.count('$work$')==2 and "'__ORG__'::uuid" in s
    return s.replace('__ORG__',ORG)
INSTALL=[load(name) for name in ('acts','pubs','samai')]
RUN,PUB,SAM=[s.split('$work$')[1] for s in INSTALL]
READ=RUN.split('-- DISPATCH')[0].strip().removesuffix(',')+' SELECT source,count(*) FROM candidates GROUP BY 1;'
assert 'INSERT INTO' not in READ and 'http_post' not in READ
ENV={k:v for k,v in os.environ.items() if not k.startswith("PG")}
def sub(*args, data=None):
    p=subprocess.run(args, input=data, capture_output=True, text=True, env=ENV,
                     creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    if p.returncode:
        raise RuntimeError(p.stderr+p.stdout)
    return p.stdout.strip()

def sql(s):
    return sub(BIN/'psql','-XqAt','-h','127.0.0.1','-p',str(port),'-U','postgres',
               '-d','postgres','-v','ON_ERROR_STOP=1', data=s)

SETUP="""
CREATE SCHEMA cron;
CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, jobname text UNIQUE,schedule text,command text);
CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS $$
  INSERT INTO cron.job(jobname,schedule,command) VALUES ($1,$2,$3) RETURNING jobid;
$$;
CREATE SCHEMA net;
CREATE SCHEMA vault;
CREATE TABLE vault.decrypted_secrets(name text, decrypted_secret text);
INSERT INTO vault.decrypted_secrets VALUES ('SUPABASE_URL','https://example.invalid/'), ('CRON_SERVICE_KEY','fake-key');
CREATE TABLE net._http_response(id bigint, status_code int,timed_out boolean,error_msg text);
CREATE TABLE net.http_request_queue(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,body jsonb);
CREATE FUNCTION net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer)
RETURNS bigint LANGUAGE plpgsql AS $f$
DECLARE rid bigint;
BEGIN
  ASSERT headers->>'x-cron-key'='fake-key';
  ASSERT timeout_milliseconds=135000;
  ASSERT body ? 'work_item_id' AND NOT (body ? 'force_refresh');
  IF url='https://example.invalid/functions/v1/scheduled-daily-sync' THEN
    ASSERT body->>'trigger_source'='STORED_RETRY';
    ASSERT body ?& ARRAY['_stored_retry_nonce','org_id','work_item_id','_stored_retry_attempt','_stored_retry_delivery'];
    ASSERT (body->>'_stored_retry_day')::date=(now() AT TIME ZONE 'America/Bogota')::date;
  ELSIF url='https://example.invalid/functions/v1/sync-publicaciones-by-work-item' THEN
    ASSERT body->>'_scheduled'='true';
    ASSERT (body ? '_pp_reconcile_day') <> (body ? '_samai_stored_only');
    IF body ? '_pp_reconcile_day' THEN
      ASSERT body->>'_pp_changes'='true';
      ASSERT (body->>'_pp_reconcile_day')::date=(now() AT TIME ZONE 'America/Bogota')::date;
    ELSE
      ASSERT body->>'_samai_stored_only'='true';
    END IF;
  ELSIF url='https://example.invalid/functions/v1/sync-by-work-item' THEN
    ASSERT body @> '{"_scheduled":true,"allow_buscar":false,"_stored_acts_only":true}';
    ASSERT body->'_samai_stored_batch' ?& ARRAY['run','observed_day','page','mode'];
    ASSERT body#>>'{_samai_stored_batch,mode}'=CASE WHEN
      (body#>>'{_samai_stored_batch,observed_day}')::date=(now() AT TIME ZONE 'America/Bogota')::date
      THEN 'apply' ELSE 'recover' END;
  ELSE
    RAISE EXCEPTION 'Unexpected endpoint';
  END IF;
  INSERT INTO net.http_request_queue(body) VALUES (body) RETURNING id INTO rid;
  RETURN rid;
END $f$;
CREATE TABLE public.cron_state(key text PRIMARY KEY,value jsonb,updated_at timestamptz);
CREATE TABLE public.daily_source_attempts(run_date date,work_item_id uuid,organization_id uuid,source text,status text,
    attempts int,error_code text,next_attempt_at timestamptz,updated_at timestamptz,lease_expires_at timestamptz,result jsonb,
    PRIMARY KEY(run_date,work_item_id,source));
CREATE TABLE public.work_items(id uuid PRIMARY KEY,organization_id uuid,owner_id uuid,workflow_type text,stage text,
    radicado text,lifecycle_state text,monitoring_enabled boolean,scraping_enabled boolean,deleted_at timestamptz,idx int);
CREATE TABLE public.auto_sync_daily_ledger(run_date date,organization_id uuid,is_continuation boolean,
    chain_id text,metadata jsonb,status text,last_heartbeat_at timestamptz,started_at timestamptz);
CREATE TABLE public.work_item_provider_enrollment(work_item_id uuid,organization_id uuid,provider_key text,scope text,enabled boolean);
CREATE TABLE public.sync_retry_queue(work_item_id uuid,kind text,lease_token uuid, next_run_at timestamptz);
CREATE TABLE public.daily_update_cycles(work_item_id uuid,run_date date,owner_id uuid,organization_id uuid,channels jsonb,
    updated_at timestamptz DEFAULT now()-interval '30 minutes');
CREATE TABLE public.estados_monitor_runs(id uuid,channel text,run_date date);
CREATE TABLE public.estados_monitor_run_items(run_id uuid,work_item_id uuid,status text,lease_token uuid,
    error_code text,claimed_at timestamptz,finished_at timestamptz);
"""
def seed(n):
    sql(f"""
    TRUNCATE public.work_items,public.work_item_provider_enrollment,public.auto_sync_daily_ledger,public.daily_source_attempts,
      public.sync_retry_queue,public.daily_update_cycles,public.cron_state,net._http_response,net.http_request_queue,
      public.estados_monitor_runs,public.estados_monitor_run_items;
    INSERT INTO work_items
    SELECT gen_random_uuid(),'00000000-0000-0000-0000-000000000111',gen_random_uuid(),
      CASE idx%3 WHEN 1 THEN 'CGP' WHEN 2 THEN 'CPACA' ELSE 'TUTELA' END, NULL,
      lpad(idx::text,23,'0'),'ACTIVE',true,true,null,idx FROM generate_series(1,{n}) idx;
    INSERT INTO work_item_provider_enrollment
    SELECT id,organization_id,CASE workflow_type WHEN 'CPACA' THEN 'samai' ELSE 'cpnu' END,'ACTS',true FROM work_items;
    INSERT INTO daily_source_attempts SELECT (now() AT TIME ZONE 'America/Bogota')::date,id,organization_id,
      CASE workflow_type WHEN 'CPACA' THEN 'samai' WHEN 'TUTELA' THEN 'tutelas' ELSE 'cpnu' END,
      'PENDING',2,'NETWORK_ERROR',now()-interval '10 minutes',now()-interval '15 minutes',null,'{{}}' FROM work_items;
    INSERT INTO auto_sync_daily_ledger SELECT a.run_date,w.organization_id,false,'chain-a',jsonb_build_object('source_manifest',
      jsonb_build_object('entries',jsonb_agg(jsonb_build_object('work_item_id',w.id,'radicado',w.radicado,
        'workflow_type',w.workflow_type,'source',e.provider_key,'circuit',a.source,'required',true,'enrollment','enabled')),
        'run_date',a.run_date,'organization_id',w.organization_id,'chain_id','chain-a','channel','acts','sha256',repeat('b',64))),
        'PARTIAL',NULL,NULL FROM work_items w JOIN daily_source_attempts a ON a.work_item_id=w.id
        JOIN work_item_provider_enrollment e ON e.work_item_id=w.id GROUP BY a.run_date,w.organization_id;
    """)

def race(stmt):
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        list(executor.map(sql,[stmt]*8))

def check_retry_guard(stmt,kind):
    # Evaluate both sides of the inclusive window at one transaction clock.
    for elapsed,leased,blocked in [(-10,False,True),(-2,False,True),(0,False,True),(3,False,True),
                                   (-1440,False,False),(4,False,False),(-1440,True,True),(24,True,True)]:
        lease='gen_random_uuid()' if leased else 'NULL::uuid'
        answer=sql(f"""BEGIN;INSERT INTO sync_retry_queue
          SELECT id,'{kind}',{lease},now()+interval '{elapsed} minutes' FROM work_items;
          {stmt} ROLLBACK;""")
        assert (answer=='0|0|[]')==blocked,(kind,elapsed,leased,answer)
    print('PASS',kind,'near-due requests excluded, stale unclaimed queue ignored, all leases respected')

def seed_pubs(n):
    seed(n)
    sql("""
    INSERT INTO work_item_provider_enrollment
    SELECT id,organization_id,CASE workflow_type WHEN 'CPACA' THEN 'samai_estados' ELSE 'publicaciones' END,'PUBS',true
    FROM work_items;
    INSERT INTO daily_update_cycles SELECT id,(now() AT TIME ZONE 'America/Bogota')::date,owner_id,organization_id,
      '{"pubs":{"status":"PARTIAL"}}' FROM work_items;
    INSERT INTO estados_monitor_runs SELECT gen_random_uuid(),channel,(now() AT TIME ZONE 'America/Bogota')::date
      FROM unnest(ARRAY['publicaciones','samai_estados']) AS channel;
    INSERT INTO estados_monitor_run_items
      SELECT r.id,e.work_item_id,'PENDING',null,null,now()-interval '45 minutes',null
      FROM work_item_provider_enrollment e JOIN estados_monitor_runs r ON e.provider_key=r.channel;
    """)

def test_pubs():
    seed_pubs(2)
    check_retry_guard(PUB,'PUB_RETRY')
    assert sql(PUB.replace(ORG,FOREIGN))=='0|0|[]'
    sql('BEGIN;'+PUB+'ROLLBACK;')
    assert sql('SELECT count(*) FROM net.http_request_queue')=='0'
    race(PUB)
    assert sql("SELECT count(*) FROM net.http_request_queue")=='2'
    assert sql("SELECT count(*) FROM cron_state")=='4'
    assert sql("SELECT count(*) FROM net.http_request_queue WHERE body ? '_pp_reconcile_day'")=='1'
    assert sql("SELECT count(*) FROM net.http_request_queue WHERE body ? '_samai_stored_only'")=='1'
    sql("UPDATE cron_state SET updated_at=now()-interval '1 hour'; TRUNCATE net.http_request_queue")
    assert sql(PUB)=='0|0|[]'
    print('PASS PP + SAMAI estados dispatches, concurrency, rollback and delayed replay')
    seed_pubs(3)
    sql("""
    UPDATE work_items SET monitoring_enabled=false WHERE idx<>3;
    INSERT INTO work_item_provider_enrollment SELECT id,organization_id,'samai_estados','PUBS',true FROM work_items WHERE idx=3;
    INSERT INTO estados_monitor_run_items SELECT r.id,w.id,'PENDING',null,null,now()-interval '1 hour',null
      FROM work_items w CROSS JOIN estados_monitor_runs r WHERE w.idx=3 AND r.channel='samai_estados';
    """)
    assert sql(PUB).startswith('2|1|')
    sql("UPDATE cron_state SET updated_at=now()-interval '20 minutes'")
    assert sql(PUB)=='0|0|[]'
    sql("INSERT INTO net._http_response SELECT id,200 FROM net.http_request_queue; TRUNCATE net.http_request_queue")
    assert sql(PUB).startswith('1|1|')
    print('PASS tutela channels do not overlap while a prior HTTP request is still queued')
    seed_pubs(8)
    sql("""
    UPDATE estados_monitor_run_items r SET lease_token=gen_random_uuid() FROM work_items w WHERE w.id=r.work_item_id AND idx=1;
    UPDATE estados_monitor_run_items r SET claimed_at=now() FROM work_items w WHERE w.id=r.work_item_id AND idx=2;
    UPDATE estados_monitor_run_items r SET status='SUCCESS' FROM work_items w WHERE w.id=r.work_item_id AND idx=3;
    UPDATE estados_monitor_run_items r SET error_code='PERSISTENCE_UNKNOWN' FROM work_items w WHERE w.id=r.work_item_id AND idx=4;
    UPDATE daily_update_cycles c SET channels='{"pubs":{"status":"PARTIAL","error_code":"COMMIT_UNKNOWN"}}'
      FROM work_items w WHERE w.id=c.work_item_id AND idx=5;
    INSERT INTO sync_retry_queue SELECT id,'PUB_RETRY',gen_random_uuid() FROM work_items WHERE idx=6;
    INSERT INTO cron_state SELECT 'pub_rescrape:'||id,'{"backend_run_id":"active"}',now() FROM work_items WHERE idx=7;
    UPDATE work_items SET scraping_enabled=false WHERE idx=8;
    """)
    assert sql(PUB)=='0|0|[]'
    print('PASS 8 publication eligibility and active lease exclusions')

def seed_samai(days, pages=1):
    seed(2)
    sql(f"""
    UPDATE daily_source_attempts SET run_date=run_date-{days},error_code='SAMAI_STORED_BATCH_PENDING' WHERE source='samai';
    INSERT INTO daily_update_cycles SELECT w.id,a.run_date,w.owner_id,w.organization_id,
      '{{"acts":{{"status":"PENDING_UPSTREAM","token":"cycle-token"}}}}'
      FROM work_items w JOIN daily_source_attempts a ON w.id=a.work_item_id WHERE a.source='samai';
    INSERT INTO cron_state SELECT 'samai_replay_active:'||w.id::text||':'||c.run_date::text,
      jsonb_build_object('run',gen_random_uuid(),'organization',w.organization_id,'radicado',w.radicado,
        'cycle_token','cycle-token','snapshot_id',repeat('c',64),'source_complete',true,
        'inventory',jsonb_build_array(jsonb_build_object('source_act_id','item-1')),
        'prepared_at',now()-interval '{days} days 30 minutes','source_run_id','source-1','pages',{pages}),
      now()-interval '{days} days 30 minutes'
      FROM work_items w JOIN daily_update_cycles c ON c.work_item_id=w.id;
    INSERT INTO cron_state
      SELECT 'samai_replay:'||w.id::text||':'||(m.value->>'run')||':'||n,
      jsonb_build_object('run',m.value->>'run','page',n,'organization',w.organization_id,'cycle_token','cycle-token',
        'state','ready','snapshot_id',repeat('c',64)),
      m.updated_at FROM work_items w JOIN cron_state m ON m.key LIKE 'samai_replay_active:'||w.id||':%'
      CROSS JOIN generate_series(0,{pages-1}) n;
    """)

def test_samai():
    for days in [0,10]:
        seed_samai(days)
        assert sql(SAM.replace(ORG,FOREIGN))=='0|0|[]'
        race(SAM)
        assert sql("SELECT count(*) FROM net.http_request_queue")=='1'
        assert sql("SELECT count(*) FROM cron_state WHERE key LIKE 'samai_work_v1:%'")=='2'
        sql("UPDATE cron_state SET updated_at=now()-interval '1 hour'; TRUNCATE net.http_request_queue")
        assert sql(SAM)=='0|0|[]'
    print('PASS SAMAI one page per key, current apply and historical recover, 8 simultaneous workers')
    seed_samai(0,2)
    assert sql(SAM).startswith('1|1|')
    assert sql("SELECT body#>>'{_samai_stored_batch,page}' FROM net.http_request_queue")=='0'
    assert sql(SAM)=='0|0|[]'
    sql("""
    INSERT INTO net._http_response SELECT id,200 FROM net.http_request_queue;
    TRUNCATE net.http_request_queue;
    UPDATE cron_state SET value=value||'{"state":"done","receipt":{"ok":true,"verified":true}}' WHERE key LIKE 'samai_replay:%:0';
    UPDATE cron_state SET updated_at=now()-interval '1 hour';
    """)
    assert sql(SAM).startswith('1|1|')
    assert sql("SELECT body#>>'{_samai_stored_batch,page}' FROM net.http_request_queue")=='1'
    print('PASS SAMAI daily predecessor required before dispatching next page')
    seed_samai(10,3)
    check_retry_guard(SAM,'ACT_SCRAPE_RETRY')
    race(SAM)
    assert sql("SELECT count(*) FROM net.http_request_queue")=='1'
    assert sql("SELECT body#>>'{_samai_stored_batch,page}' FROM net.http_request_queue")=='2'
    assert sql(SAM)=='0|0|[]'
    sql("UPDATE cron_state SET updated_at=now()-interval '5 minutes' WHERE key LIKE 'samai_work_v1:%'")
    assert sql(SAM)=='0|0|[]'
    sql("""
    INSERT INTO net._http_response SELECT id,503 FROM net.http_request_queue;
    TRUNCATE net.http_request_queue;
    """)
    assert sql(SAM)=='0|0|[]'
    sql("UPDATE net._http_response SET status_code=200")
    assert sql(SAM)=='0|0|[]'
    sql("""
    INSERT INTO cron_state SELECT replace(key,'samai_replay:','samai_delivery:'),value||
      '{"state":"partial","receipt":{"verified":true,"error_count":1}}'::jsonb,now()
      FROM cron_state WHERE key LIKE 'samai_replay:%:2';
    """)
    assert sql(SAM)=='0|0|[]'
    sql("""UPDATE cron_state SET value=value||'{"state":"done","receipt":{"verified":true,"error_count":0}}'
      WHERE key LIKE 'samai_delivery:%:2'""")
    assert sql(SAM).startswith('2|1|')
    assert sql("SELECT body#>>'{_samai_stored_batch,page}' FROM net.http_request_queue")=='1'
    print('PASS historical pages wait for successful transport and verified application receipt')
    seed_samai(10)
    for guard in [
        "UPDATE work_items SET monitoring_enabled=false",
        "UPDATE daily_source_attempts SET status='SUCCESS'",
        "UPDATE daily_source_attempts SET error_code='PERSISTENCE_UNKNOWN'",
        "UPDATE cron_state SET value=value||'{\"cycle_token\":\"wrong\"}' WHERE key LIKE 'samai_replay:%'",
        "INSERT INTO sync_retry_queue SELECT id,'ACT_SCRAPE_RETRY',gen_random_uuid() FROM work_items",
        "UPDATE cron_state SET value=value||'{\"source_complete\":false}' WHERE key LIKE 'samai_replay_active:%'",
        "INSERT INTO cron_state SELECT replace(key,'samai_replay:','samai_delivery:'),value,now() FROM cron_state WHERE key LIKE 'samai_replay:%'",
        """INSERT INTO cron_state SELECT split_part(key,':',1)||':'||split_part(key,':',2)||':'||
          (now() AT TIME ZONE 'America/Bogota')::date, value||'{"finalization":{"result":{"ok":true}}}',now()
          FROM cron_state WHERE key LIKE 'samai_replay_active:%'""",
    ]:
        assert sql('BEGIN;'+guard+';'+SAM+'ROLLBACK;')=='0|0|[]',guard
    print('PASS 8 SAMAI replay and identity exclusions')

def test_late_delta():
    seed(3)
    sql("""
    UPDATE daily_source_attempts SET attempts=1,
      error_code=CASE source WHEN 'cpnu' THEN 'DELTA_CONFIRMATION_PENDING' ELSE 'SOURCE_INCOMPLETE' END,
      result=jsonb_build_object('ok',false,'provider_used',source,'work_item_id',work_item_id,
        'source_complete',false,'partial',true,'source_query_attempted',false,'inserted_count',0,'skipped_count',0,
        'code',CASE source WHEN 'cpnu' THEN 'DELTA_CONFIRMATION_PENDING' ELSE 'DELTA_SOURCE_INCOMPLETE' END);
    INSERT INTO daily_update_cycles SELECT work_item_id,run_date,owner_id,a.organization_id,
       '{"acts":{"status":"PARTIAL","error_code":"DELTA_SOURCE_INCOMPLETE"}}'
       FROM daily_source_attempts a JOIN work_items w ON w.id=a.work_item_id;
    """)
    assert sql(RUN)=='0|0|[]'
    sql("""
    INSERT INTO cron_state SELECT 'delta_verified_v1:'||w.id||':'||source,
      jsonb_build_object('organization_id',w.organization_id,'radicado',w.radicado,'source',source,'revision','0',
      'signature','verified','verified',source='cpnu','mode','pending_history'),now()
      FROM daily_source_attempts a JOIN work_items w ON w.id=a.work_item_id;
    """)
    assert set(sql(READ).splitlines())=={'cpnu|1','samai|1'}
    for clause in ["result=result||'{\"commit_uncertain\":true}'", "result=result||'{\"persistence_uncertain\":true}'",
                   "result=result||'{\"persistencia_completa\":false}'", "result=result||'{\"persistence_unknown\":[\"a\"]}'",
                   "result=result||'{\"source_query_attempted\":true}'", "result=result||'{\"code\":\"OTHER\"}'"]:
        assert sql("BEGIN; UPDATE daily_source_attempts SET "+clause+"; "+RUN+" ROLLBACK;")=='0|0|[]'
    assert sql(RUN).startswith('2|2|')
    assert sql(RUN)=='0|0|[]'
    assert sql("SELECT count(*) FROM daily_source_attempts WHERE attempts=1 AND status='PENDING'")=='3'
    print("PASS late CPNU + SAMAI only with matching delta context and no uncertainty")
    seed(1)
    sql("""
    UPDATE daily_source_attempts SET attempts=1,error_code='PENDING_UPSTREAM',
      result=jsonb_build_object('ok',false,'provider_used',source,'work_item_id',work_item_id,'result_code','PENDING_UPSTREAM',
        'source_complete',false,'partial',true,'source_query_attempted',false,'delta_revision','30','changed_rows',30,
        'persistencia_completa',false,'code','DELTA_MORE_CHANGES','source_run_id',null,'source_observed_at','instant');
    INSERT INTO daily_update_cycles SELECT work_item_id,run_date,owner_id,a.organization_id,
       '{"acts":{"status":"PENDING_UPSTREAM"}}'
       FROM daily_source_attempts a JOIN work_items w ON w.id=a.work_item_id;
    INSERT INTO cron_state SELECT 'delta_verified_v1:'||w.id||':'||source,
      jsonb_build_object('organization_id',w.organization_id,'radicado',w.radicado,'source',source,'revision','30',
      'signature','verified','verified',true,'observed','instant','run',null),now()
      FROM daily_source_attempts a JOIN work_items w ON w.id=a.work_item_id;
    """)
    for bad in ['{"revision":"29"}','{"run":"alien"}','{"verified":false}','{"observed":"other"}']:
        assert sql("BEGIN; UPDATE cron_state SET value=value||'"+bad+"'; "+RUN+" ROLLBACK;")=='0|0|[]'
    assert sql(RUN).startswith('1|1|')
    print("PASS only an acknowledged page matching the local cursor can continue")

def test():
    sql(SETUP)
    assert sql('\n'.join(INSTALL))==''
    seed(5)
    assert len(sql('\n'.join(INSTALL)).splitlines())==3
    assert sql('\n'.join(INSTALL))==''
    assert sql("SELECT count(*) FROM cron.job WHERE command LIKE '%__ORG__%'")=='0'
    assert sql("SELECT count(*) FROM cron.job")=='3'
    assert sql("SELECT string_agg(schedule,',' ORDER BY jobid) FROM cron.job")=='4-59/5 12-15 * * *,8-59/5 12-16 * * *,5-59/5 12-15 * * *'
    print('PASS installation requires organization, schedules match exactly and are idempotent')
    for stmt in (RUN,PUB,SAM):
        assert sql(stmt.replace(ORG,FOREIGN))=='0|0|[]'
    assert len(sql('BEGIN READ ONLY;'+READ+'COMMIT;').splitlines())==3
    assert sql('SELECT count(*) FROM cron_state')=='0'
    assert sql(RUN).startswith('5|2|')
    assert sql(RUN).startswith('3|2|')
    assert sql(RUN).startswith('1|1|')
    assert sql(RUN)=='0|0|[]'
    assert sql("SELECT count(distinct body->>'work_item_id') FROM net.http_request_queue")=='5'
    assert sql("SELECT count(*) FROM daily_source_attempts WHERE status='PENDING' AND attempts=2")=='5'
    print('PASS read only, eligibility, bounded batch, no changes to attempt counters, no duplicate dispatch')
    seed(2)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        list(executor.map(sql,[RUN]*8))
    assert sql("SELECT count(*) FROM net.http_request_queue")=='2'
    assert sql("SELECT count(*) FROM cron_state")=='4'
    print('PASS concurrent dispatchers')
    sql("UPDATE cron_state SET updated_at=now()-interval '10 minutes'")
    assert sql(RUN)=='0|0|[]'
    sql("INSERT INTO net._http_response SELECT id, CASE WHEN id%2=0 THEN 503 ELSE 200 END FROM net.http_request_queue; TRUNCATE net.http_request_queue")
    assert sql(RUN).startswith('1|1|')
    sql("UPDATE cron_state SET updated_at=now()-interval '10 minutes'; TRUNCATE net.http_request_queue")
    assert sql(RUN)=='0|0|[]'
    print('PASS in-flight guard, positive acknowledgment, 503 with no claim may be retried once')
    seed(1)
    sql(RUN)
    sql("UPDATE cron_state SET updated_at=now()-interval '10 minutes'; TRUNCATE net.http_request_queue")
    assert sql(RUN).startswith('1|1|')
    print('PASS lost pg_net queue before receipt')
    seed(20)
    sql("""
    UPDATE work_items SET monitoring_enabled=false WHERE idx=1;
    UPDATE work_items SET scraping_enabled=false WHERE idx=2;
    UPDATE work_items SET workflow_type='PETICION' WHERE idx=3;
    UPDATE work_items SET lifecycle_state='PAUSED' WHERE idx=4;
    UPDATE work_items SET deleted_at=now() WHERE idx=5;
    UPDATE work_items SET stage='FINALIZADO' WHERE idx=6;
    UPDATE work_items SET radicado=repeat('9',23) WHERE idx=7;
    UPDATE work_item_provider_enrollment SET enabled=false WHERE work_item_id=(SELECT id FROM work_items WHERE idx=8);
    INSERT INTO sync_retry_queue SELECT id,'ACT_SCRAPE_RETRY' FROM work_items WHERE idx=9;
    UPDATE daily_source_attempts a SET status=CASE idx WHEN 10 THEN 'SUCCESS' WHEN 11 THEN 'CLAIMED' ELSE 'FAILED' END
      FROM work_items w WHERE w.id=a.work_item_id AND idx BETWEEN 10 AND 12;
    UPDATE daily_source_attempts a SET attempts=3 FROM work_items w WHERE w.id=a.work_item_id AND idx=13;
    UPDATE daily_source_attempts a SET error_code='SOURCE_INCOMPLETE' FROM work_items w WHERE w.id=a.work_item_id AND idx=14;
    UPDATE daily_source_attempts a SET next_attempt_at=now()+interval '2 minutes' FROM work_items w WHERE w.id=a.work_item_id AND idx=15;
    UPDATE daily_source_attempts a SET result='{"persistence_unknown":["x"]}' FROM work_items w WHERE w.id=a.work_item_id AND idx=16;
    UPDATE daily_source_attempts a SET result='{"commit_uncertain":true}' FROM work_items w WHERE w.id=a.work_item_id AND idx=17;
    INSERT INTO daily_update_cycles SELECT id,(now() AT TIME ZONE 'America/Bogota')::date,owner_id,organization_id,
      CASE idx WHEN 18 THEN '{"acts":{"status":"STARTED"}}'::jsonb ELSE '{"acts":{"status":"PARTIAL","error_code":"PERSISTENCE_FAILED"}}'::jsonb END
      FROM work_items WHERE idx IN (18,19);
    INSERT INTO cron_state SELECT 'samai_replay_active:'||id||':'||(now() AT TIME ZONE 'America/Bogota')::date,'{}',now() FROM work_items WHERE idx=20;
    """)
    assert sql(RUN)=='0|0|[]'
    print('PASS 20 active-eligibility, budget, lifecycle, concurrency and persistence exclusions')
    test_late_delta()
    test_pubs()
    test_samai()
    seed(1)
    sql("UPDATE auto_sync_daily_ledger SET status='RUNNING',last_heartbeat_at=now()")
    assert sql(RUN)=='0|0|[]'
    sql("UPDATE auto_sync_daily_ledger SET status='PARTIAL';DELETE FROM vault.decrypted_secrets WHERE name='CRON_SERVICE_KEY'")
    assert sql(RUN)=='1|0|[]'
    assert sql("SELECT count(*) FROM cron_state")=='0'
    print('PASS running parent and missing vault guard')

if __name__=='__main__':
    with socket.socket() as s:
        s.bind(('127.0.0.1',0))
        port=s.getsockname()[1]
    base=Path(tempfile.mkdtemp(prefix='stored-synthetic-'))
    cluster=base/'data'
    sub(BIN/'initdb','-D',cluster,'-U','postgres','-E','UTF8','--locale=C','-A','trust')
    # The Windows server keeps pg_ctl's stdout pipe open after pg_ctl exits.
    subprocess.run([BIN/'pg_ctl','-D',cluster,'-l',base/'local.log','-o',f'-h 127.0.0.1 -p {port}','-w','start'],
        check=True, env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    try:
        test()
    finally:
        sub(BIN/'pg_ctl','-D',cluster,'-w','stop','-m','fast')
        assert base.parent.resolve()==Path(tempfile.gettempdir()).resolve() and base.name.startswith('stored-synthetic-')
        shutil.rmtree(base)

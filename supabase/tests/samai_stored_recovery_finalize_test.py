"""Isolated PostgreSQL integration: synthetic identities only, no providers.

Run against an EMPTY disposable database:
SAMAI_TEST_DSN='host=/tmp port=55439 dbname=postgres' python3 ..._test.py
"""
import json
import os
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
DSN = os.environ['SAMAI_TEST_DSN']
PSQL = ['psql', '-d', DSN, '-XAtq', '-v', 'ON_ERROR_STOP=1']
WI = '10000000-0000-4000-8000-000000000001'
RUN = '40000000-0000-4000-8000-000000000001'
TOKEN = '50000000-0000-4000-8000-000000000001'
CALL = f"select public.finalize_samai_stored_recovery('{WI}','{RUN}','{TOKEN}')"


def sql(value, check=True):
    p = subprocess.run([*PSQL, '-f', '-'], input=value, encoding='utf-8',
                       env={**os.environ, 'PGCLIENTENCODING': 'UTF8'}, capture_output=True)
    if check and p.returncode:
        raise AssertionError(p.stderr)
    return p


SCHEMA = """
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE work_items(id uuid primary key,owner_id uuid,organization_id uuid,
 radicado text,workflow_type text,monitoring_enabled boolean,scraping_enabled boolean,
 lifecycle_state text,deleted_at timestamptz,last_successful_sync_at timestamptz,
 last_synced_at timestamptz,updated_at timestamptz);
CREATE TABLE work_item_provider_enrollment(work_item_id uuid,provider_key text,scope text,enabled boolean);
CREATE TABLE cron_state(key text primary key,value jsonb,updated_at timestamptz default now());
CREATE TABLE daily_update_cycles(run_date date,work_item_id uuid,owner_id uuid,organization_id uuid,
 channels jsonb,updated_at timestamptz,primary key(run_date,work_item_id));
CREATE TABLE daily_source_attempts(run_date date,work_item_id uuid,source text,organization_id uuid,
 status text,attempts int,lease_token uuid,lease_expires_at timestamptz,next_attempt_at timestamptz,
 result jsonb,error_code text,created_at timestamptz,updated_at timestamptz,
 primary key(run_date,work_item_id,source));
CREATE TABLE work_item_acts(id uuid primary key,work_item_id uuid,organization_id uuid,
 is_archived boolean,hash_fingerprint text,source text,sources text[],act_date date,
 description text,raw_data jsonb,documentos jsonb,documentos_observados_en timestamptz,updated_at timestamptz,last_seen_at timestamptz,
 fecha_registro_source date);
CREATE TABLE work_item_sync_timeline(id uuid primary key,work_item_id uuid,organization_id uuid,
 sync_run_id uuid,provider text,providers text[],operation text,function_name text,
 adapter_version text,status text,error_code text,records_inserted int,records_skipped int,
 started_at timestamptz,finished_at timestamptz,metadata jsonb);
"""

SEED = f"""
TRUNCATE work_item_sync_timeline,work_item_acts,daily_source_attempts,daily_update_cycles,
 cron_state,work_item_provider_enrollment,work_items;
INSERT INTO work_items VALUES('{WI}','30000000-0000-4000-8000-000000000001',
 '20000000-0000-4000-8000-000000000001',repeat('0',23),'CPACA',true,true,'ACTIVE',null,null,null,now());
INSERT INTO work_item_provider_enrollment VALUES('{WI}','samai','ACTS',true);
INSERT INTO daily_update_cycles SELECT (now() AT TIME ZONE 'America/Bogota')::date-3,id,owner_id,organization_id,
 jsonb_build_object('acts',jsonb_build_object('status','FAILED','token','{TOKEN}',
 'error_code','WORKER_RESOURCE_LIMIT')),now() FROM work_items;
INSERT INTO daily_source_attempts SELECT run_date,work_item_id,'samai',organization_id,
 'PENDING',2,'60000000-0000-4000-8000-000000000001',null,now(),'{{"ok":false}}',
 'WORKER_RESOURCE_LIMIT',now(),now() FROM daily_update_cycles;
INSERT INTO work_item_acts(id,work_item_id,organization_id,is_archived,hash_fingerprint,source,sources)
 SELECT ('70000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
 '{WI}','20000000-0000-4000-8000-000000000001',false,'synthetic-fp-'||i,'samai',ARRAY['samai']
 FROM generate_series(1,64) i;
INSERT INTO cron_state SELECT 'samai_replay_active:{WI}:'||run_date::text,
 jsonb_build_object('run','{RUN}','observed',run_date::timestamptz+interval '12 hours',
 'expected',64,'pages',7,'radicado',repeat('0',23),'organization',organization_id),now()
 FROM daily_update_cycles;
INSERT INTO cron_state SELECT 'samai_replay:{WI}:{RUN}:'||p,
 jsonb_build_object('run','{RUN}','observed',c.run_date::timestamptz+interval '12 hours',
 'expected',64,'pages',7,'radicado',repeat('0',23),'organization',c.organization_id,'page',p,'state','done',
 'receipt',jsonb_build_object('ok',true,'verified',true,'batch_count',least(10,64-p*10),
 'inserted',0,'skipped',least(10,64-p*10),'observed',c.run_date::timestamptz+interval '12 hours',
 'trace','synthetic-trace-'||p,'errors','[]'::jsonb,'hearing_reviews','[]'::jsonb,
 'refs',(SELECT jsonb_agg(jsonb_build_object('id',a.id,'fingerprint',a.hash_fingerprint) ORDER BY a.id)
 FROM work_item_acts a WHERE split_part(a.hash_fingerprint,'-',3)::int>p*10
 AND split_part(a.hash_fingerprint,'-',3)::int<=least(64,(p+1)*10)))),now()
 FROM daily_update_cycles c CROSS JOIN generate_series(0,6) p;
"""


class Finalizer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sql(SCHEMA)
        sql((ROOT/'supabase/migrations/20261128183000_samai_stored_recovery_finalize.sql').read_text())
        sql((ROOT/'supabase/migrations/20261128183100_samai_stored_existing_confirmation.sql').read_text())
        sql((ROOT/'supabase/migrations/20261128183200_samai_stored_document_projection.sql').read_text())
        sql((ROOT/'supabase/migrations/20261128220000_samai_stored_legacy_identity.sql').read_text())

    def setUp(self):
        sql('DROP TRIGGER IF EXISTS synthetic_no_raw_update ON work_item_acts')
        sql(SEED)

    def document_fixture(self):
        act='70000000-0000-4000-8000-000000000001'
        sql(f"""UPDATE work_item_acts SET act_date='2026-01-01',description='Synthetic act',
         documentos=jsonb_build_array(jsonb_build_object('id','synthetic-document','url','https://example.invalid/a.pdf',
          'metadata_variants',jsonb_build_array(jsonb_build_object('legacy',repeat('x',4*1024*1024))))),
         raw_data=jsonb_build_object('indice','00001','origen_indice','00001','actuacion','Synthetic act','anotacion','Índice: 1',
          'documentos',jsonb_build_array(jsonb_build_object('id','synthetic-document','url','https://example.invalid/a.pdf',
           'metadata_variants','[{{"legacy":true}},{{"legacy":true,"extra":"retain"}}]'::jsonb))),
         documentos_observados_en='2026-01-01T12:00:00Z' WHERE id='{act}';
         CREATE OR REPLACE FUNCTION synthetic_no_raw_update() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'LEGAL_RAW_UPDATE_FORBIDDEN'; END $$;
         CREATE TRIGGER synthetic_no_raw_update BEFORE UPDATE OF raw_data ON work_item_acts
          FOR EACH ROW EXECUTE FUNCTION synthetic_no_raw_update();""")
        inv=json.dumps({'stored_read_only':True,'sha256':'a'*64,'path':'/stored/actuaciones/1/inventory?numero_radicacion='+'0'*23+'&snapshot_id='+'b'*64})
        args=f"'{WI}','{act}','synthetic-fp-1','2026-01-01','1','samai_actuaciones:1','10','{inv}'::jsonb"
        projected=json.loads(sql(f'SELECT public.read_samai_stored_act_documents({args})').stdout)
        return act,args,projected

    def merge_documents(self,args,version,documents,check=True):
        value=json.dumps(documents,ensure_ascii=False).replace("'","''")
        return sql(f"SELECT public.merge_samai_stored_act_documents({args},'{version}','{value}'::jsonb,'2026-01-02T12:00:00Z')",check)

    def test_document_history_stays_in_db_and_is_preserved_without_raw_update(self):
        act,args,projection=self.document_fixture()
        self.assertLess(len(json.dumps(projection)),5000)
        before=sql(f"SELECT md5(raw_data::text) FROM work_item_acts WHERE id='{act}'").stdout
        docs=[{**projection['row']['documentos'][0],'__samai_stored_slots':['c:0','r:0'],
               'descarga_observado_en':'2026-01-02T12:00:00Z','descarga_estado':'pendiente',
               'metadata_variants':[{'new_observation':True}]}]
        first=json.loads(self.merge_documents(args,projection['version'],docs).stdout)
        self.assertTrue(first['original_raw_preserved'])
        self.assertEqual(len(first['documentos']),1)
        self.assertNotIn('metadata_variants',first['documentos'][0])
        self.assertLess(len(json.dumps(first)),3000)
        self.assertEqual(sql(f"SELECT md5(raw_data::text) FROM work_item_acts WHERE id='{act}'").stdout,before)
        self.assertEqual(sql(f"SELECT jsonb_array_length(documentos->0->'metadata_variants') FROM work_item_acts WHERE id='{act}'").stdout.strip(),'4')
        self.assertEqual(sql(f"SELECT length(documentos#>>'{{0,metadata_variants,0,legacy}}') FROM work_item_acts WHERE id='{act}'").stdout.strip(),str(4*1024*1024))
        self.assertEqual(sql(f"SELECT documentos::text NOT LIKE '%__samai_stored_slots%' FROM work_item_acts WHERE id='{act}'").stdout.strip(),'t')
        # A lost response can be retried only after a fresh version read. The
        # same descriptor/evidence produces no further row update or history.
        replay=json.loads(sql(f'SELECT public.read_samai_stored_act_documents({args})').stdout)
        self.merge_documents(args,replay['version'],docs)
        self.assertEqual(sql(f"SELECT xmin::text FROM work_item_acts WHERE id='{act}'").stdout.strip(),replay['version'])

    def test_document_projection_conflict_missing_history_and_misassociation_refuse(self):
        act,args,p=self.document_fixture()
        good={**p['row']['documentos'][0],'__samai_stored_slots':['c:0','r:0']}
        missing={**good,'__samai_stored_slots':['c:0']}
        self.assertIn('SLOT_MISSING',self.merge_documents(args,p['version'],[missing],False).stderr)
        wrong={**good,'id':'different-document','url':'https://example.invalid/different.pdf'}
        self.assertIn('ASSOCIATION_UNVERIFIED',self.merge_documents(args,p['version'],[wrong],False).stderr)
        # A shared folder/generic URL cannot override conflicting stable ids;
        # missing SHA/token proof must fail closed, not SQL-NULL-open.
        wrong={**good,'id':'different-document'}
        self.assertIn('ASSOCIATION_UNVERIFIED',self.merge_documents(args,p['version'],[wrong],False).stderr)
        sql(f"UPDATE work_item_acts SET updated_at=now() WHERE id='{act}'")
        self.assertEqual(self.merge_documents(args,p['version'],[good]).stdout.strip(),'')

    def test_concurrent_document_merges_have_one_owner_and_no_history_loss(self):
        act,args,p=self.document_fixture()
        docs=[{**p['row']['documentos'][0],'__samai_stored_slots':['c:0','r:0']}]
        value=json.dumps(docs).replace("'","''")
        call=f"SELECT public.merge_samai_stored_act_documents({args},'{p['version']}','{value}'::jsonb,'2026-01-02T12:00:00Z')"
        children=[subprocess.Popen([*PSQL,'-c',call],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True) for _ in range(2)]
        results=[c.communicate(timeout=30) for c in children]
        for child,(_,err) in zip(children,results):self.assertEqual(child.returncode,0,err)
        self.assertEqual(sum(bool(out.strip()) for out,_ in results),1)
        self.assertEqual(sql(f"SELECT jsonb_array_length(documentos->0->'metadata_variants') FROM work_item_acts WHERE id='{act}'").stdout.strip(),'3')

    def test_document_projection_requires_exact_identity_and_service_role(self):
        _,args,_=self.document_fixture()
        self.assertEqual(sql('SELECT public.read_samai_stored_act_documents('+args.replace('synthetic-fp-1','wrong')+')').stdout.strip(),'')
        self.assertIn('permission denied',sql('SET ROLE authenticated; SELECT public.read_samai_stored_act_documents('+args+')',False).stderr)
        sql('UPDATE work_items SET scraping_enabled=false')
        self.assertEqual(sql('SELECT public.read_samai_stored_act_documents('+args+')').stdout.strip(),'')

    def test_legacy_document_origin_requires_both_source_and_retained_evidence(self):
        act = '70000000-0000-4000-8000-000000000001'
        idx, snapshot, radicado = '1', 'b' * 64, '0' * 23
        descriptor = {'id': 'original', 'sha256': 'c' * 64, 'radicado': radicado, 'indice_actuacion': '00001'}
        ref = {'path': f'/stored/actuaciones/1/inventory?numero_radicacion={radicado}&snapshot_id={snapshot}',
               'sha256': 'a' * 64, 'stored_read_only': True, 'document_count': 1}
        native = {'source_act_id': 'samai_actuaciones:1', 'source_row_version': '10', 'raw_inventory_ref': ref}
        entry = {'indice': idx, 'fecha': '2026-01-01', 'fecha_registro': '2026-01-02', 'actuacion': 'Synthetic',
                 'anotacion': 'Retained annotation', 'raw_data': native, 'documentos': [descriptor]}
        sql(f"""UPDATE work_item_acts SET act_date='2026-01-01', fecha_registro_source='2026-01-02',
          description='Synthetic - Retained annotation', raw_data='{{"actuacion":"Synthetic","anotacion":"Retained annotation"}}',
          documentos='{json.dumps([descriptor])}' WHERE id='{act}';
          UPDATE cron_state SET value=value||jsonb_build_object('snapshot_id','{snapshot}',
            'inventory','[{{"source_act_id":"samai_actuaciones:1","row_version":"10"}}]'::jsonb)
            WHERE key LIKE 'samai_replay_active:%';""")
        page = f'samai_replay:{WI}:{RUN}:0'
        args = f"'{WI}','{act}','synthetic-fp-1','2026-01-01','1','samai_actuaciones:1','10','{json.dumps(ref)}'"
        def read(current):
            sql(f"""UPDATE cron_state SET value=value||jsonb_build_object('state','running','snapshot_id','{snapshot}',
              'rows','{json.dumps([current])}'::jsonb) WHERE key='{page}'""")
            return sql(f"SELECT public.read_samai_stored_act_documents({args})#>>'{{row,raw_data,origen_indice}}'").stdout.strip()

        self.assertEqual(read(entry), idx)
        self.assertEqual(read({**entry, 'documentos': [{**descriptor, 'sha256': 'd' * 64}]}), '')
        self.assertEqual(read({**entry, 'documentos': [{**descriptor, 'indice_actuacion': '2'}]}), '')
        self.assertEqual(read({**entry, 'anotacion': 'Different annotation'}), '')
        self.assertEqual(sql(f"SELECT raw_data ? 'origen_indice' FROM work_item_acts WHERE id='{act}'").stdout.strip(), 'f')

    def result(self):
        return json.loads(sql(CALL).stdout)

    def refuse(self, marker):
        result = sql(CALL, False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(marker, result.stderr)
        self.assertEqual(sql("select count(*) from work_item_sync_timeline").stdout.strip(), '0')
        self.assertEqual(sql("select status from daily_source_attempts").stdout.strip(), 'PENDING')

    def test_all_seven_legacy_receipts_finalize_once_without_reprocessing(self):
        first = self.result()
        self.assertEqual(first['verified_count'], 64)
        self.assertEqual(first['skipped_count'], 64)
        self.assertEqual(first['inserted_count'], 0)
        self.assertFalse(first['source_query_attempted'])
        self.assertTrue(self.result()['cached'])
        self.assertEqual(sql("select count(*) from work_item_sync_timeline").stdout.strip(), '1')
        self.assertEqual(sql("select count(*) from work_item_acts").stdout.strip(), '64')
        self.assertEqual(sql("select attempts from daily_source_attempts").stdout.strip(), '2')
        self.assertEqual(sql("select last_successful_sync_at=date_trunc('day',last_successful_sync_at)+interval '12 hours' from work_items").stdout.strip(), 't')
        self.assertEqual(sql("select count(*) from daily_update_cycles where run_date=(now() AT TIME ZONE 'America/Bogota')::date").stdout.strip(),'0')
        self.assertEqual(sql("select value->'finalization'->'prior_attempt'->>'error_code' from cron_state where key like 'samai_replay_active:%'").stdout.strip(),'WORKER_RESOURCE_LIMIT')

    def test_missing_page_remains_pending(self):
        sql("delete from cron_state where key like '%:6'")
        self.refuse('PAGE_SET_MISMATCH')

    def test_empty_certified_source_has_no_fake_act_and_is_complete(self):
        sql("delete from work_item_acts; delete from cron_state where key not like 'samai_replay_active:%'; update cron_state set value=value||'{\"expected\":0,\"pages\":0,\"source_complete\":true,\"inventory\":[]}'::jsonb")
        result=self.result()
        self.assertEqual(result['verified_count'],0)
        self.assertEqual(result['result_code'],'SUCCESS_EMPTY')
        self.assertEqual(sql("select status from work_item_sync_timeline").stdout.strip(),'empty')
        self.assertEqual(sql("select count(*) from work_item_acts").stdout.strip(),'0')

    def test_interrupted_last_page_resumes_and_finalizes_without_replaying_other_pages(self):
        sql("update cron_state set value=jsonb_set(value,'{state}','\"running\"') where key like '%:6'")
        self.refuse('PAGE_INCOMPLETE')
        sql("update cron_state set value=jsonb_set(value,'{state}','\"done\"') where key like '%:6'")
        self.assertEqual(self.result()['verified_pages'],7)
        self.assertEqual(sql("select count(*) from work_item_acts").stdout.strip(),'64')

    def test_new_native_inventory_rejects_a_missing_origin(self):
        sql("update cron_state set value=value||'{\"snapshot_id\":\"synthetic-version\",\"inventory\":[]}'::jsonb where key like 'samai_replay_active:%'")
        self.refuse('PAGE_INCOMPLETE')

    def test_running_or_failed_page_remains_pending(self):
        sql("update cron_state set value=jsonb_set(value,'{state}','\"running\"') where key like '%:6'")
        self.refuse('PAGE_INCOMPLETE')

    def test_mutated_snapshot_or_wrong_identity_refuses(self):
        sql("update cron_state set value=jsonb_set(value,'{organization}','\"20000000-0000-4000-8000-000000000002\"') where key like '%:6'")
        self.refuse('PAGE_INCOMPLETE')

    def test_changed_persisted_fingerprint_refuses(self):
        sql("update work_item_acts set hash_fingerprint='changed' where hash_fingerprint='synthetic-fp-64'")
        self.refuse('PERSISTENCE_MISMATCH')

    def test_duplicate_references_refuse(self):
        sql("update cron_state set value=jsonb_set(value,'{receipt,refs,0}',(select value#>'{receipt,refs,0}' from cron_state where key like '%:0')) where key like '%:6'")
        self.refuse('REFERENCE_DUPLICATE')

    def test_active_or_replaced_owner_cannot_be_finalized(self):
        sql("update daily_source_attempts set status='CLAIMED',lease_expires_at=now()+interval '3 minutes'")
        sql("update daily_source_attempts set status='PENDING',lease_expires_at=null")
        sql("update daily_update_cycles set channels=jsonb_set(channels,'{acts,token}',to_jsonb(gen_random_uuid()::text))")
        self.refuse('FENCED')

    def test_inflight_attempt_is_not_replaced(self):
        sql("update daily_source_attempts set status='CLAIMED',lease_expires_at=now()+interval '3 minutes'")
        result=sql(CALL,False)
        self.assertIn('ACTIVE_ATTEMPT',result.stderr)
        self.assertEqual(sql("select status from daily_source_attempts").stdout.strip(),'CLAIMED')

    def test_effect_review_stays_separate_and_visible(self):
        sql("update cron_state set value=jsonb_set(value,'{receipt,hearing_reviews}','[{\"code\":\"HEARING_SUSPENSION_TARGET_UNVERIFIED\"}]') where key like '%:0'")
        result=self.result()
        self.assertEqual(result['effects_status'],'REVIEW_REQUIRED')
        self.assertFalse(result['ok'])
        self.assertTrue(result['partial'])
        self.assertTrue(result['source_complete'])
        self.assertTrue(result['persistencia_completa'])
        self.assertTrue(result['hearing_document_review']['only_unresolved_effect'])
        self.assertEqual(sql("select status from daily_source_attempts").stdout.strip(),'FAILED')
        self.assertEqual(sql("select channels#>>'{acts,status}' from daily_update_cycles").stdout.strip(),'PARTIAL')
        self.assertEqual(sql("select channels#>>'{acts,effects_status}' from daily_update_cycles").stdout.strip(),'REVIEW_REQUIRED')
        self.assertEqual(sql("select jsonb_array_length(metadata->'hearing_reviews') from work_item_sync_timeline").stdout.strip(),'1')

    def test_commit_failure_rolls_back_all_projections(self):
        sql("create function fail_timeline() returns trigger language plpgsql as $$ begin raise exception 'SYNTHETIC_WRITE_FAILURE'; end $$; create trigger fail_before before insert on work_item_sync_timeline for each row execute function fail_timeline()")
        try:
            self.refuse('SYNTHETIC_WRITE_FAILURE')
        finally:
            sql("drop trigger fail_before on work_item_sync_timeline; drop function fail_timeline()")

    def test_concurrent_finalizers_replay_same_committed_receipt(self):
        # Force both callers into the original shared-lock upgrade hazard:
        # a third transaction owns the manifest before either caller starts.
        blocker=subprocess.Popen([*PSQL,'-c',
          "begin; select key from cron_state where key like 'samai_replay_active:%' for update; select pg_sleep(0.5); commit"],
          stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        while 'samai_replay_active:' not in blocker.stdout.readline():
            if blocker.poll() is not None:self.fail('barrier transaction failed')
        a=subprocess.Popen([*PSQL,'-c',CALL],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        b=subprocess.Popen([*PSQL,'-c',CALL],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        ar,ae=a.communicate(); br,be=b.communicate()
        blocker.communicate()
        self.assertEqual(a.returncode,0,ae); self.assertEqual(b.returncode,0,be)
        self.assertEqual(json.loads(ar)['timeline_id'],json.loads(br)['timeline_id'])
        self.assertEqual(sql("select count(*) from work_item_sync_timeline").stdout.strip(),'1')

    def test_late_original_completion_token_is_replaced(self):
        self.result()
        self.assertEqual(sql(f"select channels#>>'{{acts,token}}'<>'{TOKEN}' from daily_update_cycles").stdout.strip(),'t')
        self.assertEqual(sql(f"with late as (update daily_update_cycles set channels=jsonb_set(channels,'{{acts,status}}','\"FAILED\"') where channels#>>'{{acts,token}}'='{TOKEN}' returning 1) select count(*) from late").stdout.strip(),'0')

    def test_canonical_stale_recovery_without_token_finalizes_original_day(self):
        sql("""update daily_update_cycles set channels=jsonb_set(channels,'{acts}',
          (channels->'acts')-'token'||jsonb_build_object('error_code','DAILY_ADMISSION_STALE_RECOVERED',
          'trace_id','synthetic-original-trace','started_at',run_date::timestamptz+interval '12 hours',
          'finished_at',run_date::timestamptz+interval '13 hours','stale_recovery',jsonb_build_object(
          'at',run_date::timestamptz+interval '13 hours','trace_id','synthetic-recovery-trace',
          'previous_trace_id','synthetic-original-trace')))""")
        no_token_call=CALL.replace("'"+TOKEN+"'",'NULL')
        result=json.loads(sql(no_token_call).stdout)
        self.assertEqual(result['verified_count'],64)
        self.assertEqual(sql("select channels->'acts'?'token' from daily_update_cycles").stdout.strip(),'f')
        self.assertEqual(sql("select channels#>>'{acts,status}' from daily_update_cycles").stdout.strip(),'DONE')
        self.assertTrue(json.loads(sql(no_token_call).stdout)['cached'])
        self.assertEqual(sql("select count(*) from work_item_sync_timeline").stdout.strip(),'1')

    def test_missing_token_without_canonical_invalidation_proof_refuses(self):
        sql("update daily_update_cycles set channels=jsonb_set(channels,'{acts}',(channels->'acts')-'token')")
        result=sql(CALL.replace("'"+TOKEN+"'",'NULL'),False)
        self.assertIn('SAMAI_RECOVERY_FENCED',result.stderr)
        self.assertEqual(sql("select status from daily_source_attempts").stdout.strip(),'PENDING')

    def test_missing_token_with_incomplete_stale_proof_refuses(self):
        sql("update daily_update_cycles set channels=jsonb_set(channels,'{acts}',(channels->'acts')-'token'||'{\"error_code\":\"DAILY_ADMISSION_STALE_RECOVERED\",\"stale_recovery\":{}}'::jsonb)")
        result=sql(CALL.replace("'"+TOKEN+"'",'NULL'),False)
        self.assertIn('SAMAI_RECOVERY_FENCED',result.stderr)
        self.assertEqual(sql("select count(*) from work_item_sync_timeline").stdout.strip(),'0')

    def test_authenticated_caller_has_no_execute_privilege(self):
        result=sql('set role authenticated; '+CALL,False)
        self.assertIn('permission denied',result.stderr)

    def test_unchanged_large_inventory_is_confirmed_without_transferring_variants(self):
        sql("update work_item_acts set act_date='2026-01-01',description='Actuación sintética',raw_data='{\"indice\":\"64\",\"origen_indice\":\"64\",\"anotacion\":\"Texto sintético\"}',documentos=jsonb_build_array(jsonb_build_object('id','doc','url','https://example.invalid/document.pdf','metadata_variants',jsonb_build_array(repeat('x',4194304)))) where hash_fingerprint='synthetic-fp-64'")
        before=sql("select encode(sha256(convert_to(documentos::text,'UTF8')),'hex') from work_item_acts where hash_fingerprint='synthetic-fp-64'").stdout.strip()
        ref={'path':'/stored/actuaciones/64/inventory?numero_radicacion='+'0'*23+'&snapshot_id='+'a'*64,
             'sha256':'b'*64,'document_count':1,'stored_read_only':True}
        call=f"select confirm_samai_stored_act('{WI}','70000000-0000-4000-8000-000000000064','synthetic-fp-64','Actuación sintética','2026-01-01','64','samai_actuaciones:64','7','{json.dumps(ref)}','[{{\"id\":\"doc\",\"url\":\"https://example.invalid/document.pdf\"}}]')"
        original_version=sql("select xmin::text from work_item_acts where hash_fingerprint='synthetic-fp-64'").stdout
        result=sql(call).stdout
        self.assertEqual(json.loads(result)['id'],'70000000-0000-4000-8000-000000000064')
        self.assertLess(len(result),2000)
        self.assertEqual(sql("select encode(sha256(convert_to(documentos::text,'UTF8')),'hex') from work_item_acts where hash_fingerprint='synthetic-fp-64'").stdout.strip(),before)
        version=sql("select xmin::text from work_item_acts where hash_fingerprint='synthetic-fp-64'").stdout
        self.assertEqual(version,original_version)
        self.assertEqual(sql(call).returncode,0)
        self.assertEqual(sql("select xmin::text from work_item_acts where hash_fingerprint='synthetic-fp-64'").stdout,version)
        self.assertEqual(sql(call.replace('Actuación sintética','Different content')).stdout.strip(),'')
        self.assertEqual(sql(call.replace('synthetic-fp-64','wrong-fingerprint')).stdout.strip(),'')
        self.assertEqual(sql(call.replace('https://example.invalid/document.pdf','https://example.invalid/another.pdf')).stdout.strip(),'')
        sql("update work_item_acts set source=null,sources='{}' where hash_fingerprint='synthetic-fp-64'")
        self.assertEqual(sql(call).stdout.strip(),'')


if __name__=='__main__':
    unittest.main(verbosity=2)

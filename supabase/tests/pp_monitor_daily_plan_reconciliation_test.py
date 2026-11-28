"""Local PostgreSQL regression of negative PP daily-plan reconciliation.

Only synthetic identities are used. No provider, production, HTTP, or scraper
calls are made. Run against an EMPTY disposable database, explicitly local:
 PP_PLAN_TEST_DSN='host=/tmp port=55439 dbname=pp_plan_test' python3 this_file.py

PP_PLAN_MIGRATION and PP_PLAN_BASELINE may point to local worktree SQL during
review. The latter installs the exact prior finish_public_monitor_item body.
"""
import json
import os
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
DSN = os.environ['PP_PLAN_TEST_DSN']
if not any(marker in DSN for marker in ('host=/tmp', 'host=127.0.0.1', 'host=localhost')):
    raise RuntimeError('PP_PLAN_TEST_DSN must explicitly select a local disposable database')
MIGRATION = Path(os.environ.get('PP_PLAN_MIGRATION',
    ROOT / 'supabase/migrations/20261128210000_pp_monitor_daily_plan_reconciliation.sql'))
BASELINE = Path(os.environ.get('PP_PLAN_BASELINE',
    ROOT / 'supabase/tests/fixtures/pp_monitor_finish_baseline.sql'))
ROLLBACK = Path(os.environ.get('PP_PLAN_ROLLBACK',
    ROOT / 'supabase/rollbacks/20261128210000_pp_monitor_daily_plan_reconciliation.sql'))
WI = '10000000-0000-4000-8000-000000000001'
ORG = '20000000-0000-4000-8000-000000000001'
OWNER = '30000000-0000-4000-8000-000000000001'
RUN = '40000000-0000-4000-8000-000000000001'
TOKEN = '50000000-0000-4000-8000-000000000001'
BACKEND = '60000000-0000-4000-8000-000000000001'
LEASE = '70000000-0000-4000-8000-000000000001'
TRACE = 'synthetic-pp-admission-trace'
RAD = '0' * 23


def sql(value, check=True):
    proc = subprocess.run(['psql', DSN, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c',
                          "SET request.jwt.claim.role='service_role';" + value],
                          text=True, capture_output=True)
    if check and proc.returncode:
        raise AssertionError(proc.stderr)
    return proc


def literal(value):
    return "'" + json.dumps(value, ensure_ascii=False).replace("'", "''") + "'::jsonb"


SCHEMA = """
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
 SELECT current_setting('request.jwt.claim.role',true) $$;
CREATE TABLE public.work_items(id uuid PRIMARY KEY,owner_id uuid,organization_id uuid,
 radicado text,workflow_type text,monitoring_enabled boolean,scraping_enabled boolean,
 lifecycle_state text,deleted_at timestamptz);
CREATE TABLE public.work_item_provider_enrollment(work_item_id uuid,provider_key text,
 scope text,enabled boolean,organization_id uuid);
CREATE TABLE public.work_item_acts(id uuid PRIMARY KEY,raw_data jsonb);
CREATE TABLE public.work_item_publicaciones(id uuid PRIMARY KEY,raw_data jsonb);
CREATE FUNCTION public.forbid_legal_record_write() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'SYNTHETIC_LEGAL_WRITE_FORBIDDEN'; END $$;
CREATE TRIGGER no_act_write BEFORE INSERT OR UPDATE OR DELETE ON public.work_item_acts
 FOR EACH ROW EXECUTE FUNCTION public.forbid_legal_record_write();
CREATE TRIGGER no_publication_write BEFORE INSERT OR UPDATE OR DELETE ON public.work_item_publicaciones
 FOR EACH ROW EXECUTE FUNCTION public.forbid_legal_record_write();
"""


class PpPlanReconciliation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sql(SCHEMA)
        old = (ROOT / 'supabase/migrations/20260825193301_76dd0e16-892d-46e8-a16c-e26e3387082e.sql').read_text()
        sql(old[old.index('CREATE TABLE public.estados_monitor_runs'):
                old.index('CREATE TABLE public.source_coverage_weekly_baselines')])
        sql((ROOT / 'drizzle/migrations/0046_public_monitor_durable.sql').read_text())
        sql((ROOT / 'drizzle/migrations/0093_daily_update_admission.sql').read_text())
        sql((ROOT / 'supabase/tests/fixtures/pp_daily_finish_baseline.sql').read_text())
        sql(BASELINE.read_text())
        baseline_hash = sql("SELECT md5(pg_get_functiondef('public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure))").stdout.strip()
        if baseline_hash != '7effcf920323c950190ffffc4857b068':
            raise AssertionError('The synthetic harness must install the exact observed baseline function')
        cls.original_monitor_acl = sql("SELECT proacl::text FROM pg_proc WHERE oid='public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'::regprocedure").stdout
        cls.original_finish = sql("SELECT pg_get_functiondef('public.finish_daily_update(date,uuid,text,uuid,text,text)'::regprocedure)").stdout
        daily_hash = sql("SELECT md5(pg_get_functiondef('public.finish_daily_update(date,uuid,text,uuid,text,text)'::regprocedure))").stdout.strip()
        if daily_hash != 'fa7790e0502736c0257ba0a1d0cbf191':
            raise AssertionError('The canonical daily finisher must match the exact observed production body')
        sql(MIGRATION.read_text())

    def setUp(self):
        sql('TRUNCATE estados_monitor_run_items,estados_monitor_runs,daily_update_cycles,'
            'work_item_provider_enrollment,work_items CASCADE')
        self.day = sql("SELECT (now() AT TIME ZONE 'America/Bogota')::date").stdout.strip()
        self.start = sql("SELECT (now() AT TIME ZONE 'America/Bogota')::date-14").stdout.strip()
        self.observed = sql("SELECT to_char(now()-interval '1 minute',"
                            "'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')").stdout.strip()
        self.result = {
            'work_item_id': WI, 'source_only': 'publicaciones', 'daily_trace_id': TRACE,
            'source_observed_at': self.observed, 'source_complete': True,
            'pp_window': {'from': self.start, 'to': self.day,
                          'daily_plan_complete': False, 'outcome': 'SUCCESS_EMPTY'},
            'backend_trace': {'backend_run_id': BACKEND, 'native_daily_run_id': BACKEND,
                'consulta_completa': True, 'consulta_completa_plan_diario': False,
                'ventana_solicitada': {'desde': self.start, 'hasta': self.day},
                'intento_observado_en': self.observed},
        }
        sql(f"""INSERT INTO work_items VALUES('{WI}','{OWNER}','{ORG}','{RAD}','CGP',true,true,'ACTIVE',null);
         INSERT INTO work_item_provider_enrollment VALUES('{WI}','publicaciones','PUBS',true,'{ORG}');
         INSERT INTO daily_update_cycles(run_date,work_item_id,owner_id,organization_id,channels)
         VALUES('{self.day}','{WI}','{OWNER}','{ORG}',jsonb_build_object('pubs',jsonb_build_object(
          'status','DONE','token','{TOKEN}','trace_id','{TRACE}','started_at',now()-interval '2 minutes',
          'finished_at',now()-interval '20 seconds','original_warning','synthetic-prior-evidence'),
          'acts',jsonb_build_object('status','DONE','trace_id','synthetic-acts-trace')));
         INSERT INTO estados_monitor_runs(id,channel,run_date) VALUES('{RUN}','publicaciones','{self.day}');
         INSERT INTO estados_monitor_run_items(run_id,work_item_id,ordinal,status,claimed_at,finished_at,
          error_code,result,attempts,lease_token) VALUES('{RUN}','{WI}',1,'FAILED',
          now()-interval '30 seconds',now()-interval '10 seconds','PP_DAILY_PLAN_UNVERIFIED',
          {literal(self.result)},3,'{LEASE}');
        """)

    def call(self, result=None, lease=LEASE, check=True):
        value = self.result if result is None else result
        return sql(f"SELECT public.reconcile_pp_daily_plan_negative('{RUN}','{WI}','{lease}',{literal(value)})", check)

    def hook(self, lease=LEASE, success=False, retryable=False, result=None, code='PP_DAILY_PLAN_UNVERIFIED'):
        value = self.result if result is None else result
        return sql(f"SELECT public.finish_public_monitor_item('{RUN}','{WI}','{lease}',"
            f"{str(success).lower()},{str(retryable).lower()},'{code}',{literal(value)})")

    def cycle(self):
        return json.loads(sql('SELECT channels FROM daily_update_cycles').stdout)

    def persist_result(self):
        sql(f'UPDATE estados_monitor_run_items SET result={literal(self.result)}')

    def unchanged_on_refusal(self):
        before = sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout
        self.assertEqual(self.call().stdout.strip(), 'f')
        self.assertEqual(sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout, before)

    def test_negative_native_proof_reconciles_done_to_partial_and_preserves_evidence(self):
        before_acts = self.cycle()['acts']
        self.assertEqual(self.call().stdout.strip(), 't')
        pubs = self.cycle()['pubs']
        self.assertEqual(pubs['status'], 'PARTIAL')
        self.assertEqual(pubs['error_code'], 'PP_DAILY_PLAN_UNVERIFIED')
        self.assertEqual(pubs['original_warning'], 'synthetic-prior-evidence')
        self.assertEqual(pubs['token'], TOKEN)
        audit = pubs['pp_daily_plan_reconciliation']
        self.assertEqual(audit['previous_status'], 'DONE')
        self.assertEqual(audit['source_observed_at'], self.observed)
        self.assertEqual(audit['backend_run_id'], BACKEND)
        self.assertEqual(audit['monitor_run_id'], RUN)
        self.assertFalse(audit['reconciliation_source_query_attempted'])
        self.assertFalse(audit['positive_completion_certified'])
        self.assertEqual(self.cycle()['acts'], before_acts)
        self.assertEqual(sql('SELECT count(*) FROM work_item_acts').stdout.strip(), '0')
        self.assertEqual(sql('SELECT count(*) FROM work_item_publicaciones').stdout.strip(), '0')

    def test_finish_daily_update_function_is_byte_identical(self):
        after = sql("SELECT pg_get_functiondef('public.finish_daily_update(date,uuid,text,uuid,text,text)'::regprocedure)").stdout
        self.assertEqual(after, self.original_finish)

    def test_native_complete_plan_is_not_downgraded(self):
        self.result['pp_window']['daily_plan_complete'] = True
        self.result['backend_trace']['consulta_completa_plan_diario'] = True
        self.persist_result()
        self.unchanged_on_refusal()

    def test_missing_or_deduplicated_native_evidence_is_not_reconciled(self):
        for name in ('daily_trace_id', 'backend_trace', 'source_observed_at', 'pp_window'):
            with self.subTest(field=name):
                original = self.result.pop(name)
                self.persist_result()
                self.unchanged_on_refusal()
                self.result[name] = original
        self.result.pop('backend_trace')
        self.result.update({'deduplicated': True, 'code': 'DAILY_UPDATE_ALREADY_STARTED'})
        self.persist_result()
        self.unchanged_on_refusal()

    def test_different_trace_work_item_native_run_and_observation_are_refused(self):
        variants = [
            ('daily_trace_id', 'synthetic-other-trace'),
            ('work_item_id', '10000000-0000-4000-8000-000000000002'),
            ('source_only', 'samai_estados'),
        ]
        for key, value in variants:
            with self.subTest(field=key):
                original = self.result[key]
                self.result[key] = value
                self.persist_result()
                self.unchanged_on_refusal()
                self.result[key] = original
        for key, value in [('native_daily_run_id', '60000000-0000-4000-8000-000000000002'),
                           ('backend_run_id', 'not-a-run'), ('consulta_completa', False),
                           ('intento_observado_en', '2026-01-01T12:00:00Z')]:
            with self.subTest(native_field=key):
                original = self.result['backend_trace'][key]
                self.result['backend_trace'][key] = value
                self.persist_result()
                self.unchanged_on_refusal()
                self.result['backend_trace'][key] = original

    def test_stale_or_wrong_window_cannot_downgrade_the_current_day(self):
        previous = sql("SELECT (now() AT TIME ZONE 'America/Bogota')::date-1").stdout.strip()
        self.result['source_observed_at'] = previous + 'T12:00:00Z'
        self.result['backend_trace']['intento_observado_en'] = self.result['source_observed_at']
        self.persist_result()
        self.unchanged_on_refusal()

    def test_wrong_or_short_window_and_wrong_followed_run_are_refused(self):
        self.result['backend_trace']['followed_run_id'] = '60000000-0000-4000-8000-000000000002'
        self.persist_result()
        self.unchanged_on_refusal()
        self.result['backend_trace'].pop('followed_run_id')
        self.result['pp_window']['from'] = self.day
        self.result['backend_trace']['ventana_solicitada']['desde'] = self.day
        self.persist_result()
        self.unchanged_on_refusal()
        self.result['pp_window']['from'] = self.start
        self.result['backend_trace']['ventana_solicitada']['desde'] = self.start
        self.result['pp_window']['to'] = '2026-01-01'
        self.result['backend_trace']['ventana_solicitada']['hasta'] = '2026-01-01'
        self.persist_result()
        self.unchanged_on_refusal()

    def test_real_partial_and_malformed_evidence_are_not_promoted_or_thrown(self):
        self.result['source_complete'] = False
        self.persist_result()
        self.unchanged_on_refusal()
        self.result['source_complete'] = True
        self.result['pp_window']['daily_plan_complete'] = 'false'
        self.persist_result()
        self.unchanged_on_refusal()
        self.result['pp_window']['daily_plan_complete'] = False
        self.result['pp_window']['from'] = '2026-02-30'
        self.result['backend_trace']['ventana_solicitada']['desde'] = '2026-02-30'
        self.persist_result()
        self.unchanged_on_refusal()

    def test_enrollment_organization_channel_and_later_cycle_are_protected(self):
        for change, restore in [
            ('UPDATE work_item_provider_enrollment SET enabled=false',
             'UPDATE work_item_provider_enrollment SET enabled=true'),
            ("UPDATE work_item_provider_enrollment SET organization_id='20000000-0000-4000-8000-000000000002'",
             f"UPDATE work_item_provider_enrollment SET organization_id='{ORG}'"),
            ("UPDATE estados_monitor_runs SET channel='samai_estados'",
             "UPDATE estados_monitor_runs SET channel='publicaciones'"),
        ]:
            with self.subTest(change=change):
                sql(change)
                self.unchanged_on_refusal()
                sql(restore)
        sql("UPDATE daily_update_cycles SET channels=jsonb_set(channels,'{pubs,finished_at}',to_jsonb(now()+interval '1 minute'))")
        self.unchanged_on_refusal()

    def test_stored_monitor_result_must_equal_supplied_result(self):
        other = {**self.result, 'injected': 'not-persisted'}
        before = self.cycle()
        self.assertEqual(self.call(result=other).stdout.strip(), 'f')
        self.assertEqual(self.cycle(), before)
        sql("UPDATE estados_monitor_run_items SET result='\"serialized-receipt-is-not-evidence\"'::jsonb")
        self.assertEqual(self.call().stdout.strip(), 'f')
        self.assertEqual(self.cycle(), before)

    def test_monitor_lease_and_terminal_receipt_are_fenced(self):
        wrong = '70000000-0000-4000-8000-000000000002'
        self.assertEqual(self.call(lease=wrong).stdout.strip(), 'f')
        sql("UPDATE estados_monitor_run_items SET finished_at=claimed_at+interval '4 minutes'")
        self.unchanged_on_refusal()

    def test_replay_does_not_mutate_timestamp_or_duplicate_audit(self):
        self.assertEqual(self.call().stdout.strip(), 't')
        before = sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout
        self.assertEqual(self.call().stdout.strip(), 't')
        self.assertEqual(sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout, before)

    def test_replay_with_changed_cycle_token_or_monitor_lease_is_fenced(self):
        self.assertEqual(self.call().stdout.strip(), 't')
        other_token = '50000000-0000-4000-8000-000000000002'
        sql(f"UPDATE daily_update_cycles SET channels=jsonb_set(channels,'{{pubs,token}}','\"{other_token}\"')")
        self.unchanged_on_refusal()
        sql(f"UPDATE daily_update_cycles SET channels=jsonb_set(channels,'{{pubs,token}}','\"{TOKEN}\"')")
        other_lease = '70000000-0000-4000-8000-000000000002'
        sql(f"UPDATE estados_monitor_run_items SET lease_token='{other_lease}'")
        before = sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout
        self.assertEqual(self.call(lease=other_lease).stdout.strip(), 'f')
        self.assertEqual(sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout, before)

    def test_helper_execute_is_service_only(self):
        signature = 'public.reconcile_pp_daily_plan_negative(uuid,uuid,uuid,jsonb)'
        for role in ('anon', 'authenticated'):
            with self.subTest(role=role):
                self.assertEqual(sql(f"SELECT has_function_privilege('{role}','{signature}','EXECUTE')").stdout.strip(), 'f')
        self.assertEqual(sql(f"SELECT has_function_privilege('service_role','{signature}','EXECUTE')").stdout.strip(), 't')
        denied = sql("SET request.jwt.claim.role='authenticated';"
                     f"SELECT public.reconcile_pp_daily_plan_negative('{RUN}','{WI}','{LEASE}',{literal(self.result)})", False)
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn('service only', denied.stderr)

    def test_accepted_finish_hook_reconciles_and_rejected_lease_does_not(self):
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL")
        wrong = '70000000-0000-4000-8000-000000000002'
        before = self.cycle()
        self.assertEqual(self.hook(lease=wrong).stdout.strip(), 'f')
        self.assertEqual(self.cycle(), before)
        self.assertEqual(self.hook().stdout.strip(), 't')
        self.assertEqual(self.cycle()['pubs']['status'], 'PARTIAL')
        self.assertEqual(sql('SELECT status FROM estados_monitor_run_items').stdout.strip(), 'FAILED')
        self.assertEqual(self.hook().stdout.strip(), 'f')

    def test_retryable_partial_hook_preserves_the_existing_budget_and_backoff(self):
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL,attempts=2")
        self.assertEqual(self.hook(retryable=True).stdout.strip(), 't')
        item = json.loads(sql("SELECT jsonb_build_object('status',status,'attempts',attempts,"
                              "'backoff_ok',next_attempt_at>now()+interval '69 minutes') FROM estados_monitor_run_items").stdout)
        self.assertEqual(item, {'status': 'PENDING', 'attempts': 2, 'backoff_ok': True})
        self.assertEqual(self.cycle()['pubs']['status'], 'PARTIAL')

    def test_pending_receipt_cannot_downgrade_a_later_done_with_same_trace_and_token(self):
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL,attempts=2")
        self.assertEqual(self.hook(retryable=True).stdout.strip(), 't')
        self.assertEqual(self.cycle()['pubs']['status'], 'PARTIAL')
        sql("UPDATE daily_update_cycles SET channels=jsonb_set(jsonb_set(channels,"
            "'{pubs,status}','\"DONE\"'),'{pubs,finished_at}',to_jsonb(now()))")
        # The monitor's acceptance predates this newer completion even though
        # its original claim remains younger than three minutes. Re-reading
        # the receipt must not move its acceptance timestamp forward.
        sql('SELECT pg_sleep(0.05)')
        self.unchanged_on_refusal()

    def test_hook_rebuilds_caller_reserved_receipt_and_preserves_the_original_result(self):
        forged = {'accepted_at': '2099-01-01T12:00:00Z', 'result_hash': 'forged',
                  'lease_hash': 'forged', 'caller_field': 'must-not-be-trusted'}
        self.result['_pp_daily_plan_receipt'] = forged
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL,attempts=2")
        self.assertEqual(self.hook(retryable=True).stdout.strip(), 't')
        stored = json.loads(sql('SELECT result FROM estados_monitor_run_items').stdout)
        operational = stored.pop('_pp_daily_plan_receipt')
        self.assertEqual(stored, {k: v for k, v in self.result.items() if k != '_pp_daily_plan_receipt'})
        self.assertNotEqual(operational['accepted_at'], forged['accepted_at'])
        self.assertNotIn('caller_field', operational)
        proof = json.loads(sql("SELECT jsonb_build_object('result_hash_ok',"
            "result#>>'{_pp_daily_plan_receipt,result_hash}'=md5((result-'_pp_daily_plan_receipt')::text),"
            "'lease_hash_ok',result#>>'{_pp_daily_plan_receipt,lease_hash}'=md5(lease_token::text),"
            "'time_bound',(result#>>'{_pp_daily_plan_receipt,accepted_at}')::timestamptz"
            " BETWEEN claimed_at AND claimed_at+interval '3 minutes') FROM estados_monitor_run_items").stdout)
        self.assertEqual(proof, {'result_hash_ok': True, 'lease_hash_ok': True, 'time_bound': True})
        self.assertEqual(self.cycle()['pubs']['status'], 'PARTIAL')

    def test_pending_receipt_tampered_hash_or_acceptance_is_refused(self):
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL,attempts=2")
        self.assertEqual(self.hook(retryable=True).stdout.strip(), 't')
        original = json.loads(sql("SELECT result->'_pp_daily_plan_receipt' FROM estados_monitor_run_items").stdout)
        sql("UPDATE daily_update_cycles SET channels=jsonb_set(channels,'{pubs,status}','\"DONE\"')")
        # Keep the synthetic DONE's finish earlier than the receipt so the
        # forged operational proof, rather than the later-completion fence,
        # is the reason for refusal.
        sql("UPDATE daily_update_cycles SET channels=jsonb_set(channels,'{pubs,finished_at}',"
            "(channels#>'{pubs,pp_daily_plan_reconciliation,previous_finished_at}'))")
        for key, value in [('result_hash', 'not-the-persisted-result'),
                           ('lease_hash', 'not-the-accepted-lease'),
                           ('accepted_at', '2099-01-01T12:00:00Z')]:
            with self.subTest(field=key):
                invalid = {**original, key: value}
                sql(f"UPDATE estados_monitor_run_items SET result=jsonb_set(result,"
                    f"'{{_pp_daily_plan_receipt}}',{literal(invalid)})")
                self.unchanged_on_refusal()

    def test_expired_claim_hook_cannot_reconcile(self):
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL,claimed_at=now()-interval '4 minutes'")
        before = self.cycle()
        self.assertEqual(self.hook().stdout.strip(), 'f')
        self.assertEqual(self.cycle(), before)

    def test_positive_plan_hook_and_scalar_result_do_not_change_cycle(self):
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL")
        self.result['pp_window']['daily_plan_complete'] = True
        self.result['backend_trace']['consulta_completa_plan_diario'] = True
        before = self.cycle()
        self.assertEqual(self.hook(success=True, code='').stdout.strip(), 't')
        self.assertEqual(self.cycle(), before)
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL")
        self.assertEqual(self.hook(result='serialized-json-is-not-evidence').stdout.strip(), 't')
        self.assertEqual(self.cycle(), before)

    def test_concurrent_hooks_have_one_owner_and_one_audit(self):
        sql("UPDATE estados_monitor_run_items SET status='CLAIMED',finished_at=NULL")
        call = (f"SELECT public.finish_public_monitor_item('{RUN}','{WI}','{LEASE}',"
                f"false,false,'PP_DAILY_PLAN_UNVERIFIED',{literal(self.result)})")
        children = [subprocess.Popen(['psql', DSN, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c',
                    "SET request.jwt.claim.role='service_role';" + call],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(2)]
        results = [child.communicate(timeout=30) for child in children]
        for child, (_, stderr) in zip(children, results):
            self.assertEqual(child.returncode, 0, stderr)
        self.assertEqual(sorted(stdout.strip() for stdout, _ in results), ['f', 't'])
        self.assertEqual(self.cycle()['pubs']['status'], 'PARTIAL')

    def test_concurrent_legacy_replays_return_one_stable_audit(self):
        call = ("SET request.jwt.claim.role='service_role';"
                f"SELECT public.reconcile_pp_daily_plan_negative('{RUN}','{WI}','{LEASE}',{literal(self.result)})")
        children = [subprocess.Popen(['psql', DSN, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c', call],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(2)]
        results = [child.communicate(timeout=30) for child in children]
        for child, (stdout, stderr) in zip(children, results):
            self.assertEqual(child.returncode, 0, stderr)
            self.assertEqual(stdout.strip(), 't')
        self.assertEqual(self.cycle()['pubs']['pp_daily_plan_reconciliation']['previous_status'], 'DONE')
        before = sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout
        self.assertEqual(self.call().stdout.strip(), 't')
        self.assertEqual(sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout, before)

    def test_installer_is_idempotent_and_rejects_an_unknown_prior_function(self):
        signature = 'public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'
        before = sql(f"SELECT pg_get_functiondef('{signature}'::regprocedure)").stdout
        sql(MIGRATION.read_text())
        self.assertEqual(sql(f"SELECT pg_get_functiondef('{signature}'::regprocedure)").stdout, before)
        changed = ('BEGIN;' + BASELINE.read_text().rstrip() + ';' +
                   f'ALTER FUNCTION {signature} SET search_path TO public;' +
                   MIGRATION.read_text() + 'COMMIT;')
        proc = sql(changed, False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn('PP_MONITOR_FINISH_BASELINE_CHANGED', proc.stderr)
        self.assertEqual(sql(f"SELECT pg_get_functiondef('{signature}'::regprocedure)").stdout, before)
        cycle = sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout
        sql(ROLLBACK.read_text())
        self.assertEqual(sql(f"SELECT md5(pg_get_functiondef('{signature}'::regprocedure))").stdout.strip(),
                         '7effcf920323c950190ffffc4857b068')
        sql(ROLLBACK.read_text())
        sql(MIGRATION.read_text())
        self.assertEqual(sql(f"SELECT pg_get_functiondef('{signature}'::regprocedure)").stdout, before)
        self.assertEqual(sql(f"SELECT proacl::text FROM pg_proc WHERE oid='{signature}'::regprocedure").stdout,
                         self.original_monitor_acl)
        self.assertEqual(sql('SELECT row_to_json(c)::text FROM daily_update_cycles c').stdout, cycle)

    def test_installer_refuses_modified_installed_hook_and_daily_finisher(self):
        signature = 'public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)'
        daily = 'public.finish_daily_update(date,uuid,text,uuid,text,text)'
        before = sql(f"SELECT pg_get_functiondef('{signature}'::regprocedure)").stdout
        changed = ('BEGIN;' + f'ALTER FUNCTION {signature} SET search_path TO public;' +
                   MIGRATION.read_text() + 'COMMIT;')
        proc = sql(changed, False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn('PP_MONITOR_FINISH_INSTALLED_CHANGED', proc.stderr)
        self.assertEqual(sql(f"SELECT pg_get_functiondef('{signature}'::regprocedure)").stdout, before)
        changed = ('BEGIN;' + f'ALTER FUNCTION {daily} SET search_path TO pg_catalog,public;' +
                   MIGRATION.read_text() + 'COMMIT;')
        proc = sql(changed, False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn('PP_DAILY_FINISH_BASELINE_CHANGED', proc.stderr)
        self.assertEqual(sql(f"SELECT pg_get_functiondef('{daily}'::regprocedure)").stdout, self.original_finish)


if __name__ == '__main__':
    unittest.main(verbosity=2)

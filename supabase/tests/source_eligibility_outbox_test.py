"""Against an empty LOCAL PostgreSQL 16 database (ELIGIBILITY_OUTBOX_DSN).
Uses two real sessions for cross-organization/concurrent publication checks.
"""
import os
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
DSN = os.environ["ELIGIBILITY_OUTBOX_DSN"]
if "host=127.0.0.1 " not in DSN or "dbname=eligibility_outbox_test" not in DSN:
    raise RuntimeError("Use an empty local eligibility_outbox_test database")
PSQL = [os.environ.get("PSQL", "psql"), "-XqAt", "-v", "ON_ERROR_STOP=1", DSN]
A, B = ("00000000-0000-4000-8000-00000000000" + n for n in ("1", "2"))
R = "10000000000020250000100"
R2 = "10000000000020250000101"


def sql(statement):
    result = subprocess.run(PSQL, input=statement, capture_output=True, text=True, check=False)
    if result.returncode:
        raise AssertionError(result.stderr)
    return result.stdout.strip()


def queued():
    return int(sql("select count(*) from gcp_lifecycle_outbox;"))


def pp(rad=R):
    return sql(f"select gcp_provider_eligibility_snapshot('{rad}')#>>'{{providers,publicaciones}}';")


class EligibilityOutbox(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sql("""
          DO $$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
          END $$;
          CREATE TABLE work_items(id uuid primary key,organization_id uuid,radicado text,workflow_type text,lifecycle_state text,
            monitoring_enabled boolean,scraping_enabled boolean,deleted_at timestamptz);
          CREATE TABLE work_item_provider_enrollment(id uuid primary key default gen_random_uuid(),work_item_id uuid,
            organization_id uuid,provider_key text,enabled boolean,scope text default 'PUBS');
          CREATE TABLE gcp_lifecycle_outbox(id uuid primary key default gen_random_uuid(),work_item_id uuid,radicado text,
            workflow_type text,prev_state text,new_state text,reason text,actor text,metadata jsonb,occurred_at timestamptz,
            unique(work_item_id,occurred_at));
          CREATE SCHEMA cron;
          CREATE TABLE cron.job(jobid int primary key,jobname text,active boolean,command text);
          CREATE TABLE public.lifecycle_delivery_kicks_20261101(transaction_id bigint primary key,queued boolean default false,
            error_state text,recorded_at timestamptz default now());
          CREATE TABLE synthetic_http_requests(endpoint text);
          INSERT INTO cron.job VALUES(75,'gcp-lifecycle-broadcaster',true,
            'INSERT INTO synthetic_http_requests VALUES (''/functions/v1/gcp-lifecycle-broadcaster'')');
        """)
        sql((ROOT/"tests/fixtures/gcp_lifecycle_wake_baseline.sql").read_text(encoding="utf8"))
        for fn in ("20261128170000_gcp_provider_eligibility_snapshot.sql","20261201023500_source_eligibility_outbox.sql"):
            sql((ROOT/"migrations"/fn).read_text(encoding="utf8"))

    def setUp(self):
        sql(f"""
          TRUNCATE gcp_lifecycle_outbox,work_item_provider_enrollment,work_items;
          INSERT INTO work_items VALUES ('{A}','{A}','{R}','CGP','ACTIVE',true,true,null),
            ('{B}','{B}','{R}','CGP','ACTIVE',true,true,null);
          INSERT INTO work_item_provider_enrollment(work_item_id,organization_id,provider_key,enabled)
            VALUES ('{A}','{A}','publicaciones',true),('{B}','{B}','publicaciones',true);
          TRUNCATE gcp_lifecycle_outbox,lifecycle_delivery_kicks_20261101,synthetic_http_requests;
        """)

    def test_toggle_and_global_union(self):
        for matter, flag, expected in [(A,False,"true"),(B,False,"false"),(A,True,"true")]:
            sql(f"UPDATE work_items SET scraping_enabled={flag} WHERE id='{matter}';")
            self.assertEqual(pp(),expected)
        self.assertEqual(queued(),3)
        self.assertEqual(sql("select bool_and(prev_state='ACTIVE' and new_state='ACTIVE' and metadata->>'source_only'='true') from gcp_lifecycle_outbox;"),"t")
        self.assertEqual(sql("select count(distinct metadata->>'eligibility_tx') from gcp_lifecycle_outbox;"),"3")

    def test_noop_and_multi_edit_transaction(self):
        sql("UPDATE work_items SET scraping_enabled=scraping_enabled; UPDATE work_item_provider_enrollment SET enabled=enabled;")
        self.assertEqual(queued(),0)
        self.assertEqual(sql("select count(*) from synthetic_http_requests;"),"0")
        sql(f"""BEGIN; UPDATE work_item_provider_enrollment SET enabled=false WHERE work_item_id='{A}';
          UPDATE work_items SET scraping_enabled=false WHERE id='{A}';
          UPDATE work_item_provider_enrollment SET enabled=true WHERE work_item_id='{A}'; COMMIT;""")
        self.assertEqual(queued(),1)
        self.assertEqual(sql("select count(*) from synthetic_http_requests;"),"1")
        self.assertEqual(pp(),"true")
        sql(f"BEGIN; UPDATE work_items SET scraping_enabled=true WHERE id='{A}'; ROLLBACK;")
        self.assertEqual(queued(),1)
        self.assertEqual(sql("select count(*) from synthetic_http_requests;"),"1")

    def test_paused_canonical_job_preserves_event_without_dispatch(self):
        try:
            sql("UPDATE cron.job SET active=false WHERE jobid=75;")
            sql(f"UPDATE work_items SET scraping_enabled=false WHERE id='{A}';")
            self.assertEqual(queued(),1)
            self.assertEqual(sql("select count(*) from synthetic_http_requests;"),"0")
            self.assertEqual(sql("select count(*) from lifecycle_delivery_kicks_20261101 where not queued and error_state is not null;"),"1")
        finally:
            sql("UPDATE cron.job SET active=true WHERE jobid=75;")

    def test_enrollment_insert_move_delete_and_key_change(self):
        sql("DELETE FROM work_item_provider_enrollment;")
        self.assertEqual(queued(),2); self.assertEqual(pp(),"false")
        sql(f"INSERT INTO work_item_provider_enrollment(work_item_id,organization_id,provider_key,enabled) VALUES('{A}','{A}','publicaciones',true);")
        self.assertEqual(queued(),3); self.assertEqual(pp(),"true")
        sql(f"UPDATE work_item_provider_enrollment SET work_item_id='{B}',organization_id='{B}';")
        self.assertEqual(queued(),5)
        sql(f"UPDATE work_items SET radicado='{R2}' WHERE id='{B}';")
        self.assertEqual(queued(),7); self.assertEqual(pp(),"false"); self.assertEqual(pp(R2),"true")
        self.assertEqual(sql(f"select count(*) from gcp_lifecycle_outbox where radicado='{R2}';"),"1")

    def test_unrelated_and_non_judicial(self):
        sql(f"UPDATE work_items SET workflow_type='PETICION' WHERE id='{A}'; UPDATE work_items SET scraping_enabled=false WHERE id='{A}';")
        sql(f"INSERT INTO work_item_provider_enrollment(work_item_id,provider_key,enabled) VALUES('{B}','irrelevant',true),('{B}','samai',false);")
        self.assertEqual(queued(),0)
        self.assertEqual(sql("select has_function_privilege('authenticated','public.enqueue_source_eligibility_refresh(public.work_items)','EXECUTE');"),"f")

    def test_concurrent_gate_and_enrollment(self):
        # Two transactions independently change gates on the same key. The
        # second commits first. Its event must not suppress the other's event.
        with subprocess.Popen(PSQL,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True) as first:
            try:
                first.stdin.write(f"BEGIN; UPDATE work_items SET scraping_enabled=false WHERE id='{A}'; SELECT 'held';\n")
                first.stdin.flush()
                self.assertEqual(first.stdout.readline().strip(),"held")
                sql(f"UPDATE work_item_provider_enrollment SET enabled=false WHERE work_item_id='{B}';")
                self.assertEqual(pp(),"true")
                self.assertEqual(queued(),1)
                first.stdin.write("COMMIT; SELECT 'done';\n")
                first.stdin.flush()
                self.assertEqual(first.stdout.readline().strip(),"done")
            finally:
                first.stdin.close()
                first.wait(timeout=15)
            self.assertEqual(first.returncode,0,first.stderr.read())
        self.assertEqual(pp(),"false"); self.assertEqual(queued(),2)
        self.assertEqual(sql("select count(*) from synthetic_http_requests;"),"2")
        self.assertEqual(sql("select count(distinct metadata->>'eligibility_tx') from gcp_lifecycle_outbox;"),"2")


if __name__=="__main__":
    unittest.main(verbosity=2)

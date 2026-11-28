"""Isolated PostgreSQL regression; never connects to a product database.

Run with the existing local fixture cluster:
  python3 supabase/tests/mcp_freshness_plan_projection_20261128.py --port 55439
Only a newly created temporary database on a local Unix socket is mutated.
"""
import argparse
import base64
import hashlib
import os
from pathlib import Path

import psycopg2
from psycopg2 import sql

ROOT = Path(__file__).resolve().parents[2]
BEFORE = ROOT / "supabase/tests/fixtures/mcp_freshness_before_20261128.sql.b64"
PATCH = ROOT / "supabase/release/mcp_freshness_plan_install_20261128.sql"
ROLLBACK = ROOT / "supabase/release/mcp_freshness_plan_rollback_20261128.sql"
OBSERVATION_PATCH = ROOT / "supabase/release/mcp_freshness_source_observation_install_20261128.sql"
OBSERVATION_ROLLBACK = ROOT / "supabase/release/mcp_freshness_source_observation_rollback_20261128.sql"
FEED_PATCH = ROOT / "supabase/release/mcp_feed_freshness_alignment_install_20261128.sql"
FEED_ROLLBACK = ROOT / "supabase/release/mcp_feed_freshness_alignment_rollback_20261128.sql"
FEED_CASES = ROOT / "supabase/tests/mcp_feed_freshness_alignment_20261128.sql"
SIGNATURE = "public.mcp_list_freshness_issues(uuid,integer,uuid)"
FEED_SIGNATURE = "public._mcp_feed_freshness(uuid,uuid[])"
READER = "mcp_plan_fixture_reader"
WI = "00000000-0000-4000-8000-000000000001"
HIDDEN = "00000000-0000-4000-8000-000000000002"


def check_incremental_feed(c):
    baseline_hash = "3346ab1372c56a8460dda7dca31bedd1"
    target_hash = "a691ef49547c2166c43a3f9d2fe1882c"
    rollback = FEED_ROLLBACK.read_text()
    c.execute(rollback.split("$baseline$")[1].replace("~CR~", "\r"))
    c.execute(f"REVOKE ALL ON FUNCTION {FEED_SIGNATURE} FROM PUBLIC")
    c.execute(sql.SQL("GRANT EXECUTE ON FUNCTION " + FEED_SIGNATURE + " TO {}").format(sql.Identifier(READER)))

    def feed_properties():
        c.execute("""SELECT md5(pg_get_functiondef(p.oid)), p.prosecdef, p.proowner, p.proacl::text, p.proconfig
                     FROM pg_proc p WHERE p.oid = %s::regprocedure""", (FEED_SIGNATURE,))
        return c.fetchone()

    baseline = feed_properties()
    assert baseline[0] == baseline_hash and baseline[1] is False

    c.execute("BEGIN")
    try:
        c.execute("""UPDATE work_item_sync_timeline SET status = 'success', error_code = NULL,
                     metadata = '{"source_complete":true,"pp_window":{"daily_plan_complete":false}}'
                     WHERE provider = 'publicaciones'""")
        c.execute(sql.SQL("SET LOCAL ROLE {}").format(sql.Identifier(READER)))
        c.execute("SET LOCAL fixture.auth = 'true'")
        c.execute("""SELECT _mcp_feed_freshness(NULL,NULL), mcp_list_freshness_issues(NULL,50,NULL)""")
        incremental, issues = c.fetchone()
        assert next(check for check in incremental["items"][0]["sync_checks"]
                    if check["provider"] == "publicaciones")["successful_check"] is True
        assert next(check for check in issues["items"][0]["sync_checks"]
                    if check["provider"] == "publicaciones")["successful_check"] is False
    finally:
        c.execute("ROLLBACK")

    patch = FEED_PATCH.read_text()
    c.execute(patch)
    assert feed_properties() == (target_hash, *baseline[1:])
    c.execute(FEED_CASES.read_text())
    c.execute(patch)
    assert feed_properties() == (target_hash, *baseline[1:])
    c.execute(rollback)
    c.execute(rollback)
    assert feed_properties() == baseline

    c.execute("""CREATE OR REPLACE FUNCTION public._mcp_feed_freshness(p_work_item_id uuid, p_page_items uuid[])
                 RETURNS jsonb LANGUAGE sql STABLE SET search_path TO 'public' AS $$SELECT '{}'::jsonb$$""")
    unknown = feed_properties()
    for script in (patch, rollback):
        try:
            c.execute(script)
        except psycopg2.Error as e:
            assert "unknown incremental freshness definition" in str(e)
            c.execute("ROLLBACK")
        else:
            raise AssertionError("unknown incremental freshness definition accepted")
        assert feed_properties() == unknown
    print("PASS: incremental verdict, counters and source clock agree with issue reader; RLS/ACL and exact replay/rollback preserved")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    dbname = f"mcp_plan_fixture_{os.getpid()}"
    admin = psycopg2.connect(host="/tmp", port=args.port, dbname="postgres")
    admin.autocommit = True
    role_created = False
    conn = None
    try:
        with admin.cursor() as c:
            c.execute("SELECT 1 FROM pg_roles WHERE rolname=%s", (READER,))
            if not c.fetchone():
                c.execute(sql.SQL("CREATE ROLE {} NOLOGIN NOSUPERUSER NOBYPASSRLS").format(sql.Identifier(READER)))
                role_created = True
            c.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(dbname)))
        conn = psycopg2.connect(host="/tmp", port=args.port, dbname=dbname)
        conn.autocommit = True
        with conn.cursor() as c:
            c.execute("""
              CREATE TABLE work_items(id uuid PRIMARY KEY, monitoring_enabled boolean, title text,
                radicado text, deleted_at timestamptz, lifecycle_state text, organization_id uuid,
                stage text, workflow_type text, fixture_owner text, last_synced_at timestamptz,
                scrape_status text);
              CREATE TABLE work_item_sync_timeline(id uuid PRIMARY KEY, work_item_id uuid,
                provider text, operation text, created_at timestamptz, started_at timestamptz,
                finished_at timestamptz, status text, error_code text, metadata jsonb,
                records_inserted integer, records_skipped integer);
              CREATE TABLE work_item_provider_enrollment(work_item_id uuid,organization_id uuid,
                enabled boolean,provider_key text,scope text);
              CREATE FUNCTION mcp_caller_context() RETURNS jsonb LANGUAGE sql STABLE AS
                $$SELECT jsonb_build_object('authenticated',current_setting('fixture.auth',true)='true')$$;
              CREATE FUNCTION provider_chain_for_workflow(text) RETURNS text[] LANGUAGE sql STABLE AS
                $$SELECT ARRAY['cpnu','publicaciones']::text[]$$;
              CREATE FUNCTION provider_scope(text) RETURNS text LANGUAGE sql IMMUTABLE AS
                $$SELECT CASE $1 WHEN 'cpnu' THEN 'ACTS' ELSE 'PUBS' END$$;
              ALTER TABLE work_items ENABLE ROW LEVEL SECURITY;
              CREATE POLICY fixture_visible ON work_items USING(fixture_owner=current_user);
            """)
            c.execute(base64.b64decode(BEFORE.read_bytes()).decode())
            c.execute(f"REVOKE ALL ON FUNCTION {SIGNATURE} FROM PUBLIC")
            c.execute(sql.SQL("GRANT EXECUTE ON FUNCTION " + SIGNATURE + " TO {}").format(sql.Identifier(READER)))
            c.execute(sql.SQL("GRANT SELECT ON work_items,work_item_sync_timeline,work_item_provider_enrollment TO {}").format(sql.Identifier(READER)))
            c.execute("""INSERT INTO work_items
              (id, monitoring_enabled, title, radicado, deleted_at, lifecycle_state, organization_id, stage, workflow_type, fixture_owner)
              VALUES (%s,true,'fixture','00000000000000000000001',NULL,'ACTIVE',%s,NULL,'CGP',%s),
                     (%s,true,'hidden','00000000000000000000002',NULL,'ACTIVE',%s,NULL,'CGP','hidden-owner')""",
              (WI,WI,READER,HIDDEN,HIDDEN))
            c.execute("INSERT INTO work_item_provider_enrollment VALUES (%s,%s,true,'publicaciones','PUBS'),(%s,%s,true,'cpnu','ACTS')", (WI,WI,WI,WI))
            c.execute("""INSERT INTO work_item_sync_timeline VALUES
              ('00000000-0000-4000-8000-000000000011',%s,'publicaciones','publicaciones',now(),now()-interval '3 minutes',now()-interval '1 minute','success',NULL,
                jsonb_build_object('source_complete',true,'source_observed_at',to_char(now()-interval '2 minutes','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                  'pp_window',jsonb_build_object('daily_plan_complete',false,'daily_plan_reason','HISTORICO_PREVIO_SIN_ALCANCE')),0,2),
              ('00000000-0000-4000-8000-000000000012',%s,'cpnu','acts',now(),now(),now(),'partial','PROVIDER_NOT_FOUND','{}',0,0)""", (WI,WI))

            def properties():
                c.execute("SELECT p.prosecdef,p.proowner,p.proacl::text,p.proconfig FROM pg_proc p WHERE p.oid=%s::regprocedure", (SIGNATURE,))
                return c.fetchone()

            def output():
                c.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(READER)))
                try:
                    c.execute("SET fixture.auth='true'")
                    c.execute("SELECT mcp_list_freshness_issues(NULL,50,NULL)")
                    result = c.fetchone()[0]
                    assert len(result["items"]) == 1 and result["items"][0]["work_item_id"] == WI, "RLS scope changed"
                    return next(r for r in result["items"][0]["sync_checks"] if r["provider"] == "publicaciones")
                finally:
                    c.execute("RESET ROLE")

            c.execute("SELECT md5(pg_get_functiondef(%s::regprocedure))", (SIGNATURE,))
            assert c.fetchone()[0] == "91452c517bfcb222155553f7db4d5129"
            before_props = properties()
            before_result = output()
            assert before_result["successful_check"] is True, "baseline bug not reproduced"
            assert before_result["status"] == "success"
            original_observation = before_result["source_observed_at"]

            patch = PATCH.read_text()
            c.execute(patch)
            assert properties() == before_props, "ACL/owner/mode/config changed"
            result = output()
            assert result["successful_check"] is False and result["status"] == "unverified"
            assert result["last_success_at"] is None
            assert result["source_complete"] is True and result["verified_source_complete"] is True
            assert result["source_observed_at"] == original_observation
            assert result["publicaciones_blocker"]["daily_plan_reason"] == "HISTORICO_PREVIO_SIN_ALCANCE"
            c.execute("SELECT pg_get_functiondef(%s::regprocedure)", (SIGNATURE,))
            after_definition = c.fetchone()[0]
            after_hash = hashlib.md5(after_definition.encode()).hexdigest()
            c.execute(patch)
            c.execute("SELECT md5(pg_get_functiondef(%s::regprocedure))", (SIGNATURE,))
            assert c.fetchone()[0] == after_hash, "replay changed function"

            for status, source, plan, expected in [
                ("success",True,False,False),("success",True,None,False),
                ("success",False,True,False),("success",True,True,True),
                ("empty",True,False,False),("empty",True,True,True),
                ("partial",True,True,False),
            ]:
                c.execute("UPDATE work_item_sync_timeline SET status=%s,metadata=jsonb_set(jsonb_set(metadata,'{source_complete}',%s::jsonb),'{pp_window,daily_plan_complete}',%s::jsonb) WHERE provider='publicaciones'", (status,"true" if source else "false","null" if plan is None else "true" if plan else "false"))
                r=output()
                assert r["successful_check"] is expected, (status,source,plan,r)
                assert r["source_observed_at"] == original_observation
                if status in ("success","empty"):
                    assert r["status"] == (status if expected else "unverified")

            c.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(READER)))
            try:
                c.execute("SET fixture.auth='false'")
                try: c.execute("SELECT mcp_list_freshness_issues(NULL,50,NULL)")
                except psycopg2.Error as e: assert e.pgcode == "42501"
                else: raise AssertionError("unauthenticated caller accepted")
            finally: c.execute("RESET ROLE")

            c.execute("UPDATE work_item_sync_timeline SET status='success',metadata=jsonb_set(jsonb_set(metadata,'{source_complete}','true'),'{pp_window,daily_plan_complete}','true') WHERE provider='publicaciones'")
            c.execute(OBSERVATION_PATCH.read_text())
            assert properties()==before_props
            c.execute("SELECT md5(pg_get_functiondef(%s::regprocedure))", (SIGNATURE,))
            observation_hash=c.fetchone()[0]
            for value in ["2026-11-24T08:10:37Z",None,"2026-02-31T00:00:00Z","2099-01-01T00:00:00Z","not a date"]:
                c.execute("UPDATE work_item_sync_timeline SET metadata=jsonb_set(metadata,'{source_observed_at}',%s::jsonb) WHERE provider='publicaciones'", ('null' if value is None else '"'+value+'"',))
                last=output()["last_success_at"]
                if value=="2026-11-24T08:10:37Z": assert last.startswith("2026-11-24T08:10:37"),last
                else: assert last is None,(value,last)
            c.execute(OBSERVATION_PATCH.read_text())
            check_incremental_feed(c)
            c.execute(OBSERVATION_ROLLBACK.read_text())
            assert properties()==before_props
            c.execute("SELECT md5(pg_get_functiondef(%s::regprocedure))", (SIGNATURE,))
            assert c.fetchone()[0]==after_hash
            print("source_observation_target_md5="+observation_hash)

            c.execute(ROLLBACK.read_bytes().decode())
            assert properties() == before_props
            c.execute("SELECT md5(pg_get_functiondef(%s::regprocedure))", (SIGNATURE,))
            assert c.fetchone()[0] == "91452c517bfcb222155553f7db4d5129"
            c.execute(ROLLBACK.read_bytes().decode())
            c.execute(patch)

            # Unknown definitions fail closed and preserve the current function.
            c.execute("CREATE OR REPLACE FUNCTION mcp_list_freshness_issues(p_after uuid DEFAULT NULL,p_limit integer DEFAULT 50,p_work_item_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT '{}'::jsonb$$")
            try: c.execute(patch)
            except psycopg2.Error as e:
                assert "unknown mcp_list_freshness_issues definition" in str(e)
                c.execute("ROLLBACK")
            else: raise AssertionError("unknown definition accepted")
            print("PASS: baseline reproduced; partial/unknown PP plans rejected; certified empty accepted; observation/ACL/owner/invoker/RLS preserved; replay/rollback stable; unknown versions rejected")
            print("target_definition_md5="+after_hash)
    finally:
        if conn is not None: conn.close()
        with admin.cursor() as c:
            c.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(dbname)))
            if role_created: c.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(READER)))
        admin.close()


if __name__ == "__main__": main()

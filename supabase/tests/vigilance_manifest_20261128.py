"""Exercise additive manifest guard and compact read RPC in a local database."""
import argparse
import json
import os
from pathlib import Path
import psycopg2
from psycopg2 import sql

ROOT = Path(__file__).resolve().parents[2]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    name = f"manifest_fixture_{os.getpid()}"
    admin = psycopg2.connect(host="/tmp", port=args.port, dbname="postgres")
    admin.autocommit = True
    connection = None
    try:
        with admin.cursor() as c:
            c.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
            for role in ["anon", "authenticated", "service_role"]:
                c.execute("SELECT 1 FROM pg_roles WHERE rolname=%s", (role,))
                if not c.fetchone():
                    c.execute(sql.SQL("CREATE ROLE {} NOLOGIN").format(sql.Identifier(role)))
        connection = psycopg2.connect(host="/tmp", port=args.port, dbname=name)
        connection.set_client_encoding("UTF8")
        connection.autocommit = True
        with connection.cursor() as c:
            c.execute("""
              CREATE TABLE auto_sync_daily_ledger(id uuid PRIMARY KEY,organization_id uuid,run_date date,
                chain_id text,run_id text,metadata jsonb DEFAULT '{}',is_continuation boolean,created_at timestamptz DEFAULT now());
              CREATE TABLE work_items(id uuid PRIMARY KEY,organization_id uuid);
              CREATE TABLE daily_source_attempts(run_date date,work_item_id uuid,source text,status text,
                attempts integer,error_code text,organization_id uuid);
              CREATE TABLE work_item_sync_timeline(work_item_id uuid,organization_id uuid,provider text,
                providers text[],operation text,status text,error_code text,finished_at timestamptz,metadata jsonb);
              CREATE TABLE estados_monitor_runs(id uuid PRIMARY KEY,run_date date,channel text,selected_count integer);
              CREATE TABLE estados_monitor_run_items(run_id uuid,work_item_id uuid,status text,attempts integer,
                error_code text,finished_at timestamptz,result jsonb);
              INSERT INTO auto_sync_daily_ledger(id,organization_id,run_date,chain_id,run_id,is_continuation)
              VALUES ('00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000001',
                (now() AT TIME ZONE 'America/Bogota')::date-1,'synthetic-chain','synthetic-run',false);
            """)
            migration = (ROOT / "supabase/migrations/20261128190000_vigilance_source_manifest.sql").read_text()
            c.execute(migration)
            c.execute(migration)  # repeat is safe; no duplicate trigger
            c.execute("SELECT (now() AT TIME ZONE 'America/Bogota')::date-1")
            day = str(c.fetchone()[0])
            manifest = {"version": 1, "channel": "acts", "organization_id": "00000000-0000-4000-8000-000000000001",
                        "run_date": day, "chain_id": "synthetic-chain", "run_cutoff_time": day + "T12:00:00Z",
                        "entries": [], "sha256": "0" * 64}
            frozen = json.dumps({"source_manifest": manifest})
            c.execute("UPDATE auto_sync_daily_ledger SET metadata=%s WHERE metadata->'source_manifest' IS NULL", (frozen,))
            assert c.rowcount == 1
            c.execute("UPDATE auto_sync_daily_ledger SET metadata=%s WHERE metadata->'source_manifest' IS NULL", (frozen,))
            assert c.rowcount == 0, "competing freeze replaced first manifest"
            c.execute("UPDATE auto_sync_daily_ledger SET metadata=metadata || '{\"items_dispatched\":3}'::jsonb")
            for statement in ["UPDATE auto_sync_daily_ledger SET metadata='{}'",
                              "UPDATE auto_sync_daily_ledger SET metadata=jsonb_set(metadata,'{source_manifest,sha256}', '\"invalid\"')",
                              "UPDATE auto_sync_daily_ledger SET chain_id='another-chain'"]:
                try:
                    c.execute(statement)
                    raise AssertionError("manifest mutation accepted")
                except psycopg2.Error as error:
                    assert "DAILY_SOURCE_MANIFEST" in str(error)
            for role, allowed in [("anon", False), ("authenticated", False), ("service_role", True)]:
                c.execute("SELECT has_function_privilege(%s,'public.vigilance_certification_snapshot_20261128(uuid)','EXECUTE')", (role,))
                assert c.fetchone()[0] is allowed
            c.execute("SELECT provolatile,prosecdef FROM pg_proc WHERE oid='public.vigilance_certification_snapshot_20261128(uuid)'::regprocedure")
            assert c.fetchone() == ('s', False)
            c.execute("""
              INSERT INTO work_items VALUES
                ('00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000001'),
                ('00000000-0000-4000-8000-000000000022','00000000-0000-4000-8000-000000000002');
              INSERT INTO work_item_sync_timeline
              SELECT id,NULL,'cpnu',ARRAY['cpnu'],'acts','success',NULL,now()-interval '1 day',
                '{"source_complete":true,"persistencia_completa":false,"commit_uncertain":true,"document_text":"must_not_project"}'::jsonb FROM work_items;
              INSERT INTO estados_monitor_runs VALUES ('00000000-0000-4000-8000-000000000031',
                (now() AT TIME ZONE 'America/Bogota')::date-1,'publicaciones',2);
              INSERT INTO estados_monitor_run_items
              SELECT '00000000-0000-4000-8000-000000000031',id,'SUCCESS',1,NULL,now()-interval '1 day',
                jsonb_build_object('work_item_id',id,'documents',jsonb_build_array('must_not_project'),
                  'source_complete',true,'errors','[]'::jsonb) FROM work_items;
            """)
            def read():
                c.execute("SELECT public.vigilance_certification_snapshot_20261128('00000000-0000-4000-8000-000000000001')")
                return c.fetchone()[0]
            c.execute("BEGIN READ ONLY")
            first = read()
            assert first == read(), "stored read changed data or snapshot"
            c.execute("COMMIT")
            assert len(first['ledgers']) == 1 and first['ledgers'][0]['manifest'] == manifest
            assert len(first['timelines']) == 1 and len(first['states']) == 1
            assert first['timelines'][0]['persistencia_completa'] is False
            assert first['timelines'][0]['commit_uncertain'] is True
            assert first['states'][0]['global_snapshot_count'] == 2
            assert len(first['states'][0]['items']) == 1
            assert 'must_not_project' not in json.dumps(first), "document payload escaped compact projection"
            c.execute("SELECT count(*) FROM auto_sync_daily_ledger")
            assert c.fetchone()[0] == 1
            print("PASS: guarded immutable manifest; competing/idempotent freeze; progress metadata preserved; read-only stable compact snapshot; service-only ACL; no rows lost")
    finally:
        if connection:
            connection.close()
        with admin.cursor() as c:
            c.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(name)))
        admin.close()


if __name__ == '__main__':
    main()

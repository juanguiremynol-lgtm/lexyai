"""Exercise the read-only report in a newly created local fixture database."""
import argparse
import os
from pathlib import Path
import psycopg2
from psycopg2 import sql

ROOT=Path(__file__).resolve().parents[2]
QUERY=ROOT/"supabase/release/vigilance_seven_closed_days_readonly_20261128.sql"


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--port",type=int,required=True)
    args=parser.parse_args()
    name=f"vigilance_fixture_{os.getpid()}"
    admin=psycopg2.connect(host="/tmp",port=args.port,dbname="postgres")
    admin.autocommit=True
    connection=None
    try:
        with admin.cursor() as c: c.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
        connection=psycopg2.connect(host="/tmp",port=args.port,dbname=name)
        connection.set_client_encoding("UTF8")
        connection.autocommit=True
        with connection.cursor() as c:
            c.execute("""
              CREATE TABLE estados_monitor_runs(id uuid,run_date date,channel text,selected_count integer);
              CREATE TABLE estados_monitor_run_items(run_id uuid,work_item_id uuid,status text,attempts integer,
                error_code text,finished_at timestamptz,result jsonb);
              CREATE TABLE daily_source_attempts(run_date date,source text,status text,attempts integer);
              INSERT INTO estados_monitor_runs VALUES
                ('00000000-0000-4000-8000-000000000001',(now() AT TIME ZONE 'America/Bogota')::date-1,'publicaciones',2),
                ('00000000-0000-4000-8000-000000000002',(now() AT TIME ZONE 'America/Bogota')::date-1,'samai_estados',3);
              INSERT INTO estados_monitor_run_items
              SELECT '00000000-0000-4000-8000-000000000001'::uuid,w,'SUCCESS',1,NULL,
                (((now() AT TIME ZONE 'America/Bogota')::date-1)+time '10:00') AT TIME ZONE 'America/Bogota',
                jsonb_build_object('ok',true,'source_complete',true,'partial',partial,
                  'errors','[]'::jsonb,'work_item_id',w::text,'provider_used','publicaciones',
                  'source_observed_at',to_char(((((now() AT TIME ZONE 'America/Bogota')::date-1)+time '09:00')
                    AT TIME ZONE 'America/Bogota') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                  'monitor_evidence',jsonb_build_object('attributed',true),
                  'pp_window',jsonb_build_object('daily_plan_complete',true),
                  'backend_trace',jsonb_build_object('consulta_completa_plan_diario',true))
              FROM (VALUES ('00000000-0000-4000-8000-000000000011'::uuid,false),
                           ('00000000-0000-4000-8000-000000000012'::uuid,true)) v(w,partial);
              INSERT INTO estados_monitor_run_items VALUES
                ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000021','FAILED',1,'SOURCE_PARTIAL',now(),'{}'),
                ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000022','PENDING',0,NULL,NULL,'{}');
              INSERT INTO daily_source_attempts VALUES ((now() AT TIME ZONE 'America/Bogota')::date-1,'cpnu','SUCCESS',1);
            """)
            def read():
                c.execute(QUERY.read_text())
                cols=[x[0] for x in c.description]
                return [dict(zip(cols,row)) for row in c.fetchall()]
            rows=read()
            assert len(rows)==35
            assert rows==read(),"read-only replay changed results"
            pp=[r for r in rows if r['source']=='publicaciones' and r['denominator']==2][0]
            assert pp['complete_with_evidence']==1 and pp['recorded_successes']==2
            assert pp['application_evidence_percent']==50 and pp['all_manifest_items_complete'] is False
            samai=[r for r in rows if r['source']=='samai_estados' and r['recorded_items']==2][0]
            assert samai['denominator'] is None and samai['manifest_issue']=='STATES_MANIFEST_COUNT_MISMATCH'
            cpnu=[r for r in rows if r['source']=='cpnu' and r['recorded_successes']==1][0]
            assert cpnu['denominator'] is None and cpnu['manifest_issue']=='ACTS_SOURCE_MANIFEST_NOT_PERSISTED'
            assert all(r['independently_reconciled_with_origin_receipts'] is False for r in rows)
            c.execute("SELECT count(*) FROM estados_monitor_run_items")
            assert c.fetchone()[0]==4
            print("PASS: 35 day/circuit rows; false success rejected; incomplete/missing manifests have NULL denominator; replay stable and no rows changed")
    finally:
        if connection: connection.close()
        with admin.cursor() as c: c.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(name)))
        admin.close()


if __name__=='__main__': main()

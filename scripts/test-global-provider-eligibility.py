"""Validate the service-only global eligibility RPC against synthetic isolated data."""
import tempfile,subprocess,shutil,socket,sys,os
base=tempfile.mkdtemp(prefix='provider-eligibility-pg-',dir='/tmp');db=base+'/db';b='/usr/lib/postgresql/16/bin/'
s=socket.socket();s.bind(('127.0.0.1',0));port=s.getsockname()[1];s.close();started=False
try:
 subprocess.run([b+'initdb','-D',db,'-U','postgres','-A','trust','--no-locale','--encoding=UTF8'],check=True,stdout=subprocess.DEVNULL)
 subprocess.run([b+'pg_ctl','-D',db,'-l',base+'/log','-o',f'-F -k /tmp -h 127.0.0.1 -p {port}','-w','start'],check=True,stdout=subprocess.DEVNULL);started=True
 for name in ['app_eligibility']:subprocess.run([b+'createdb','-h','/tmp','-p',str(port),'-U','postgres',name],check=True)
 import psycopg2
 c=psycopg2.connect(host='/tmp',port=port,user='postgres',dbname='app_eligibility');c.autocommit=True
 with c.cursor() as q:
  q.execute('''CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
    CREATE TABLE work_items(id uuid PRIMARY KEY,organization_id uuid,radicado text,lifecycle_state text,monitoring_enabled boolean,scraping_enabled boolean,deleted_at timestamptz);
    CREATE TABLE work_item_provider_enrollment(work_item_id uuid,organization_id uuid,provider_key text,enabled boolean);''')
  q.execute(open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),'supabase/migrations/20261128170000_gcp_provider_eligibility_snapshot.sql')).read())
  rad='1'*12+'2026'+'0'*6+'1';uid='00000000-0000-4000-8000-000000000001';uid2='00000000-0000-4000-8000-000000000002';org1='10000000-0000-4000-8000-000000000001';org2='10000000-0000-4000-8000-000000000002'
  q.execute("INSERT INTO work_items VALUES(%s,%s,%s,'ACTIVE',true,false,NULL),(%s,%s,%s,'ACTIVE',true,true,NULL)",(uid,org1,rad,uid2,org2,rad))
  q.execute("INSERT INTO work_item_provider_enrollment VALUES(%s,%s,'cpnu',true),(%s,%s,'publicaciones',true),(%s,%s,'cpnu',true),(%s,%s,'publicaciones',false)",(uid,org1,uid,org1,uid2,org2,uid2,org2))
  def snapshot():
   q.execute('SELECT gcp_provider_eligibility_snapshot(%s)',(rad,));return q.fetchone()[0]
  x=snapshot();assert x['evaluated_work_items']==2 and x['providers']=={'cpnu':True,'publicaciones':False,'samai':False,'samai_estados':False}
  q.execute('UPDATE work_items SET scraping_enabled=false WHERE id=%s',(uid2,));assert not any(snapshot()['providers'].values())
  q.execute('UPDATE work_items SET scraping_enabled=true WHERE id=%s',(uid,));assert snapshot()['providers']['publicaciones']
  q.execute("UPDATE work_items SET lifecycle_state='ARCHIVED' WHERE id=%s",(uid,));assert not any(snapshot()['providers'].values())
  q.execute("UPDATE work_items SET lifecycle_state='ACTIVE',deleted_at=now() WHERE id=%s",(uid,));assert not any(snapshot()['providers'].values())
  q.execute('SELECT gcp_provider_eligibility_snapshot(%s)',(rad[:-1]+'2',));assert q.fetchone()[0]['evaluated_work_items']==0
  q.execute("SELECT has_function_privilege('anon','gcp_provider_eligibility_snapshot(text)','EXECUTE'),has_function_privilege('authenticated','gcp_provider_eligibility_snapshot(text)','EXECUTE'),has_function_privilege('service_role','gcp_provider_eligibility_snapshot(text)','EXECUTE')");assert q.fetchone()==(False,False,True)
 c.close();print('APP SQL: global ANY across organizations, disabled enrollment, lifecycle, deleted, exact instance and service-only ACL passed')
finally:
 if started:subprocess.run([b+'pg_ctl','-D',db,'-m','immediate','-w','stop'],stdout=subprocess.DEVNULL)
 shutil.rmtree(base)

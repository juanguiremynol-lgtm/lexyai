// Node 24+, @electric-sql/pglite 0.5.14 (optional PGLITE_MODULE points to dist/index.js).
import { pathToFileURL } from 'node:url';
const { PGlite } = await import(process.env.PGLITE_MODULE
  ? pathToFileURL(process.env.PGLITE_MODULE).href : '@electric-sql/pglite');
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
const sql = (file) => fs.readFile(new URL('../../' + file, import.meta.url), 'utf8');
const init = async () => {
  const db = new PGlite();
  await db.exec(await sql('supabase/tests/fixtures/mcp_authorization_schema.sql'));
  await db.exec(`
    CREATE ROLE managed_sql_console BYPASSRLS;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT ON TABLES TO managed_sql_console;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO managed_sql_console;
  `);
  const guard = await sql('drizzle/migrations/0068_mcp_release_blocker_hardening.sql');
  await db.exec(guard.match(/CREATE OR REPLACE FUNCTION public\._assert_owner_direct_write[\s\S]+?END \$function\$;/)[0]);
  await db.exec(`
    CREATE FUNCTION public.get_user_organization_id() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE FUNCTION public.is_platform_admin() RETURNS bool LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
    CREATE TABLE public.colombian_holidays(holiday_date date primary key, name text);
    CREATE TABLE public.user_email_connections(id uuid PRIMARY KEY,user_id uuid,provider text,status text);
    CREATE TABLE public.judicial_term_suspensions(active bool,start_date date,end_date date,scope text);
    CREATE TABLE public.work_item_deadlines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),work_item_id uuid,owner_id uuid,organization_id uuid, deadline_type text,label text,description text,trigger_event text,trigger_date date,deadline_date date,business_days_count integer,status text,term_class text,anchor_kind text,anchor_source text,anchor_provenance_note text,supersedes_deadline_id uuid,deadline_status text,bound_party_role text,bound_party_source text,is_judge_side bool,requires_manual_review bool,calculation_meta jsonb,created_at timestamptz DEFAULT now(),closure_reason text,extension_validity text);
    CREATE TABLE public.work_item_tasks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), work_item_id uuid, owner_id uuid, organization_id uuid, title text, description text, priority text, due_date timestamptz, template_key text, status text DEFAULT 'PENDIENTE');
    CREATE TABLE public.peticion_subtypes(code text PRIMARY KEY);
    CREATE TABLE public.peticiones(id uuid PRIMARY KEY, owner_id uuid, recipient_type text);
    GRANT SELECT ON public.peticiones TO authenticated, service_role;
    INSERT INTO public.peticion_subtypes VALUES ('GENERAL'),('DOCUMENTOS_INFORMACION'),('CONSULTA');
    ALTER TABLE public.alert_instances ADD COLUMN owner_id uuid, ADD COLUMN organization_id uuid, ADD COLUMN entity_id uuid, ADD COLUMN entity_type text, ADD COLUMN alert_type text, ADD COLUMN severity text, ADD COLUMN status text, ADD COLUMN title text, ADD COLUMN message text, ADD COLUMN payload jsonb, ADD COLUMN fingerprint text UNIQUE, ADD COLUMN resolved_at timestamptz, ADD COLUMN fired_at timestamptz DEFAULT now();
    INSERT INTO public.workflow_definitions VALUES ('PETICION',true,true);
    INSERT INTO public.workflow_stages_global VALUES ('PETICION','BORRADOR',true,10);
  `);
  const calendar = await sql('supabase/migrations/20260823231557_41585cc2-492c-4025-ae41-fa6fa04398a2.sql');
  await db.exec(calendar.slice(0, calendar.indexOf('-- 1.6')));
  const base = await sql('supabase/migrations/20260823231801_03511790-a771-4651-88a3-eb8ee6ee1712.sql');
  for (const table of ['peticion_work_item_state','peticion_events']) {
    await db.exec(base.match(new RegExp('CREATE TABLE IF NOT EXISTS public\\.' + table + '[\\s\\S]+?\\n\\);'))[0]);
  }
  await db.exec("GRANT SELECT ON peticion_work_item_state, work_item_deadlines, colombian_holidays, alert_instances TO authenticated");
  await db.exec("INSERT INTO public.colombian_holidays VALUES ('2026-12-08','Inmaculada Concepción'),('2026-12-25','Navidad') ON CONFLICT DO NOTHING");
  for (const file of ['0106_peticion_operative_terms','0107_peticion_authority_alerts_mcp_create','0117_mcp_register_peticion_presentation']) {
    await db.exec(await sql('drizzle/migrations/' + file + '.sql'));
  }
  return db;
};

const db = await init();
const user = '11111111-1111-4111-8111-111111111111';
const session = 'bbbbbbbb-1111-4111-8111-111111111111';
const oauth = 'cccccccc-1111-4111-8111-111111111111';
const consent = 'dddddddd-1111-4111-8111-111111111111';
const original = {
  authority_name: "Administración Raíces S.A.S.",
  client_id: "aaaaaaaa-1111-4111-8111-111111111111",
  peticionario: "Lucía Muñoz",
  title: "Petición información – Lucía Muñoz",
  presented: true,
  fecha_presentacion: "2026-12-10",
  fuente: "OUTLOOK",
  canal: "EMAIL_OFICIAL",
  soporte: "Copia verificada en Outlook.",
  componentes: ["DOCUMENTOS_INFORMACION", "GENERAL_INTERVENCION"],
  idempotency_key: "synthetic-peticion-outlook-dec-10",
};
await db.query("INSERT INTO auth.users(id) VALUES ($1)",[user]);
await db.query("INSERT INTO auth.sessions VALUES ($1,$2,$3,'andromeda:manage',NULL)", [session,user,oauth]);
await db.query("INSERT INTO auth.oauth_clients VALUES ($1,NULL)", [oauth]);
await db.query("INSERT INTO auth.oauth_consents VALUES ($1,$2,$3,'2026-01-01',NULL)", [consent,user,oauth]);
await db.query("INSERT INTO public.mcp_client_grants VALUES ($1,$2,$3,'2026-01-01','manage',NULL)", [user,oauth,consent]);
await db.query("INSERT INTO public.clients(id,owner_id) VALUES ($1,$2)", [original.client_id,user]);
await db.query("SELECT set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:user,role:'authenticated',client_id:oauth,session_id:session,scope:'andromeda:manage'})]);
const args = [original.title,original.client_id,original.peticionario,original.authority_name,
  original.referencia_autoridad ?? null,original.presented,original.fecha_presentacion,original.canal,
  original.fuente,original.soporte,original.componentes,original.idempotency_key];
try {
  await db.query("SELECT public.mcp_create_peticion($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)", args);
  throw Error("La falla esperada no se reprodujo.");
} catch (e) {
  console.log({ code:e.code,message:e.message,detail:e.detail??null,context:e.where??null});
  assert.equal(e.code, '22023');
  assert.equal(e.message, 'OUTLOOK_REQUIERE_CORREO_VINCULADO');
}
const effects = (await db.query("SELECT (SELECT count(*)::int FROM work_items) asunto,(SELECT count(*)::int FROM mcp_idempotency) idempotencia,(SELECT count(*)::int FROM mcp_action_audit) auditoria,(SELECT count(*)::int FROM work_item_deadlines) terminos")).rows[0];
assert.deepEqual(effects,{asunto:0,idempotencia:0,auditoria:0,terminos:0});
console.log({fixture:'previous implementation rejected Outlook without a linked message',effects});
const v2 = "SELECT public.mcp_create_peticion_v2($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS result";
await db.exec(await sql('drizzle/migrations/0125_peticion_outlook_verified_creation.sql'));
await assert.rejects(db.query(v2,[...args,null]), e=>e.message==='OUTLOOK_REQUIERE_EVIDENCIA_VERIFICADA');
const conn='eeeeeeee-1111-4111-8111-111111111111';
const evidence='ffffffff-1111-4111-8111-111111111111';
await db.query("INSERT INTO user_email_connections VALUES ($1,$2,'outlook','CONNECTED')",[conn,user]);
await db.query(`INSERT INTO peticion_outlook_evidence
  (id,user_id,connection_id,client_id,message_id,internet_message_id,sent_at,recipients,recipient_email,sender,
   subject,authority_name,document_ref,document_version,sha256)
 VALUES ($1,$2,$3,$4,'local-synthetic-provider-key','<local-synthetic@example.test>',
         '2026-12-10T13:01:22-05:00',ARRAY['recipient@example.test'],'recipient@example.test',
         'lawyer@example.test','Synthetic fixture only',$5,'LEX-DOC-999999',1,repeat('a',64))`,[evidence,user,conn,original.client_id,original.authority_name]);
const attempt = (overrides, evidenceId = evidence) =>
  db.query(v2,[...args.map((value, index) => overrides[index] ?? value), evidenceId]);
await assert.rejects(attempt({1:'99999999-1111-4111-8111-111111111111'}), /EVIDENCIA_OUTLOOK_IDENTIDAD_INCOMPATIBLE/);
await assert.rejects(attempt({3:'Otra sociedad diferente S.A.S.'}), /EVIDENCIA_OUTLOOK_IDENTIDAD_INCOMPATIBLE/);
await assert.rejects(attempt({6:'2026-12-11'}), /EVIDENCIA_OUTLOOK_FECHA_INCOMPATIBLE/);
await assert.rejects(attempt({9:'x'.repeat(901)}), /SOPORTE_REQUERIDO/);
await assert.rejects(attempt({10:['GENERAL_INTERVENCION',null]}), /COMPONENTES_INVALIDOS/);
await assert.rejects(attempt({}, '88888888-1111-4111-8111-111111111111'), /EVIDENCIA_OUTLOOK_NO_DISPONIBLE/);
// One document version for the same recipient remains one filing on another message ID.
await assert.rejects(db.query(`INSERT INTO peticion_outlook_evidence
  (user_id,connection_id,client_id,message_id,internet_message_id,sent_at,recipients,recipient_email,sender,
   authority_name,document_ref,document_version,sha256)
  SELECT user_id,connection_id,client_id,'second-message','<second@example.test>',sent_at,
    recipients,recipient_email,sender,authority_name,document_ref,document_version,sha256
  FROM peticion_outlook_evidence WHERE id=$1`,[evidence]), {code:'23505'});
const rows=(await db.query(v2,[...args,evidence])).rows;
const result=rows[0].result;
assert.equal(result.outcome,'CREATED');
assert.equal(result.recepcion_acreditada,false);
const saved = (await db.query('SELECT title FROM work_items WHERE id=$1',[result.work_item_id])).rows[0];
assert.equal(saved.title,original.title);
const events=(await db.query('SELECT event_code,event_date::text FROM peticion_events WHERE work_item_id=$1',[result.work_item_id])).rows;
assert.ok(events.some(event=>event.event_code==='EMAIL_ENVIO_OBSERVADO' && event.event_date==='2026-12-10'));
assert.ok(events.some(event=>event.event_code==='PRESENTACION_REGISTRADA' && event.event_date==='2026-12-10'));
assert.equal(result.presented_on,'2026-12-10');
assert.equal(result.deadlines.length,2);
assert.deepEqual(result.deadlines.map(x=>[x.component,x.expected_due_date]), [
  ['DOCUMENTOS_INFORMACION','2026-12-24'],
  ['GENERAL_INTERVENCION','2027-01-04'],
]);
console.log({fixture:'verified synthetic provider evidence, private recipient and historical filing', outcome:result.outcome,
  dates:result.deadlines.map(x=>[x.component,x.expected_due_date,x.business_days_left]),
  recepcion_acreditada:result.recepcion_acreditada});
const replay=(await db.query(v2,[...args,evidence])).rows[0].result;
assert.equal(replay.work_item_id,result.work_item_id);
assert.equal(replay.replayed,true);
await assert.rejects(attempt({9:'Cambio de soporte con la misma llave'}), /IDEMPOTENCY_KEY_REUSED/);
const second=(await db.query(v2,[...args.slice(0,11),'distinct-second-key',evidence])).rows[0].result;
assert.equal(second.work_item_id,result.work_item_id);
assert.equal(second.outcome,'ALREADY_EXISTS');

await db.exec("SET ROLE authenticated");
await assert.rejects(db.query(v2,[...args,evidence]), {code:'42501'});
await assert.rejects(db.query("SELECT * FROM peticion_outlook_evidence"), {code:'42501'});
await db.exec("RESET ROLE");
await db.exec("SET ROLE managed_sql_console");
await assert.rejects(db.query(v2,[...args,evidence]), {code:'42501'});
await assert.rejects(db.query("SELECT * FROM peticion_outlook_evidence"), {code:'42501'});
await db.exec("RESET ROLE");
await db.exec(await sql('supabase/release/peticion_outlook_verified_creation_enable.sql'));
await db.exec("SET ROLE authenticated");
const released=(await db.query(v2,[...args,evidence])).rows[0].result;
assert.equal(released.work_item_id,result.work_item_id);
await db.exec("RESET ROLE");

const readStatus = async () => (await db.query(
  "SELECT public.peticion_status($1, date '2026-12-19') AS result", [result.work_item_id],
)).rows[0].result;
const existingRecords = async () => (await db.query(`
  SELECT jsonb_build_object(
    'matter', (SELECT to_jsonb(w) FROM work_items w WHERE w.id=$1),
    'state', (SELECT to_jsonb(s) FROM peticion_work_item_state s WHERE s.work_item_id=$1),
    'terms', (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM work_item_deadlines d WHERE d.work_item_id=$1),
    'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM peticion_events e WHERE e.work_item_id=$1),
    'anchors', (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.version) FROM peticion_anchor_versions a WHERE a.work_item_id=$1),
    'evidence', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM peticion_outlook_evidence e WHERE e.work_item_id=$1)
  ) AS snapshot`, [result.work_item_id])).rows[0].snapshot;
const existingBefore = await existingRecords();
const originalStatus = await readStatus();
await db.exec(await sql('supabase/release/peticion_recipient_label_install_20261219.sql'));
assert.equal((await readStatus()).terms[0].attribution, 'AUTORIDAD_ADMINISTRATIVA');
await db.exec("SET ROLE anon");
await assert.rejects(
  db.query("SELECT public.peticion_set_recipient_type($1,'PARTICULAR')", [result.work_item_id]),
  {code:'42501'},
);
await db.exec("RESET ROLE");
await db.exec("SET ROLE authenticated");
await assert.rejects(
  db.query("SELECT public.peticion_set_recipient_type($1,'OTRO')", [result.work_item_id]),
  {code:'22023'},
);
for (let i = 0; i < 2; i++) {
  const updated = await db.query("SELECT public.peticion_set_recipient_type($1,'PARTICULAR') AS tipo", [result.work_item_id]);
  assert.equal(updated.rows[0].tipo, 'PARTICULAR');
}
const privateStatus = await readStatus();
await db.exec("RESET ROLE");
assert.equal(privateStatus.recipient_type, 'PARTICULAR');
assert.ok(privateStatus.terms.every((term) => term.attribution === 'ENTIDAD_PRIVADA'));
const comparableStatus = ({recipient_type, terms, ...rest}) => ({
  ...rest, terms: terms.map(({attribution, obligation_note, ...term}) => term),
});
assert.deepEqual(comparableStatus(privateStatus), comparableStatus(originalStatus));
assert.deepEqual(await existingRecords(), existingBefore);
const classifiedSql = "SELECT public.mcp_create_peticion_v3($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) AS result";
const classified = async (params) => (await db.query(classifiedSql, params)).rows[0].result;
await db.exec(await sql('supabase/release/peticion_recipient_creation_install.sql'));
await db.exec("SET ROLE authenticated");
await assert.rejects(classified([...args,evidence,'ENTIDAD_PRIVADA']), {code:'42501'});
await db.exec("RESET ROLE");
await db.exec(await sql('supabase/release/peticion_recipient_creation_enable.sql'));
await db.exec("SET ROLE authenticated");
const existing = await classified([...args,evidence,'AUTORIDAD_ADMINISTRATIVA']);
assert.equal(existing.work_item_id, result.work_item_id);
assert.equal(existing.recipient_attribution, 'ENTIDAD_PRIVADA');
assert.equal(existing.outcome,'RECONCILED');
assert.equal(existing.creada,false);
const platform = [...args.slice(0,7),'PLATAFORMA','PLATAFORMA',args[9],args[10],'synthetic-platform-private',null,'ENTIDAD_PRIVADA'];
const platformCreated = await classified(platform);
assert.equal(platformCreated.recipient_attribution, 'ENTIDAD_PRIVADA');
assert.deepEqual(platformCreated.deadlines.map(t=>[t.component,t.expected_due_date,t.attribution]), result.deadlines.map(
  t=>[t.component,t.expected_due_date,'ENTIDAD_PRIVADA'],
));
assert.equal((await classified(platform)).work_item_id, platformCreated.work_item_id);
await assert.rejects(classified([...platform.slice(0,-1),'AUTORIDAD_ADMINISTRATIVA']), /IDEMPOTENCY_KEY_REUSED/);
const pending = [...args.slice(0,5),false,null,null,null,null,null,'synthetic-unpresented-private',null,'ENTIDAD_PRIVADA'];
const pendingCreated = await classified(pending);
assert.equal(pendingCreated.recipient_attribution, 'ENTIDAD_PRIVADA');
assert.equal(pendingCreated.status, 'FECHA_PRESENTACION_PENDIENTE');
assert.deepEqual(pendingCreated.deadlines, []);
await db.exec("RESET ROLE");
const evidence2=(await db.query(`INSERT INTO peticion_outlook_evidence
  (user_id,connection_id,client_id,message_id,internet_message_id,sent_at,recipients,recipient_email,sender,
   authority_name,document_ref,document_version,sha256)
  SELECT user_id,connection_id,client_id,'new-test-message','<new-test@example.test>',sent_at,
    recipients,recipient_email,sender,authority_name,'LEX-DOC-999998',document_version,sha256
  FROM peticion_outlook_evidence WHERE id=$1 RETURNING id`,[evidence])).rows[0].id;
await db.exec("SET ROLE authenticated");
const verifiedPrivate=await classified([...args.slice(0,11),'new-outlook-classified-key',evidence2,'ENTIDAD_PRIVADA']);
assert.equal(verifiedPrivate.recipient_attribution, 'ENTIDAD_PRIVADA');
assert.equal(verifiedPrivate.outcome, 'CREATED');
assert.equal(verifiedPrivate.recepcion_acreditada, false);
assert.deepEqual(verifiedPrivate.deadlines.map(t=>t.expected_due_date),result.deadlines.map(t=>t.expected_due_date));
await db.exec("RESET ROLE");
const nativeSession='bbbbbbbb-2222-4111-8111-111111111111';
await db.query("INSERT INTO auth.sessions VALUES ($1,$2,NULL,NULL,NULL)",[nativeSession,user]);
const setClaims=claims=>db.query("SELECT set_config('request.jwt.claims',$1,false)",[JSON.stringify(claims)]);
await setClaims({sub:user,role:'authenticated',session_id:nativeSession});
await db.exec("SET ROLE authenticated");
const nativeInsert = `INSERT INTO work_items (owner_id,workflow_type,title,authority_name,source_payload)
  VALUES ($1,'PETICION','Petición de prueba web','Entidad de prueba web',
    jsonb_build_object('peticion_recipient_type_at_creation',$2::text)) RETURNING id`;
await assert.rejects(db.query(nativeInsert,[user,'INCORRECTO']), {code:'MCP22'});
const native=(await db.query(nativeInsert,[user,'ENTIDAD_PRIVADA'])).rows[0].id;
const readNative=()=>db.query("SELECT public.peticion_status($1,date '2026-12-19') AS result",[native]);
assert.equal((await readNative()).rows[0].result.recipient_type,'PARTICULAR');
assert.deepEqual((await readNative()).rows[0].result.terms,[]);
await db.query("SELECT public.peticion_register_presentation($1,'2026-12-10','USUARIO_DECLARADO','Soporte sintético',ARRAY['DOCUMENTOS_INFORMACION','GENERAL_INTERVENCION'],NULL,NULL,true,NULL)",[native]);
assert.deepEqual((await readNative()).rows[0].result.terms.map(t=>[t.expected_due_date,t.attribution]),
  result.deadlines.map(t=>[t.expected_due_date,'ENTIDAD_PRIVADA']));
await db.exec("RESET ROLE");
await setClaims({sub:user,role:'authenticated',client_id:oauth,session_id:session,scope:'andromeda:manage'});
assert.deepEqual(await existingRecords(), existingBefore);
await db.exec(await sql('supabase/release/peticion_recipient_creation_rollback.sql'));
await db.exec("SET ROLE authenticated");
await assert.rejects(classified(platform), {code:'42501'});
await db.exec("RESET ROLE");
assert.equal((await readNative()).rows[0].result.recipient_type,'PARTICULAR');
console.log({native_creation:true, classified_mcp_platform:true, classified_mcp_outlook:true,
  classified_mcp_pending:true, unchanged_existing_records:true, idempotent_classification:true});
await db.exec(await sql('supabase/release/peticion_recipient_label_rollback_20261219.sql'));
assert.deepEqual(await readStatus(), originalStatus);
assert.equal((await db.query(
  "SELECT recipient_type FROM peticion_recipient_classification WHERE work_item_id=$1", [result.work_item_id],
)).rows[0].recipient_type, 'PARTICULAR');
assert.deepEqual(await existingRecords(), existingBefore);
console.log({private_recipient_label:true, previous_dates_and_records_preserved:true, read_projection_rollback:true});

await db.query("UPDATE auth.sessions SET scopes = 'andromeda:read' WHERE id = $1",[session]);
await db.exec("SET ROLE authenticated");
await assert.rejects(db.query(v2,[...args,evidence]), {code:'MCP01'});
await db.exec("RESET ROLE");
console.log({replay:true, different_key_same_matter:true, release_gate:true, private_table:true, read_scope_denied:true});
await db.exec(await sql('supabase/release/peticion_outlook_verified_creation_rollback.sql'));
await db.exec("SET ROLE authenticated");
await assert.rejects(db.query(v2,[...args,evidence]), {code:'42501'});
await db.exec("RESET ROLE");
const preserved=(await db.query("SELECT work_item_id FROM peticion_outlook_evidence WHERE id=$1",[evidence])).rows[0];
assert.equal(preserved.work_item_id,result.work_item_id);
await db.close();

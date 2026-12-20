// Node 24+, PGlite with PostgreSQL 17+ (set PGLITE_MODULE if not installed in the repo).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { PGlite } = await import(process.env.PGLITE_MODULE
  ? pathToFileURL(process.env.PGLITE_MODULE).href : '@electric-sql/pglite');
const sql = (file) => readFile(new URL(file, import.meta.url), 'utf8');
const db = new PGlite();
const sandbox = 'sandbox_exec_qvuukbqcvlnvmcvcruji';
const tables = [
  'upstream_workflow_capability', 'workflow_missing_rules', 'workflow_stage_code_mappings',
  'workflow_event_stage_patterns', '_iter63_reclass_report', 'despacho_privacy_rate',
  'despacho_coverage', 'despacho_coverage_transitions', 'courthouse_directory', 'court_emails',
];
const reports = ['estados_coverage_summary', 'estados_coverage_reconciliation'];
const projectedColumns = 'radicado_prefix, provider_key, publishes, publishes_from, publishes_until, '
  + 'from_confidence, until_confidence, monthly_presence';
const member = '10000000-0000-4000-8000-000000000001';
const owner = '10000000-0000-4000-8000-000000000002';
const platform = '10000000-0000-4000-8000-000000000003';
const formerMember = '10000000-0000-4000-8000-000000000004';
const incomplete = '10000000-0000-4000-8000-000000000005';
const sessionFor = (user) => user.replace(/^10/, '20');

async function role(name, claims = {}) {
  await db.exec(`RESET ROLE; SET ROLE ${name}`);
  await db.query("SELECT set_config('request.jwt.claims', $1, false)", [JSON.stringify(claims)]);
}

async function asUser(user, withSession = true) {
  await role('authenticated', { role: 'authenticated', sub: user,
    ...(withSession ? { session_id: sessionFor(user) } : {}) });
}

async function scalar(query, parameters = []) {
  const result = await db.query(query, parameters);
  assert.equal(result.rows.length, 1, query);
  return Object.values(result.rows[0])[0];
}

const denied = (query, parameters = []) => assert.rejects(
  () => db.query(query, parameters), { code: '42501' }, query,
);

async function count(table, expected, column = '*') {
  assert.equal(Number(await scalar(`SELECT count(${column}) FROM public.${table}`)), expected, table);
}

async function accessSnapshot() {
  await role('postgres');
  return {
    tables: (await db.query(`SELECT c.relname, a.grantee, a.privilege_type, a.is_grantable
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])
      ORDER BY c.relname, a.grantee, a.privilege_type`, [tables])).rows,
    policies: (await db.query(`SELECT tablename, policyname, roles, cmd, permissive, qual, with_check
      FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1::text[])
      ORDER BY tablename, policyname`, [tables])).rows,
    columns: (await db.query(`SELECT c.relname, col.attname, a.grantee, a.privilege_type, a.is_grantable
      FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid
      CROSS JOIN LATERAL aclexplode(col.attacl) a
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])
      ORDER BY c.relname, col.attname, a.grantee, a.privilege_type`, [tables])).rows,
    functions: (await db.query(`SELECT p.proname, a.grantee, a.privilege_type, a.is_grantable
      FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[])
      ORDER BY p.proname, a.grantee, a.privilege_type`, [[...reports, 'contribute_court_email']])).rows,
  };
}

try {
  // Reuse the actual MCP caller / role checks in the existing auth fixture.
  await db.exec(await sql('fixtures/mcp_authorization_schema.sql'));
  await db.exec(`
    ALTER ROLE service_role BYPASSRLS;
    CREATE ROLE sandbox_exec BYPASSRLS;
    CREATE ROLE ${sandbox} BYPASSRLS;
    CREATE TYPE public.app_role AS ENUM ('owner', 'admin', 'member');
    CREATE TABLE public.fixture_app_roles (user_id uuid, role public.app_role);
    CREATE FUNCTION public.is_platform_admin_check(uid uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = uid)
    $$;
    CREATE FUNCTION public.is_platform_admin() RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT public.is_platform_admin_check(auth.uid())
    $$;
    CREATE FUNCTION public.has_role(uid uuid, required_role public.app_role) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT EXISTS (SELECT 1 FROM public.fixture_app_roles WHERE user_id = uid AND role = required_role)
    $$;
    ALTER TABLE public.organization_memberships ENABLE ROW LEVEL SECURITY;
    CREATE POLICY fixture_membership_self ON public.organization_memberships
      FOR SELECT TO authenticated USING (user_id = auth.uid());
    ALTER TABLE public.profiles ADD COLUMN profile_completed_at timestamptz;
    ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY fixture_profile_self ON public.profiles
      FOR SELECT TO authenticated USING (id = auth.uid());

    CREATE TABLE public.upstream_workflow_capability (id integer PRIMARY KEY);
    CREATE TABLE public.workflow_missing_rules (id integer PRIMARY KEY);
    CREATE TABLE public.workflow_stage_code_mappings (id integer PRIMARY KEY);
    CREATE TABLE public.workflow_event_stage_patterns (id integer PRIMARY KEY);
    CREATE TABLE public._iter63_reclass_report (id integer PRIMARY KEY);
    CREATE TABLE public.despacho_privacy_rate (id integer PRIMARY KEY);
    CREATE TABLE public.despacho_coverage_transitions (id integer PRIMARY KEY);
    CREATE TABLE public.despacho_coverage (
      id integer PRIMARY KEY, radicado_prefix text, provider_key text, publishes bool,
      publishes_from date, publishes_until date, from_confidence text, until_confidence text,
      monthly_presence jsonb, note text, evidence jsonb, portal_alias text, census_source text,
      annual_volumes jsonb, control_result jsonb
    );
    CREATE TABLE public.courthouse_directory (id integer PRIMARY KEY);
    CREATE TABLE public.court_emails (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), court_code text UNIQUE, court_name text NOT NULL,
      court_email text, court_city text, source text, contributed_by uuid, updated_at timestamptz DEFAULT now()
    );
    ${tables.map((table) => `
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
      GRANT ALL ON public.${table} TO anon, authenticated, service_role;
      GRANT SELECT, INSERT ON public.${table} TO sandbox_exec, ${sandbox};
    `).join('')}
    ${tables.filter((table) => !['court_emails', 'despacho_coverage'].includes(table))
      .map((table) => `INSERT INTO public.${table} VALUES (1);`).join('')}
    INSERT INTO public.despacho_coverage (id, radicado_prefix, provider_key, publishes, note, evidence)
      VALUES (1, '000000000000', 'fixture', true, 'synthetic internal note', '{"fixture":true}');
    INSERT INTO public.court_emails (court_code, court_name, court_email, source)
      VALUES ('FIX-CURATED', 'Curated fixture', 'curated@example.invalid', 'platform');

    CREATE POLICY "Authenticated read upstream capability" ON public.upstream_workflow_capability
      FOR SELECT TO authenticated USING (true);
    CREATE POLICY missing_rules_select_authenticated ON public.workflow_missing_rules
      FOR SELECT TO authenticated USING (true);
    CREATE POLICY missing_rules_admin_write ON public.workflow_missing_rules FOR ALL TO authenticated
      USING (public.is_platform_admin_check(auth.uid()) OR public.has_role(auth.uid(), 'owner'::public.app_role)
        OR public.has_role(auth.uid(), 'admin'::public.app_role))
      WITH CHECK (public.is_platform_admin_check(auth.uid()) OR public.has_role(auth.uid(), 'owner'::public.app_role)
        OR public.has_role(auth.uid(), 'admin'::public.app_role));
    CREATE POLICY "stage code mappings readable" ON public.workflow_stage_code_mappings FOR SELECT USING (true);
    CREATE POLICY workflow_event_patterns_read ON public.workflow_event_stage_patterns FOR SELECT USING (true);
    CREATE POLICY workflow_event_patterns_admin ON public.workflow_event_stage_patterns FOR ALL TO authenticated
      USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
    CREATE POLICY "iter63 report readable" ON public._iter63_reclass_report FOR SELECT TO authenticated USING (true);
    CREATE POLICY "privacy rate readable by authenticated" ON public.despacho_privacy_rate FOR SELECT TO authenticated USING (true);
    CREATE POLICY "privacy rate managed by service role" ON public.despacho_privacy_rate
      FOR ALL TO service_role USING (true) WITH CHECK (true);
    CREATE POLICY "authenticated read despacho coverage" ON public.despacho_coverage FOR SELECT TO authenticated USING (true);
    CREATE POLICY "authenticated read coverage transitions" ON public.despacho_coverage_transitions
      FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Authenticated users can read courthouse directory" ON public.courthouse_directory
      FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Authenticated users can read court_emails" ON public.court_emails FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Platform admins can contribute court_emails" ON public.court_emails FOR INSERT TO authenticated
      WITH CHECK (EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid()));
    CREATE POLICY "Contributors can update their court_emails" ON public.court_emails FOR UPDATE TO authenticated
      USING (contributed_by = auth.uid() OR EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid()));

    -- Only the ACL wrapper and preservation of the internal reports are under test here.
    CREATE FUNCTION public.estados_coverage_summary() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $$
      SELECT jsonb_build_object('count', count(*)) FROM public.despacho_coverage
    $$;
    CREATE FUNCTION public.estados_coverage_reconciliation() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $$
      SELECT jsonb_build_object('count', count(*)) FROM public.despacho_coverage_transitions
    $$;
    GRANT EXECUTE ON FUNCTION public.estados_coverage_summary(), public.estados_coverage_reconciliation()
      TO PUBLIC, anon, authenticated, service_role, ${sandbox};
    CREATE FUNCTION public.contribute_court_email(p_court_name text, p_court_email text,
      p_court_city text DEFAULT NULL, p_court_code text DEFAULT NULL)
      RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    REVOKE ALL ON FUNCTION public.contribute_court_email(text,text,text,text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.contribute_court_email(text,text,text,text)
      TO anon, authenticated, service_role, ${sandbox};
  `);

  for (const user of [member, owner, platform, formerMember, incomplete]) {
    await db.query('INSERT INTO auth.users(id) VALUES ($1)', [user]);
    await db.query('INSERT INTO auth.sessions VALUES ($1, $2, NULL, NULL, NULL)', [sessionFor(user), user]);
  }
  for (const user of [member, owner, incomplete]) {
    await db.query("INSERT INTO public.organization_memberships VALUES ('30000000-0000-4000-8000-000000000001', $1, 'member')", [user]);
    await db.query('INSERT INTO public.profiles(id, profile_completed_at) VALUES ($1, $2)',
      [user, user === incomplete ? null : '2026-12-19T00:00:00Z']);
  }
  await db.query('INSERT INTO public.platform_admins VALUES ($1)', [platform]);
  await db.query("INSERT INTO public.fixture_app_roles VALUES ($1, 'owner'), ($2, 'owner')", [owner, formerMember]);

  const baseline = await accessSnapshot();
  await db.exec(await sql('../release/andromeda_catalog_access_install_20261219.sql'));

  for (const table of tables) {
    assert.equal(await scalar("SELECT has_table_privilege('authenticated', $1, 'TRUNCATE, MAINTAIN, REFERENCES, TRIGGER')", [table]), false);
    assert.equal(await scalar("SELECT has_table_privilege('anon', $1, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, MAINTAIN, REFERENCES, TRIGGER')", [table]), false);
  }
  await role('anon', { role: 'anon' });
  for (const table of tables) await denied(`SELECT * FROM public.${table}`);
  for (const report of reports) await denied(`SELECT public.${report}()`);

  // SET ROLE authenticated without claims is not a trusted worker under SECURITY DEFINER.
  await role('authenticated');
  assert.equal(await scalar('SELECT public._mcp_is_trusted_backend()'), false);
  for (const report of reports) await denied(`SELECT public.${report}()`);
  await count('upstream_workflow_capability', 0);

  await asUser(formerMember);
  await count('upstream_workflow_capability', 0);
  await count('workflow_missing_rules', 0);
  await count('despacho_coverage', 0, 'radicado_prefix');
  await count('courthouse_directory', 0);
  await count('court_emails', 0);
  await denied("SELECT public.contribute_court_email('Court', 'member@example.invalid')");

  await asUser(incomplete);
  await count('upstream_workflow_capability', 0);
  await count('workflow_missing_rules', 0);
  await count('despacho_coverage', 0, 'radicado_prefix');
  await count('courthouse_directory', 0);
  await denied("SELECT public.contribute_court_email('Court', 'member@example.invalid')");

  await asUser(member);
  await count('upstream_workflow_capability', 1);
  await count('workflow_missing_rules', 1);
  await count('workflow_stage_code_mappings', 0);
  await count('workflow_event_stage_patterns', 0);
  await count('despacho_privacy_rate', 0);
  await count('court_emails', 1);
  await count('courthouse_directory', 1);
  assert.equal((await db.query(`SELECT ${projectedColumns} FROM public.despacho_coverage`)).rows.length, 1);
  for (const field of ['note', 'evidence', 'portal_alias', 'census_source', 'annual_volumes', 'control_result', '*']) {
    await denied(`SELECT ${field} FROM public.despacho_coverage`);
  }
  for (const table of ['_iter63_reclass_report', 'despacho_coverage_transitions']) {
    await denied(`SELECT * FROM public.${table}`);
  }
  for (const report of reports) await denied(`SELECT public.${report}()`);
  await denied('INSERT INTO public.workflow_missing_rules VALUES (2)');
  await denied("UPDATE public.court_emails SET court_email = 'direct@example.invalid'");

  const contribute = "SELECT public.contribute_court_email('Court fixture', $1, NULL, $2)";
  const contribution = await scalar(contribute, ['first@example.invalid', '  FIX-MEMBER  ']);
  assert.equal(await scalar(contribute, ['second@example.invalid', 'FIX-MEMBER']), contribution);
  await asUser(member, false);
  await denied(contribute, ['unverified@example.invalid', 'FIX-MEMBER']);
  await asUser(owner);
  await denied(contribute, ['other-user@example.invalid', 'FIX-MEMBER']);
  await db.query('INSERT INTO public.workflow_missing_rules VALUES (2)');
  await db.query('DELETE FROM public.workflow_missing_rules WHERE id = 2');

  await asUser(platform);
  for (const table of ['upstream_workflow_capability', 'workflow_missing_rules', 'workflow_stage_code_mappings',
    'workflow_event_stage_patterns', 'despacho_privacy_rate', 'courthouse_directory']) await count(table, 1);
  await db.query('INSERT INTO public.workflow_event_stage_patterns VALUES (2)');
  await db.query('DELETE FROM public.workflow_event_stage_patterns WHERE id = 2');
  for (const report of reports) {
    assert.deepEqual(await scalar(`SELECT public.${report}()`), { count: 1 });
    await denied(`SELECT public._${report}_internal()`);
  }
  assert.equal(await scalar(contribute, ['platform@example.invalid', 'FIX-MEMBER']), contribution);
  assert.equal(await scalar("SELECT contributed_by FROM public.court_emails WHERE court_code='FIX-MEMBER'"), member);
  await denied(contribute, ['platform@example.invalid', 'FIX-CURATED']);
  await denied('DELETE FROM public.court_emails');

  await role('service_role', { role: 'service_role' });
  assert.equal(await scalar('SELECT public._mcp_is_trusted_backend()'), true);
  for (const table of tables) await count(table, table === 'court_emails' ? 2 : 1);
  assert.equal(await scalar('SELECT note FROM public.despacho_coverage'), 'synthetic internal note');
  for (const report of reports) assert.deepEqual(await scalar(`SELECT public.${report}()`), { count: 1 });
  await role(sandbox);
  for (const report of reports) await denied(`SELECT public.${report}()`);
  await denied('SELECT evidence FROM public.despacho_coverage');

  await role('postgres');
  assert.equal(await scalar('SELECT public._mcp_is_trusted_backend()'), true);
  for (const report of reports) assert.deepEqual(await scalar(`SELECT public.${report}()`), { count: 1 });
  await db.exec(await sql('../release/andromeda_catalog_access_rollback_20261219.sql'));
  assert.deepEqual(await accessSnapshot(), baseline, 'rollback restores ACLs and policies');
  assert.equal(await scalar("SELECT to_regprocedure('public.app_catalog_access()') IS NULL"), true);
  // Clean environments never ran the historic report repair.
  await db.exec('DROP TABLE public._iter63_reclass_report');
  const cleanBaseline = await accessSnapshot();
  await db.exec(await sql('../release/andromeda_catalog_access_install_20261219.sql'));
  assert.equal(await scalar("SELECT to_regclass('public._iter63_reclass_report') IS NULL"), true);
  await db.exec(await sql('../release/andromeda_catalog_access_rollback_20261219.sql'));
  assert.deepEqual(await accessSnapshot(), cleanBaseline, 'rollback works without the historical table');
  console.log('Catalog visibility, column restrictions, court contributions, trusted workers and rollback passed.');
} finally {
  await db.close();
}

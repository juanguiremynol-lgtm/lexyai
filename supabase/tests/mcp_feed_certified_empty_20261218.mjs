// Node 24+, @electric-sql/pglite 0.5.14. PGLITE_MODULE may point to dist/index.js.
// Run with node supabase/tests/mcp_feed_certified_empty_20261218.mjs.
// Synthetic data, in-memory PostgreSQL only. Never connects to an application database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { PGlite } = await import(process.env.PGLITE_MODULE
  ? pathToFileURL(process.env.PGLITE_MODULE).href : '@electric-sql/pglite');
const db = new PGlite();
const sql = file => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const install = sql('../release/mcp_feed_certified_empty_install_20261218.sql');
const rollback = sql('../release/mcp_feed_certified_empty_rollback_20261218.sql');
const feed = 'public._mcp_feed_freshness(uuid,uuid[])';
const step = 'public._mcp_feed_step(uuid,uuid,text,timestamptz,text,uuid,timestamptz,timestamptz,integer)';
const visible = '00000000-0000-4000-8000-000000000001';
const hidden = '00000000-0000-4000-8000-000000000002';

async function setup() {
  // Install the same table shape as the historical freshness regression.
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE mcp_feed_executor NOLOGIN NOBYPASSRLS IN ROLE authenticated;
    CREATE TABLE work_items(id uuid PRIMARY KEY, monitoring_enabled boolean, title text,
      radicado text, deleted_at timestamptz, lifecycle_state text, organization_id uuid,
      stage text, workflow_type text, fixture_owner text, last_synced_at timestamptz, scrape_status text);
    CREATE TABLE work_item_sync_timeline(id uuid DEFAULT gen_random_uuid() PRIMARY KEY, work_item_id uuid,
      provider text, providers text[], operation text, function_name text,
      created_at timestamptz DEFAULT now(), started_at timestamptz DEFAULT now() - interval '5 minutes',
      finished_at timestamptz, status text, error_code text, metadata jsonb, records_inserted integer DEFAULT 0, records_skipped integer DEFAULT 0);
    CREATE TABLE work_item_provider_enrollment(work_item_id uuid, organization_id uuid, enabled boolean, provider_key text, scope text);
    CREATE FUNCTION mcp_caller_context() RETURNS jsonb LANGUAGE sql STABLE AS
      $$ SELECT jsonb_build_object('authenticated', current_user = 'mcp_feed_executor') $$;
    CREATE FUNCTION provider_chain_for_workflow(text) RETURNS text[] LANGUAGE sql AS $$ SELECT ARRAY['cpnu','publicaciones'] $$;
    CREATE FUNCTION provider_scope(text) RETURNS text LANGUAGE sql AS $$ SELECT CASE $1 WHEN 'cpnu' THEN 'ACTS' ELSE 'PUBS' END $$;
    ALTER TABLE work_items ENABLE ROW LEVEL SECURITY;
    CREATE POLICY fixture_visible ON work_items USING(fixture_owner=current_user);
    GRANT SELECT ON work_items, work_item_provider_enrollment, work_item_sync_timeline TO authenticated;
    INSERT INTO work_items(id, monitoring_enabled, lifecycle_state, fixture_owner) VALUES
      ('${visible}', true, 'ACTIVE', 'mcp_feed_executor'), ('${hidden}', true, 'ACTIVE', 'another-user');
    -- Keep an issue visible even when the provider under test has a successful read.
    INSERT INTO work_item_sync_timeline(work_item_id, provider, operation, status, finished_at) VALUES
      ('${visible}', 'fixture', 'acts', 'partial', now()), ('${hidden}', 'hidden', 'acts', 'partial', now());
  `);
  await db.exec(Buffer.from(sql('fixtures/mcp_freshness_before_20261128.sql.b64'), 'base64').toString());
  await db.exec(sql('../release/mcp_freshness_plan_install_20261128.sql'));
  await db.exec(sql('../release/mcp_freshness_source_observation_install_20261128.sql'));
  await db.exec(sql('../../drizzle/migrations/0113_freshness_verified_empty_acts.sql'));
  await db.exec(sql('../release/mcp_feed_freshness_alignment_install_20261128.sql').split('$definition$')[1]);
  const schema = sql('fixtures/mcp_authorization_schema.sql');
  const original = schema.slice(schema.indexOf('CREATE OR REPLACE FUNCTION public._mcp_feed_step('));
  await db.exec(original.split('$function$\n;')[0] + '$function$;');
  const security = sql('../../drizzle/migrations/0076_mcp_protected_cursor_execution.sql');
  await db.exec('DO $steps$' + security.split('DO $steps$')[1].split('END $steps$;')[0] + 'END $steps$;');
  await db.exec(`
    REVOKE EXECUTE ON FUNCTION ${feed}, ${step} FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION ${feed} TO authenticated;
    GRANT EXECUTE ON FUNCTION ${step} TO mcp_feed_executor;
  `);
}

const properties = async () => (await db.query(`
  SELECT proname, pg_get_functiondef(oid) AS body, proowner, proacl::text, proconfig, prosecdef
  FROM pg_proc WHERE proname IN ('_mcp_feed_freshness','_mcp_feed_step','mcp_list_freshness_issues')
  ORDER BY proname`)).rows;
const context = snapshot => snapshot.map(({body, ...rest}) => rest);
const anchor = Date.now();
const minutesAgo = n => new Date(anchor - n * 60_000).toISOString();
const observed = minutesAgo(10);
const evidence = { source_complete: true, source_observed_at: observed, persistencia_completa: true,
  commit_uncertain: false, persistence_uncertain: false };
const pp = { ...evidence, pp_window: {daily_plan_complete: true} };

async function insert(provider, operation, metadata, status = 'empty', error = null, end = minutesAgo(1)) {
  await db.query(`
    INSERT INTO work_item_sync_timeline(work_item_id,provider,providers,operation,metadata,status,error_code,finished_at)
    VALUES ($1,$2,ARRAY[$2::text],$3,$4,$5,$6,$7)`, [visible, provider, operation, metadata, status, error, end]);
}

async function read(provider) {
  await db.exec('SET ROLE mcp_feed_executor');
  try {
    const result = (await db.query(`SELECT public._mcp_feed_freshness(NULL, ARRAY['${hidden}'::uuid]) AS f`)).rows[0].f;
    assert.deepEqual(result.items.map(i => i.work_item_id), [visible]);
    assert.equal(result.monitored_items, 1);
    assert(!result.by_provider.some(p => p.provider === 'hidden'));
    const select = rows => rows.find(x => x.provider === provider);
    return {
      check: select(result.items[0].sync_checks),
      issue: select(result.issues.items[0].sync_checks),
      stats: select(result.by_provider),
    };
  } finally {
    await db.exec('RESET ROLE');
  }
}

try {
  await setup();
  const baseline = await properties();
  await insert('cpnu', 'acts', evidence);
  const before = await read('cpnu');
  assert.equal(before.issue.successful_check, true);
  assert.equal(before.check.status, 'unverified');
  await db.exec(install);
  const patched = await properties();
  assert.deepEqual(context(patched), context(baseline));
  const stepText = patched.find(p => p.proname === '_mcp_feed_step').body;
  assert.match(stepText, /resultados vacíos certificados/);
  assert.doesNotMatch(stepText, /solo status=success/);
  assert.match(stepText, /CURSOR_SERVER_ONLY/);
  await db.exec(install);
  assert.deepEqual(await properties(), patched);

  const cases = [
    ['cpnu', 'acts', evidence, true],
    ['samai', 'acts', evidence, true],
    ['samai_estados', 'publicaciones', evidence, true],
    ['publicaciones', 'publicaciones', pp, true],
    ['cpnu | publicaciones', 'publicaciones', pp, false],
    ['publicaciones+samai_estados', 'publicaciones', pp, false],
    ['publicaciones', 'publicaciones', {...pp, pp_window:{daily_plan_complete:'true'}}, false],
    ['publicaciones', 'publicaciones', {...pp, pp_window:{daily_plan_complete:true,to:'2000-01-01'}}, false],
    ['samai_estados', 'publicaciones', {...evidence,source_observed_at:minutesAgo(1300)}, false],
    ['publicaciones', 'publicaciones', evidence, false],
    ['publicaciones', 'publicaciones', {...pp, pp_window:{daily_plan_complete:false}}, false],
    ['cpnu | publicaciones', 'publicaciones', evidence, false],
    ['unknown | publicaciones', 'publicaciones', pp, false],
    ['cpnu', 'acts', {...evidence,source_complete:undefined}, false],
    ['samai', 'acts', {...evidence,source_complete:false}, false],
    ['samai_estados', 'publicaciones', {...evidence,source_complete:'true'}, false],
    ['samai', 'acts', {...evidence,source_observed_at:undefined}, false],
    ['cpnu', 'acts', {...evidence,source_observed_at:'2026-02-31T00:00:00Z'}, false],
    ['cpnu', 'acts', {...evidence,source_observed_at:'2099-01-01T00:00:00Z'}, false],
    ['cpnu', 'acts', {...evidence,source_observed_at:'2025-12-31T24:00:00Z'}, false],
    ['cpnu', 'acts', {...evidence,source_observed_at:'2025-12-31T23:59:60Z'}, false],
    ['cpnu', 'acts', {...evidence,source_observed_at:'2025-12-31T23:59:59'}, false],
    ['cpnu', 'acts', {...evidence,source_observed_at:'2025-12-31T23:59:59+25:00'}, false],
    ['cpnu', 'acts', {...evidence,source_observed_at:minutesAgo(0)}, false],
    ['samai', 'acts', evidence, false, 'empty', null, null],
    ['samai', 'acts', evidence, false, 'empty', null, minutesAgo(11)],
    ['samai', 'acts', evidence, false, 'empty', null, '2099-01-01T00:00:00Z'],
    ['samai', 'acts', evidence, false, 'empty', 'TIMEOUT'],
    ['cpnu', 'acts', evidence, false, 'partial'],
    ['cpnu', 'acts', evidence, false, 'pending_upstream'],
    ['cpnu', 'acts', evidence, true, 'success'],
    ['cpnu', 'acts', {...evidence,source_only:'cpnu',aggregate_scope_complete:false}, true],
    ['samai_estados', 'publicaciones', {...evidence,source_only:'samai_estados',aggregate_scope_complete:false}, true],
    ['cpnu', 'acts', {...evidence,persistence_summary:{errored:0,unaccounted_count:0}}, true],
    ['unknown', 'acts', evidence, false],
    ['cpnu', 'publicaciones', evidence, false],
  ];
  for (const status of ['success', 'empty']) {
    for (const bad of [
      {persistencia_completa:false}, {persistencia_completa:null}, {persistencia_completa:undefined},
      {persistencia_completa:'true'}, {commit_uncertain:true}, {commit_uncertain:null}, {commit_uncertain:'false'},
      {persistence_uncertain:true}, {persistence_uncertain:undefined}, {persistence_unknown:['one']},
      {persistence_summary:{unaccounted:null}}, {persistence_summary:{rejected:1}}, {persistence_summary:{errored:'0'}},
      {persistence_summary:{error_count:1}}, {persistence_summary:{not_processed:1}}, {persistence_summary:[]},
      {persistence_summary:{conflicts:1}}, {source_only:'samai'}, {aggregate_scope_complete:false},
      {stored_result_read:{identity_match:false}}, {stored_result_read:{persistence_complete:false}},
      {pending_upstream:true}, {conflict:true}, {persistence_conflict:true}, {partial:true},
      {snapshot_stale:true}, {errors:['PROVIDER_NOT_FOUND']}, {source_observed_at:'not a date'},
    ]) cases.push(['cpnu', 'acts', {...evidence,...bad}, false, status]);
  }
  for (const [provider, op, metadata, ok, status = 'empty', error, end] of cases) {
    await db.exec("DELETE FROM work_item_sync_timeline WHERE provider NOT IN ('fixture','hidden')");
    await insert(provider, op, metadata, status, error, end);
    const {check, issue, stats} = await read(provider);
    assert.equal(check.successful_check, ok, JSON.stringify(check));
    assert.equal(check.status, ['empty','success'].includes(status) && !ok ? 'unverified' : status);
    assert.equal(stats.items_latest_success, Number(ok));
    assert.equal(stats.items_latest_not_success, Number(!ok));
    assert.equal(stats.newest_last_success_at, check.last_success_at);
    if (ok) {
      assert.equal(Date.parse(check.last_success_at), Date.parse(observed));
      assert.equal(check.successful_check, issue.successful_check);
      assert.equal(check.last_success_at, issue.last_success_at);
    } else assert.equal(check.last_success_at, null);
  }

  for (const fragment of ["providers=ARRAY['samai']", "providers=ARRAY['cpnu','samai']",
    "records_inserted=1", "records_skipped=1", "started_at=finished_at+interval '1 minute'",
    "created_at=now()+interval '1 minute'"]) {
    await db.exec("DELETE FROM work_item_sync_timeline WHERE provider = 'cpnu'");
    await insert('cpnu', 'acts', evidence);
    await db.exec(`UPDATE work_item_sync_timeline SET ${fragment} WHERE provider='cpnu'`);
    assert.equal((await read('cpnu')).check.status, 'unverified', fragment);
  }
  // A later incomplete union stays pending. A valid earlier source check only updates history.
  await db.exec("DELETE FROM work_item_sync_timeline WHERE provider = 'cpnu'");
  await insert('cpnu', 'acts', {...evidence, source_only:'cpnu', aggregate_scope_complete:false}, 'empty', null, minutesAgo(4));
  await insert('cpnu', 'acts', {...evidence,source_complete:false}, 'pending_upstream', 'TUTELA_UNION_PENDING');
  const latest = await read('cpnu');
  assert.equal(latest.check.status, 'pending_upstream');
  assert.equal(latest.stats.items_latest_success, 0);
  assert.equal(Date.parse(latest.check.last_success_at), Date.parse(observed));

  // The PP-only delta path used to omit source_only when recording one leg
  // of a tutela. Require the original day, outcome, operation and writer.
  const day = minutesAgo(1440).slice(0, 10);
  const legacy = {
    ...evidence, source_observed_at: day + 'T08:00:00Z', source_query_attempted:false,
    aggregate_scope_complete:false, pp_window:{outcome:'SUCCESS_EMPTY', daily_plan_complete:true, to:day},
  };
  const legacyChecks = [
    ['', true],
    ["function_name='another-writer'"], ["function_name=NULL"],
    ["provider='samai_estados',providers=ARRAY['samai_estados']"],
    ["providers=NULL"], ["providers=ARRAY['publicaciones','samai_estados']"],
    ["operation='acts'"], ["records_inserted=NULL"], ["records_skipped=NULL"],
    ["records_skipped=1"], ["records_inserted=1"], ["status='success'"],
    ["error_code='PENDING_UPSTREAM'"], ["started_at=NULL"], ["finished_at=NULL"],
    ["metadata=metadata || '{\"source_only\":null}'"],
    ["metadata=metadata || '{\"source_only\":\"samai_estados\"}'"],
    ["metadata=metadata || '{\"aggregate_scope_complete\":null}'"],
    ["metadata=metadata || '{\"aggregate_scope_complete\":\"false\"}'"],
    ["metadata=metadata || '{\"source_query_attempted\":true}'"],
    ["metadata=metadata || '{\"source_query_attempted\":\"false\"}'"],
    ["metadata=jsonb_set(metadata,'{pp_window,outcome}','\"SUCCESS_WITH_DATA\"')"],
    ["metadata=jsonb_set(metadata,'{pp_window,daily_plan_complete}','false')"],
    ["metadata=jsonb_set(metadata,'{pp_window,to}','\"2000-01-01\"')"],
    [`metadata=jsonb_set(metadata,'{source_observed_at}','"${day}T04:59:59Z"')`],
    ["metadata=metadata || '{\"commit_uncertain\":true}'"],
    ["metadata=metadata || '{\"persistencia_completa\":false}'"],
  ];
  for (const path of ['source_complete','persistencia_completa','persistence_uncertain','commit_uncertain',
    'source_observed_at','source_query_attempted','pp_window,outcome','pp_window,to','pp_window,daily_plan_complete']) {
    legacyChecks.push([`metadata=metadata #- '{${path}}'`], [`metadata=jsonb_set(metadata,'{${path}}','null')`]);
  }
  for (const [change, expected = false] of legacyChecks) {
    await db.exec("DELETE FROM work_item_sync_timeline WHERE provider NOT IN ('fixture','hidden')");
    await insert('publicaciones', 'publicaciones', legacy, 'empty', null, day + 'T12:00:00Z');
    await db.exec(`UPDATE work_item_sync_timeline SET function_name='sync-publicaciones-by-work-item',
      started_at=finished_at-interval '1 minute' WHERE provider='publicaciones'`);
    if (change) await db.exec(`UPDATE work_item_sync_timeline SET ${change} WHERE provider='publicaciones'`);
    const {check, stats} = await read(change.startsWith("provider=") ? 'samai_estados' : 'publicaciones');
    assert.equal(check.successful_check, expected, change);
    assert.equal(check.status, expected ? 'empty' : 'unverified', change);
    assert.equal(stats.items_latest_success, Number(expected), change);
    if (expected) assert.equal(Date.parse(check.last_success_at), Date.parse(legacy.source_observed_at));
    else assert.equal(check.last_success_at, null, change);
  }

  await db.exec(rollback);
  await db.exec(rollback);
  assert.deepEqual(await properties(), baseline);
  await db.exec(`CREATE OR REPLACE FUNCTION public._mcp_feed_step(p_client uuid, p_work_item_id uuid,
    p_mode text, p_ts timestamptz, p_kind text, p_id uuid, p_upper timestamptz,
    p_checkpoint timestamptz, p_limit integer) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$`);
  const drift = await properties();
  await assert.rejects(db.exec(install), /Unexpected feed definition/);
  await db.exec('ROLLBACK');
  assert.deepEqual(await properties(), drift);
  console.log(`PASS: baseline reproduced, ${cases.length} verdicts, ${legacyChecks.length} PP scope checks, RLS, history, provider totals, pending union, ACL, replay, rollback, atomic rejection of version drift`);
} finally {
  await db.close();
}

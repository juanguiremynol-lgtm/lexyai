/** Isolated integration: real handler preparation + real handoff SQL. No
 * provider, production database, Edge deployment or external network call.
 * PGLITE_MODULE may point to an installed @electric-sql/pglite module.
 * Run: node --experimental-vm-modules supabase/tests/samai_stored_continuation_test.mjs
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const base = process.env.SAMAI_BASE_TREE || root;
const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const pg = new PGlite();
const tests = [];
async function test(name, body) {
  await reset();
  await body();
  tests.push(name);
  process.stdout.write(`PASS ${name}\n`);
}
const wi = '11111111-1111-4111-8111-111111111111';
const org = '22222222-2222-4222-8222-222222222222';
const owner = '33333333-3333-4333-8333-333333333333';
const run = '44444444-4444-4444-8444-444444444444';
const lease = '55555555-5555-4555-8555-555555555555';
const radicado = '00000000000000000000001';
const snapshot = 'a'.repeat(64);
const day = (date) => new Date(new Date(date).getTime() - 5 * 3600_000).toISOString().slice(0, 10);
const authService = "SELECT set_config('request.jwt.claims','{\"role\":\"service_role\"}',false)";

await pg.exec(`
 CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
 CREATE SCHEMA auth;
 CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$
   SELECT current_setting('request.jwt.claims',true)::jsonb->>'role'
 $$;
 CREATE TABLE public.work_items(id uuid PRIMARY KEY, organization_id uuid, owner_id uuid,
   workflow_type text, radicado text, stage text, lifecycle_state text, monitoring_enabled boolean,
   scraping_enabled boolean, deleted_at timestamptz);
 CREATE TABLE public.work_item_provider_enrollment(work_item_id uuid,provider_key text,scope text,enabled boolean);
 CREATE TABLE public.cron_state(key text PRIMARY KEY,value jsonb NOT NULL,updated_at timestamptz DEFAULT now());
 CREATE TABLE public.daily_update_cycles(work_item_id uuid,organization_id uuid,owner_id uuid,run_date date,
   channels jsonb,PRIMARY KEY(work_item_id,run_date));
 CREATE TABLE public.sync_retry_queue(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),work_item_id uuid NOT NULL,
   organization_id uuid NOT NULL,radicado text,stage text,kind text,provider text,attempt integer NOT NULL DEFAULT 0,
   max_attempts integer NOT NULL DEFAULT 3,next_run_at timestamptz NOT NULL DEFAULT now(),
   claimed_at timestamptz,lease_token uuid,last_error_code text,last_error_message text,
   created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(work_item_id,kind));
 CREATE TABLE public.sync_retry_outcomes(task_id uuid PRIMARY KEY,work_item_id uuid,kind text,
   attempt integer,error_code text,outcome text,result jsonb DEFAULT '{}',created_at timestamptz DEFAULT now());
`);
const migration = await readFile(resolve(root, 'supabase/migrations/20261129180000_samai_stored_retry_handoff.sql'), 'utf8');
const rollback = await readFile(resolve(root, 'supabase/release/rollback_samai_stored_retry_handoff_20261129.sql'), 'utf8');
await pg.exec(migration);
// Exercise the actual current claim and the guarded deferral migration in
// this same database. The rollback embeds the exact live baseline, avoiding
// a second hand-maintained implementation in this fixture.
const deferralDir = process.env.SAMAI_DEFERRAL_DIR;
const deferralInstall = await readFile(deferralDir
  ? resolve(deferralDir, '20261129180100_samai_stored_retry_deferral.sql')
  : resolve(root, 'supabase/migrations/20261129180100_samai_stored_retry_deferral.sql'), 'utf8');
const deferralRollback = await readFile(deferralDir
  ? resolve(deferralDir, 'samai_stored_retry_deferral_rollback_20261129.sql')
  : resolve(root, 'supabase/release/samai_stored_retry_deferral_rollback_20261129.sql'), 'utf8');
const baselineFinish = deferralRollback.match(/EXECUTE \$definition\$([\s\S]*?)\$definition\$;/)?.[1];
assert.ok(baselineFinish, 'Rollback must contain the exact finish_sync_retry baseline');
await pg.exec(baselineFinish);
await pg.exec('REVOKE ALL ON FUNCTION public.finish_sync_retry(uuid,uuid,text,text,jsonb,integer) FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.finish_sync_retry(uuid,uuid,text,text,jsonb,integer) TO service_role');
const queueMigration = await readFile(resolve(base, 'drizzle/migrations/0087_retry_queue_fenced_outcomes.sql'), 'utf8');
const claimDefinition = queueMigration.match(/CREATE OR REPLACE FUNCTION public\.claim_sync_retry\([\s\S]*?END \$\$;/)?.[0];
assert.ok(claimDefinition); await pg.exec(claimDefinition);

let traces, sourceCalls, hooks, rpcCalls;
async function query(sql, params = []) { return (await pg.query(sql, params)).rows; }
async function reset() {
  await pg.exec('TRUNCATE work_items,work_item_provider_enrollment,cron_state,daily_update_cycles,sync_retry_queue,sync_retry_outcomes');
  await pg.exec(authService);
  await query('INSERT INTO work_items VALUES($1,$2,$3,\'CPACA\',$4,NULL,\'ACTIVE\',true,true,NULL)', [wi, org, owner, radicado]);
  await query("INSERT INTO work_item_provider_enrollment VALUES($1,'samai','ACTS',true)", [wi]);
  traces = []; sourceCalls = []; rpcCalls = []; hooks = {};
}
function inventory(count) {
  return Array.from({ length: count }, (_, i) => ({ source_act_id: `native-${i}`, row_version: '1' }));
}
function firstPage(count) {
  const observed = new Date(Date.now() - 30_000).toISOString();
  return {
    source_observed_at: observed, total_found: count, snapshot_id: snapshot, source_run_id: 'synthetic-source-run',
    source_complete: true, persistencia_completa: true, inventory: inventory(count),
    actuaciones: inventory(Math.min(count, 10)).map((r, i) => ({ ...r, source_row_version: r.row_version,
      fecha_actuacion: day(observed), actuacion: `Synthetic act ${i}`, anexos_count: 0,
      raw_inventory_ref: { source_act_id: r.source_act_id, row_version: r.row_version } })),
    next_cursor: count > 10 ? 'synthetic-page-1' : null, page_sha256: 'b'.repeat(64),
  };
}
async function cycle(observed, status = 'PARTIAL', token = run) {
  await query('INSERT INTO daily_update_cycles VALUES($1,$2,$3,$4,$5) ON CONFLICT(work_item_id,run_date) DO UPDATE SET channels=EXCLUDED.channels',
    [wi, org, owner, day(observed), JSON.stringify({ acts: { status, token } })]);
}
async function seed(count = 9, ageMs = 1_000, status = 'PARTIAL') {
  const prepared = new Date(Date.now() - ageMs).toISOString();
  const observed = new Date(new Date(prepared).getTime() - 30_000).toISOString();
  const value = { run, observed, prepared_at: prepared, expected: count, pages: Math.ceil(count / 10),
    radicado, organization: org, snapshot_id: snapshot, source_run_id: 'synthetic-source-run',
    source_complete: true, cycle_token: run, inventory: inventory(count) };
  const key = `samai_replay_active:${wi}:${day(observed)}`;
  await query('INSERT INTO cron_state(key,value) VALUES($1,$2)', [key, JSON.stringify(value)]);
  for (let page = 0; page < value.pages; page++) {
    await query('INSERT INTO cron_state(key,value) VALUES($1,$2)', [`samai_replay:${wi}:${run}:${page}`,
      JSON.stringify({ ...value, page, state: 'ready', rows: page === 0 ? firstPage(count).actuaciones : undefined })]);
  }
  await cycle(observed, status);
  return { key, value };
}
async function handoff() {
  return (await query('SELECT public.ensure_samai_stored_continuation($1,$2) AS result', [wi, run]))[0].result;
}

// Minimal PostgREST adapter: all business state/RPCs go to isolated PostgreSQL.
// Only telemetry is captured in memory; unexpected tables fail the test.
function from(table) {
  const state = { filters: [], op: 'select', values: null, projection: '', single: false };
  const builder = {
    select(projection) { state.projection = projection; return builder; },
    eq(column, value) { state.filters.push([column, '=', value]); return builder; },
    like(column, value) { state.filters.push([column, 'LIKE', value]); return builder; },
    insert(values) { state.op = 'insert'; state.values = values; return builder; },
    update(values) { state.op = 'update'; state.values = values; return builder; },
    maybeSingle() { state.single = true; return builder; },
    then(yes, no) { return execute().then(yes, no); },
  };
  async function execute() {
    try {
      if (table === 'sync_traces' && state.op === 'insert') { traces.push(state.values); return { data: null, error: null }; }
      if (!['work_items', 'cron_state', 'daily_update_cycles', 'work_item_provider_enrollment'].includes(table))
        throw new Error(`Unexpected table ${table}`);
      if (state.op === 'insert') {
        assert.equal(table, 'cron_state');
        const items = Array.isArray(state.values) ? state.values : [state.values];
        const params = items.flatMap(item => [item.key, JSON.stringify(item.value)]);
        const values = items.map((_, i) => `($${i * 2 + 1},$${i * 2 + 2}::jsonb)`).join(',');
        const data = await query(`INSERT INTO cron_state(key,value) VALUES ${values} RETURNING *`, params);
        return { data, error: null };
      }
      if (table === 'cron_state' && hooks.hideFirstActiveRead && state.filters.some(([column, , value]) => column === 'key' && String(value).startsWith('samai_replay_active:'))) {
        hooks.hideFirstActiveRead = false;
        return { data: null, error: null };
      }
      const params = [];
      let prefix = 'SELECT * FROM';
      if (state.op === 'update') {
        if (hooks.blockPageClaim && table === 'cron_state') return { data: null, error: { code: 'TEST', message: 'Synthetic stop after handoff' } };
        assert.fail('Unexpected update; expired or prepared handler must not ingest');
      }
      const where = state.filters.map(([column, op, value]) => {
        assert.match(column, /^(id|work_item_id|run_date|key|provider_key|scope|value->>state|updated_at)$/);
        params.push(value);
        return `${column === 'value->>state' ? "value->>'state'" : column} ${op} $${params.length}`;
      });
      const rows = await query(`${prefix} ${table} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, params);
      const data = state.projection.includes('state:value->>state')
        ? rows.map(r => ({ key: r.key, state: hooks.stalePageList ? 'ready' : r.value.state })) : rows;
      return { data: state.single ? data[0] || null : data, error: null };
    } catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
  }
  return builder;
}
const db = {
  from,
  async rpc(name, args) {
    rpcCalls.push({ name, args });
    if (name === 'ensure_samai_stored_continuation') {
      if (hooks.handoffFailure) return { data: null, error: { code: '40001', message: 'Synthetic transaction failure' } };
      try { return { data: await handoff(), error: null }; }
      catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
    }
    if (name === 'finalize_samai_stored_recovery' && hooks.explicitFinalizer) return { data: hooks.explicitFinalizer, error: null };
    throw new Error(`Unexpected RPC ${name}`);
  },
};

let capturedHandler;
const context = vm.createContext({ Request, Response, Headers, URL, AbortSignal, TextEncoder, TextDecoder,
  crypto: webcrypto, Date, setTimeout, clearTimeout,
  console: { log() {}, info() {}, warn() {}, error() {} },
  fetch() { throw new Error('Network forbidden in synthetic integration'); },
  Deno: { env: { get(name) { return name === 'SUPABASE_URL' ? 'https://synthetic.invalid' : name === 'SUPABASE_SERVICE_ROLE_KEY' ? 'synthetic-key' : ''; } },
    serve(handler) { capturedHandler = handler; } },
});
const actualModules = new Set(['samaiStoredContinuation.ts', 'samaiStoredBatches.ts', 'retryOutcome.ts', 'claimSlot.ts', 'slots.ts']);
const modules = new Map();
class StubActLoadError extends Error {}
const stubs = {
  createClient: () => db,
  withSyncTimeline: handler => handler,
  isCronCaller: () => true,
  redundantSuccessTrace: () => false,
  normalizeTraceError: code => code,
  ActLoadError: StubActLoadError,
  admitDailyUpdate: async () => ({ admitted: true, token: run }),
  rememberAdmission: () => {},
  normalizeSamaiActuaciones: acts => acts,
  fetchStoredSamaiPage: async expected => { sourceCalls.push(expected); return hooks.page; },
};
async function loadModule(filename) {
  if (modules.has(filename)) return modules.get(filename);
  let source;
  try { source = await readFile(filename, 'utf8'); }
  catch { source = await readFile(resolve(base, filename.slice(root.length + 1)), 'utf8'); }
  const js = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: filename });
  const module = new vm.SourceTextModule(js, { context, identifier: filename });
  modules.set(filename, module);
  await module.link(async (specifier, referencing) => {
    const target = resolve(dirname(referencing.identifier), specifier);
    if (actualModules.has(target.split('/').at(-1))) return loadModule(target);
    const re = /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g;
    let names = [];
    for (const match of js.matchAll(re)) if (match[2] === specifier)
      names = match[1].split(',').map(s => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    assert.ok(names.length, `Could not inspect import ${specifier}`);
    return new vm.SyntheticModule(names, function () {
      for (const name of names) this.setExport(name, Object.hasOwn(stubs, name) ? stubs[name] : () => { throw new Error(`Unexpected dependency ${name}`); });
    }, { context });
  });
  return module;
}
async function ns(relative) { const m = await loadModule(resolve(root, relative)); if (m.status !== 'evaluated') await m.evaluate(); return m.namespace; }
await ns('supabase/functions/sync-by-work-item/index.ts');
const handler = capturedHandler;
const continuation = await ns('supabase/functions/_shared/samaiStoredContinuation.ts');
const outcomes = await ns('supabase/functions/_shared/retryOutcome.ts');
const claims = await ns('supabase/functions/process-retry-queue/claimSlot.ts');
const slotHelpers = await ns('supabase/functions/process-retry-queue/slots.ts');
async function request(extra = {}) {
  const response = await handler(new Request('https://synthetic.invalid/sync-by-work-item', {
    method: 'POST', headers: { Authorization: 'Bearer synthetic-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ work_item_id: wi, _scheduled: true, force_refresh: true, ...extra }),
  }));
  return { status: response.status, payload: await response.json() };
}

for (const count of [0, 9, 64]) await test(`real handler prepare ${count} acts durably hands off before PENDING`, async () => {
  hooks.page = firstPage(count); await cycle(hooks.page.source_observed_at, 'STARTED');
  const result = await request();
  assert.equal(result.status, 200); assert.equal(result.payload.code, 'SAMAI_STORED_BATCH_PENDING');
  assert.equal(result.payload.ok, false); assert.equal(sourceCalls.length, 1);
  assert.equal(sourceCalls[0].radicado, radicado); assert.equal(sourceCalls[0].page, 0); assert.equal(sourceCalls[0].count, undefined);
  const rows = await query('SELECT * FROM sync_retry_queue'); assert.equal(rows.length, 1);
  assert.equal(rows[0].attempt, 0); assert.equal(rows[0].max_attempts, 3);
  assert.equal(rows[0].kind, 'ACT_SCRAPE_RETRY'); assert.equal(rows[0].provider, 'samai');
  const manifest = (await query("SELECT value FROM cron_state WHERE key LIKE 'samai_replay_active:%'"))[0].value;
  assert.equal(manifest.continuation_task_id, rows[0].id);
  assert.equal(manifest.prepared_at, result.payload.samai_batch_recovery.prepared_at);
  assert.equal(manifest.pages, Math.ceil(count / 10)); assert.equal(manifest.cycle_token, run);
});

for (const count of [0, 9, 64]) await test(`combined prepare ${count} -> real claim -> real finish defers the same task without spending an attempt`, async () => {
  hooks.page = firstPage(count); await cycle(hooks.page.source_observed_at, 'STARTED');
  const response = await request(); assert.equal(response.payload.code, 'SAMAI_STORED_BATCH_PENDING');
  const preparedManifest = (await query("SELECT value FROM cron_state WHERE key LIKE 'samai_replay_active:%'"))[0].value;
  // Make the fixture due, standing in for the scheduler's passage of time.
  // The production claim itself is unmodified SQL from its real migration.
  await pg.exec('UPDATE sync_retry_queue SET next_run_at=now()');
  const task = (await query("SELECT * FROM public.claim_sync_retry('ACT_SCRAPE_RETRY',true)"))[0];
  assert.ok(task.lease_token); assert.equal(task.id, preparedManifest.continuation_task_id);
  const decision = outcomes.samaiStoredBatchDeferral(response.payload);
  assert.equal(decision.code, 'SAMAI_STORED_BATCH_PENDING');
  const result = { trace_id: lease, http_status: response.status, response: response.payload };
  const finish = async () => (await query('SELECT public.finish_sync_retry($1,$2,$3,$4,$5::jsonb,$6) AS committed',
    [task.id, task.lease_token, 'DEFERRED', decision.code, JSON.stringify(result), decision.delaySeconds]))[0].committed;
  if (count === 0) {
    await assert.rejects(finish, /invalid deferral/);
    assert.equal((await query('SELECT lease_token FROM sync_retry_queue'))[0].lease_token, task.lease_token);
    await pg.exec(deferralInstall);
  }
  assert.equal(await finish(), true);
  const after = (await query('SELECT * FROM sync_retry_queue'))[0];
  assert.equal(after.id, task.id); assert.equal(after.attempt, task.attempt); assert.equal(after.max_attempts, task.max_attempts);
  assert.equal(after.lease_token, null); assert.equal(after.claimed_at, null);
  assert.ok(new Date(after.next_run_at).getTime() <= Date.parse(preparedManifest.prepared_at) + 6 * 3600_000);
  assert.equal(after.last_error_code, 'SAMAI_STORED_BATCH_PENDING');
  assert.deepEqual((await query("SELECT value FROM cron_state WHERE key LIKE 'samai_replay_active:%'"))[0].value, preparedManifest);
  assert.equal((await query('SELECT * FROM sync_retry_outcomes')).length, 0);
  assert.equal(sourceCalls.length, 1);
});

await test('combined real cached apply response after concurrent page progress passes the durable deferral contract', async () => {
  const seeded = await seed(11); await handoff();
  const receipt = { ok: true, verified: true, errors: [], observed: seeded.value.observed, batch_count: 10,
    inserted: 0, skipped: 10,
    refs: inventory(10).map((_, i) => ({ id: `00000000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`, fingerprint: `synthetic-${i}` })),
    native_refs: inventory(10).map(r => r.source_act_id) };
  await query("UPDATE cron_state SET value=(value-'rows') || jsonb_build_object('state','done','receipt',$2::jsonb) WHERE key=$1",
    [`samai_replay:${wi}:${run}:0`, JSON.stringify(receipt)]);
  // Model a legitimate race: enumeration was read before the page receipt
  // committed; the subsequent page read sees the actual PostgreSQL receipt.
  hooks.stalePageList = true;
  const response = await request();
  assert.equal(response.payload.code, 'SAMAI_STORED_BATCH_PENDING');
  assert.equal(response.payload.samai_batch_recovery.verified_pages, 1);
  assert.equal(sourceCalls.length, 0);
  await pg.exec('UPDATE sync_retry_queue SET next_run_at=now()');
  const task = (await query("SELECT * FROM public.claim_sync_retry('ACT_SCRAPE_RETRY',true)"))[0];
  const decision = outcomes.samaiStoredBatchDeferral(response.payload);
  const committed = (await query('SELECT public.finish_sync_retry($1,$2,$3,$4,$5::jsonb,$6) AS committed',
    [task.id, task.lease_token, 'DEFERRED', decision.code,
      JSON.stringify({ http_status: response.status, response: response.payload }), decision.delaySeconds]))[0].committed;
  assert.equal(committed, true);
  const q = (await query('SELECT * FROM sync_retry_queue'))[0];
  assert.equal(q.id, task.id); assert.equal(q.attempt, 0); assert.equal(q.lease_token, null);
  assert.equal((await query('SELECT value FROM cron_state WHERE key=$1', [seeded.key]))[0].value.prepared_at, seeded.value.prepared_at);
});

await test('handoff failure cannot claim PENDING; SQLSTATE remains in trace', async () => {
  hooks.page = firstPage(9); hooks.handoffFailure = true; await cycle(hooks.page.source_observed_at, 'STARTED');
  const result = await request();
  assert.equal(result.status, 500); assert.equal(result.payload.code, 'SAMAI_CONTINUATION_HANDOFF_FAILED');
  assert.notEqual(result.payload.pending_upstream, true);
  assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 0);
  assert.equal(traces.find(t => t.step === 'SYNC_FAILED').meta.sql_state, '40001');
});

await test('real implicit existing-manifest path repairs missing executor before page claim', async () => {
  const seeded = await seed(9); hooks.blockPageClaim = true;
  const result = await request();
  assert.equal(result.status, 409); assert.equal(result.payload.code, 'DAILY_ADMISSION_UNAVAILABLE');
  assert.equal(sourceCalls.length, 0);
  const q = (await query('SELECT * FROM sync_retry_queue'))[0]; assert.ok(q);
  const m = (await query('SELECT value FROM cron_state WHERE key=$1', [seeded.key]))[0].value;
  assert.equal(m.continuation_task_id, q.id); assert.equal(m.prepared_at, seeded.value.prepared_at); assert.equal(m.run, run);
});

await test('prepare race finds the same manifest and still requires handoff before returning pending', async () => {
  const seeded = await seed(9, 1_000, 'STARTED'); hooks.hideFirstActiveRead = true;
  const response = await request();
  assert.equal(response.status, 200); assert.equal(response.payload.code, 'SAMAI_STORED_BATCH_PENDING');
  assert.equal(response.payload.ok, false); assert.equal(response.payload.cached, true);
  assert.equal(response.payload.samai_batch_recovery.prepared_at, seeded.value.prepared_at);
  assert.equal(sourceCalls.length, 0); assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 1);
});

await test('replay retains claimed lease, original prepared_at, attempts and future backoff', async () => {
  const seeded = await seed(); const first = await handoff();
  await query("UPDATE sync_retry_queue SET attempt=1,claimed_at=now(),lease_token=$1,next_run_at=now()+interval '10 minutes'", [lease]);
  const before = (await query('SELECT * FROM sync_retry_queue'))[0];
  const replay = await handoff(); const after = (await query('SELECT * FROM sync_retry_queue'))[0];
  assert.equal(replay.task_id, first.task_id); assert.equal(replay.created, false); assert.deepEqual(after, before);
  assert.equal(replay.prepared_at, seeded.value.prepared_at);
});

await test('queue insert and pointer rollback atomically on database failure', async () => {
  const seeded = await seed();
  await pg.exec("CREATE FUNCTION reject_queue_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic insert failure'; END $$; CREATE TRIGGER reject_queue_test BEFORE INSERT ON sync_retry_queue FOR EACH ROW EXECUTE FUNCTION reject_queue_test();");
  try { await assert.rejects(handoff, /synthetic insert failure/); }
  finally { await pg.exec('DROP TRIGGER reject_queue_test ON sync_retry_queue; DROP FUNCTION reject_queue_test()'); }
  assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 0);
  assert.deepEqual((await query('SELECT value FROM cron_state WHERE key=$1', [seeded.key]))[0].value, seeded.value);
});

await test('archived exact continuation and legacy terminal result cannot be recreated', async () => {
  const seeded = await seed(); const first = await handoff();
  await query("INSERT INTO sync_retry_outcomes(task_id,work_item_id,kind,outcome) VALUES($1,$2,'ACT_SCRAPE_RETRY','EXHAUSTED')", [first.task_id, wi]);
  await pg.exec('DELETE FROM sync_retry_queue');
  await assert.rejects(handoff, /SAMAI_CONTINUATION_ALREADY_TERMINAL/);
  await query("UPDATE cron_state SET value=value-'continuation_task_id' WHERE key=$1", [seeded.key]);
  await assert.rejects(handoff, /SAMAI_CONTINUATION_ALREADY_TERMINAL/);
  assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 0);
  await query("INSERT INTO sync_retry_queue(work_item_id,organization_id,radicado,kind,provider) VALUES($1,$2,$3,'ACT_SCRAPE_RETRY','samai')", [wi, org, radicado]);
  await assert.rejects(handoff, /SAMAI_CONTINUATION_ALREADY_TERMINAL/);
});

await test('expiry never resets budget, creates a task or performs another stored read', async () => {
  const seeded = await seed(9, 6 * 3600_000 + 1_000);
  const result = await handoff(); assert.equal(result.expired, true); assert.equal(result.queued, false);
  const stopped = continuation.samaiContinuationStop(result);
  assert.equal(stopped.code, 'SAMAI_STORED_RECOVERY_STALLED');
  assert.equal(outcomes.samaiStoredBatchDeferral(stopped).terminal, true);
  assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 0);
  if (day(seeded.value.observed) === day(new Date())) {
    const response = await request(); assert.equal(response.payload.code, 'SAMAI_STORED_RECOVERY_STALLED');
    assert.equal(sourceCalls.length, 0); assert.equal(response.status, 200);
  }
  assert.deepEqual((await query('SELECT value FROM cron_state WHERE key=$1', [seeded.key]))[0].value, seeded.value);
  const young = { ...stopped, samai_batch_recovery: { ...stopped.samai_batch_recovery, prepared_at: new Date().toISOString() } };
  assert.equal(outcomes.samaiStoredBatchDeferral(young), null);
});

await test('finalized replay and explicit historical finalization preserve their contract', async () => {
  const seeded = await seed(9, 25 * 3600_000);
  const finalized = { ok: true, stored_recovery_finalized: true, expected_count: 9 };
  await query("UPDATE cron_state SET value=value || jsonb_build_object('finalization',jsonb_build_object('result',$2::jsonb)) WHERE key=$1", [seeded.key, JSON.stringify(finalized)]);
  assert.deepEqual((await handoff()).result, finalized);
  hooks.explicitFinalizer = finalized;
  const response = await request({ force_refresh: false, allow_buscar: false, _stored_acts_only: true,
    _samai_stored_batch: { run, mode: 'finalize', observed_day: day(seeded.value.observed) } });
  assert.equal(response.status, 200); assert.deepEqual(response.payload, finalized);
  assert.equal(sourceCalls.length, 0); assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 0);
});

await test('service authority, cycle fencing, identity and complete page set are required', async () => {
  const seeded = await seed(64);
  await pg.exec("SELECT set_config('request.jwt.claims','{\"role\":\"authenticated\"}',false)");
  await assert.rejects(handoff, /SERVICE_ROLE_REQUIRED/); await pg.exec(authService);
  await cycle(seeded.value.observed, 'PARTIAL', lease); await assert.rejects(handoff, /SAMAI_RECOVERY_FENCED/);
  await cycle(seeded.value.observed); await query("UPDATE work_items SET organization_id=$1 WHERE id=$2", [owner, wi]);
  await assert.rejects(handoff, /SAMAI_RECOVERY_IDENTITY_MISMATCH/);
  await query('UPDATE work_items SET organization_id=$1 WHERE id=$2', [org, wi]);
  await query('DELETE FROM cron_state WHERE key=$1', [`samai_replay:${wi}:${run}:6`]);
  await assert.rejects(handoff, /SAMAI_RECOVERY_PAGE_SET_MISMATCH/);
  assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 0);
});

await test('noncontiguous completed pages cannot advertise progress', async () => {
  const seeded = await seed(11);
  const receipt = { ok: true, verified: true, errors: [], observed: seeded.value.observed, batch_count: 1,
    refs: [{ id: owner, fingerprint: 'synthetic' }], inserted: 0, skipped: 1 };
  await query("UPDATE cron_state SET value=value || jsonb_build_object('state','done','receipt',$2::jsonb) WHERE key=$1",
    [`samai_replay:${wi}:${run}:1`, JSON.stringify(receipt)]);
  await assert.rejects(handoff, /SAMAI_RECOVERY_PAGE_INCOMPLETE/);
  assert.equal((await query('SELECT * FROM sync_retry_queue')).length, 0);
});

await test('migration replay is exact, service ACL is restricted, rollback refuses drift and preserves tasks', async () => {
  const seeded = await seed(); const original = await handoff();
  await pg.exec(migration);
  const acl = await query("SELECT has_function_privilege('service_role','public.ensure_samai_stored_continuation(uuid,uuid)','EXECUTE') AS service, has_function_privilege('anon','public.ensure_samai_stored_continuation(uuid,uuid)','EXECUTE') AS anon, has_function_privilege('authenticated','public.ensure_samai_stored_continuation(uuid,uuid)','EXECUTE') AS authenticated");
  assert.deepEqual(acl[0], { service: true, anon: false, authenticated: false });
  const definition = (await query("SELECT pg_get_functiondef('public.ensure_samai_stored_continuation(uuid,uuid)'::regprocedure) AS definition"))[0].definition;
  await pg.exec(definition.replace("'SAMAI_RECOVERY_INELIGIBLE'", "'UNREVIEWED_IMPLEMENTATION'"));
  await assert.rejects(() => pg.exec(migration), /SAMAI_HANDOFF_DEFINITION_DRIFT/);
  await pg.exec('ROLLBACK');
  await assert.rejects(() => pg.exec(rollback), /SAMAI_HANDOFF_ROLLBACK_DEFINITION_DRIFT/);
  await pg.exec(definition);
  await pg.exec(rollback); await pg.exec(rollback);
  assert.equal((await query('SELECT * FROM sync_retry_queue'))[0].id, original.task_id);
  assert.equal((await query('SELECT value FROM cron_state WHERE key=$1', [seeded.key]))[0].value.continuation_task_id, original.task_id);
  await pg.exec(migration);
  assert.equal((await handoff()).task_id, original.task_id);
});

await test('ACT slot preserves recovery priority; only a successful empty pool falls back', async () => {
  const none = { ppTaskId: null, actTaskId: null };
  async function scenario(slot, targets, answers, expected) {
    const calls = [];
    const client = { rpc: async (name, args) => { calls.push([name, args]); return answers.shift(); } };
    await claims.claimRetrySlot(client, slot, targets); assert.deepEqual(JSON.parse(JSON.stringify(calls)), expected);
  }
  const recovery = ['claim_sync_retry', { p_kind: 'ACT_SCRAPE_RETRY', p_initial: false }];
  const initial = ['claim_sync_retry', { p_kind: 'ACT_SCRAPE_RETRY', p_initial: true }];
  await scenario(['ACT_SCRAPE_RETRY', false], none, [{ data: [{ id: run }], error: null }], [recovery]);
  await scenario(['ACT_SCRAPE_RETRY', false], none, [{ data: [], error: null }, { data: [], error: null }], [recovery, initial]);
  await scenario(['ACT_SCRAPE_RETRY', false], none, [{ data: [], error: { message: 'claim failed' } }], [recovery]);
  await scenario(['ACT_SCRAPE_RETRY', false], none, [{ data: null, error: null }], [recovery]);
  await scenario(['ACT_SCRAPE_RETRY', false], { ...none, actTaskId: run }, [{ data: [], error: null }], [['claim_sync_retry_act_task', { p_task_id: run }]]);
  await scenario(['PUB_RETRY', false], none, [{ data: [], error: null }], [['claim_sync_retry', { p_kind: 'PUB_RETRY', p_initial: false }]]);
});

for (const [units, idealDrains] of [[53, 27], [67, 34]]) await test(`${units} stored units use ${idealDrains} ideal drains without more slots or attempt inflation`, async () => {
  let remaining = units, drains = 0;
  const targets = { ppTaskId: null, actTaskId: null };
  const client = { rpc: async (name, args) => ({ error: null,
    data: name === 'claim_sync_retry' && args.p_kind === 'ACT_SCRAPE_RETRY' && args.p_initial && remaining > 0
      ? [{ id: `page-${--remaining}`, attempt: 0 }] : [] }) };
  while (remaining) {
    let actCalls = 0;
    for (const slot of slotHelpers.retrySlots(targets, false)) {
      const response = await claims.claimRetrySlot(client, slot, targets);
      if (response.data.length) { actCalls++; assert.equal(response.data[0].attempt, 0); }
    }
    assert.ok(actCalls <= 2); drains++; assert.ok(drains < 49);
  }
  assert.equal(drains, idealDrains);
});

process.stdout.write(`\n${tests.length} integration/regression checks passed; synthetic data only.\n`);
await pg.close();

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { buildDailySourceManifest, bindDailySourceManifestIdentity, ensureDailySourceManifest } from '../functions/_shared/dailySourceManifest.ts';
import { dailyCompletion } from '../functions/_shared/dailyCompletion.ts';

// Node 24+, @electric-sql/pglite 0.5.14. Install in an isolated npm prefix,
// then set MANIFEST_PGLITE_MODULE to its dist/index.js; an installed package
// named @electric-sql/pglite is also supported. This uses an in-memory database.
// Run from a git checkout containing baseline 854988e4479264bc0153135300d2c54947c52e20.
// A minimal checkout may instead set MANIFEST_BASELINE_SCHEDULER to the original
// scheduler file; its Git blob hash is checked before any baseline execution.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const { PGlite } = await import(process.env.MANIFEST_PGLITE_MODULE
  ? pathToFileURL(resolve(process.env.MANIFEST_PGLITE_MODULE)).href : '@electric-sql/pglite');
const baselinePath = 'supabase/functions/scheduled-daily-sync/index.ts';
const baselineSource = process.env.MANIFEST_BASELINE_SCHEDULER
  ? await readFile(resolve(process.env.MANIFEST_BASELINE_SCHEDULER), 'utf8')
  : execFileSync('git', ['show', `854988e4479264bc0153135300d2c54947c52e20:${baselinePath}`], { cwd: repoRoot, encoding: 'utf8' });
assert.equal(createHash('sha1').update(`blob ${Buffer.byteLength(baselineSource)}\0`).update(baselineSource).digest('hex'),
  'efa89ffcc14a8eacf4e3ec44a2e25271a5d422c4', 'Baseline scheduler must match the reviewed source');
const sql = new PGlite();
await sql.waitReady;
try {
  await sql.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE public.auto_sync_daily_ledger (
      id uuid PRIMARY KEY, organization_id uuid, run_date date, run_id text, chain_id text,
      run_cutoff_time timestamptz, is_continuation boolean DEFAULT false,
      trigger_source text, manual_initiator_user_id text, metadata jsonb DEFAULT '{}');`);
  const migration = await readFile(new URL('../migrations/20261128190000_vigilance_source_manifest.sql', import.meta.url), 'utf8');
  await sql.exec(migration.split('-- One read-only MVCC snapshot')[0]);
  const org = '00000000-0000-4000-8000-000000000001';
  const ledgerId = '00000000-0000-4000-8000-000000000002';
  const original = { organization_id: org, run_date: '2026-01-07', chain_id: 'original-chain',
    run_cutoff_time: '2026-01-07T12:00:12.476Z' };
  const items = [{ id: '00000000-0000-4000-8000-000000000011', radicado: '0'.repeat(23), workflow_type: 'CGP' }];
  const manifest = await buildDailySourceManifest(original, items, []);
  await sql.query(`INSERT INTO auto_sync_daily_ledger(id,organization_id,run_date,run_id,chain_id,run_cutoff_time,metadata)
    VALUES($1,$2,$3,'original-run',$4,$5,$6::jsonb)`,
    [ledgerId, org, original.run_date, original.chain_id, original.run_cutoff_time, JSON.stringify({ source_manifest: manifest, original_progress: true })]);
  const before = (await sql.query('SELECT metadata::text AS metadata FROM auto_sync_daily_ledger WHERE id=$1', [ledgerId])).rows[0].metadata;
  const request = { ...original, ledger_id: ledgerId, run_id: 'new-run', chain_id: 'new-request-chain', run_cutoff_time: '2026-01-07T15:20:00Z' };
  await sql.query('UPDATE auto_sync_daily_ledger SET run_id=$1 WHERE id=$2', [request.run_id, ledgerId]);

  // This statement is the old scheduler path, including the real guard.
  await assert.rejects(() => sql.query('UPDATE auto_sync_daily_ledger SET chain_id=$1,run_cutoff_time=$2 WHERE id=$3',
    [request.chain_id, request.run_cutoff_time, ledgerId]), (error) => error.code === 'P0001' && error.message === 'DAILY_SOURCE_MANIFEST_INVALID');

  const stats = { writes: 0, enrollmentReads: 0 };
  const columns = new Set(['id','organization_id','run_date','run_id','chain_id','run_cutoff_time','is_continuation','metadata','trigger_source','manual_initiator_user_id']);
  function identifier(value) { assert.ok(columns.has(value)); return `"${value}"`; }
  const db = { from(table) {
    if (table === 'work_item_provider_enrollment') { stats.enrollmentReads++; throw new Error('No enrollment reads allowed during frozen recovery'); }
    assert.equal(table, 'auto_sync_daily_ledger');
    let selected = 'metadata'; let update; const filters = []; let manifestNull = false;
    const execute = async (single) => {
      const values = [];
      const value = (item) => { values.push(item); return '$' + values.length; };
      const projection = selected.split(',').map(name => {
        const key = identifier(name);
        return ['run_date','run_cutoff_time'].includes(name) ? `${key}::text AS ${key}` : key;
      }).join(',');
      let set;
      if (update) set = Object.entries(update).map(([key,item]) => `${identifier(key)}=${value(key === 'metadata' ? JSON.stringify(item) : item)}${key === 'metadata' ? '::jsonb' : ''}`).join(',');
      const where = filters.map(([key,item]) => `${identifier(key)}=${value(item)}`);
      if (manifestNull) where.push("metadata->'source_manifest' IS NULL");
      const statement = update ? `UPDATE auto_sync_daily_ledger SET ${set} WHERE ${where.join(' AND ')} RETURNING ${projection}`
        : `SELECT ${projection} FROM auto_sync_daily_ledger WHERE ${where.join(' AND ')}`;
      try {
        const result = await sql.query(statement, values);
        if (update) stats.writes += result.rows.length;
        return { data: single ? result.rows[0] ?? null : result.rows, error: null };
      } catch (error) { return { data: null, error }; }
    };
    const query = { select(value) { selected = value; return query; },
      eq(key,value) { filters.push([key,value]); return query; },
      is(key,value) { assert.deepEqual([key,value], ['metadata->source_manifest',null]); manifestNull = true; return query; },
      update(value) { update = value; return query; },
      single() { return execute(true); }, then(resolve,reject) { return execute(false).then(resolve,reject); } };
    return query;
  } };
  await assert.rejects(() => ensureDailySourceManifest(db, { ...request, is_continuation: false }, items), /DAILY_SOURCE_MANIFEST_INVALID/);
  const bound = await bindDailySourceManifestIdentity(db, request, { trigger_source: 'CRON', manual_initiator_user_id: null });
  assert.equal(bound.chain_id, original.chain_id);
  assert.equal(bound.run_cutoff_time, original.run_cutoff_time);
  assert.deepEqual(await ensureDailySourceManifest(db, { ...bound, is_continuation: false }, []), manifest);
  const after = (await sql.query('SELECT chain_id,run_id,metadata::text AS metadata FROM auto_sync_daily_ledger WHERE id=$1', [ledgerId])).rows[0];
  assert.equal(after.metadata, before);
  assert.equal(after.chain_id, original.chain_id);
  assert.equal(after.run_id, request.run_id);
  assert.deepEqual(stats, { writes: 0, enrollmentReads: 0 });

  // Execute the actual scheduler function bodies, with all source dispatches
  // stubbed out, to check the binding and the continuation consumer as well.
  const baseline = stripTypeScriptTypes(baselineSource);
  const candidate = stripTypeScriptTypes(await readFile(new URL('../functions/scheduled-daily-sync/index.ts', import.meta.url), 'utf8'));
  async function runOrganization(source) {
    const selections = []; const projections = [];
    const body = source.slice(source.indexOf('async function syncOrganization('), source.indexOf('// ─── Item 5:'));
    const fn = vm.runInNewContext(body + '\nsyncOrganization;', {
      console: { log() {}, warn() {} }, bogotaDay: () => original.run_date,
      bindDailySourceManifestIdentity, ensureDailySourceManifest, dailyCompletion,
      selectEligibleWorkItems: async (_db,_org,options) => { selections.push(options); return []; },
      updateLedger: async (_db,_id,projection) => { projections.push(projection); },
      runAutoDemonitor: async () => {}, MAX_BUSCAR_PER_CRON_CYCLE: 4,
      HARD_BUDGET_MS: 110000, PAGE_SIZE: 8, ITEM_TIMEOUT_MS: 1000, ACK_WINDOW_MS: 100,
    });
    const client = { ...db, rpc: async (name) => {
      assert.equal(name, 'acquire_daily_sync_lock_for_origin');
      return { data: { acquired: true, ledger_id: ledgerId, status: 'RUNNING' }, error: null };
    } };
    const result = await fn(client, 'https://example.invalid', 'synthetic-unused-key', org, request.run_id,
      Date.now(), undefined, false, undefined, request.run_cutoff_time, request.chain_id);
    return { result, selections, projections };
  }
  await assert.rejects(() => runOrganization(baseline), /DAILY_SOURCE_MANIFEST_INVALID/);
  const actual = await runOrganization(candidate);
  assert.ok(actual.selections.length >= 1);
  assert.ok(actual.selections.every(value => value.cutoffTime === original.run_cutoff_time));
  assert.equal(actual.result.chain_id, original.chain_id);
  assert.equal(actual.projections.at(-1).metadata.chain_id, original.chain_id);
  assert.equal(actual.projections.at(-1).metadata.run_cutoff_time, original.run_cutoff_time);

  async function queueFrom(source) {
    const block = source.slice(source.indexOf('let continuationsScheduled = 0;'), source.indexOf('// Fire-and-forget Atenia AI post-sync'));
    let queued; const filters = [];
    const query = { select() { return query; }, eq(key,value) { filters.push([key,value]); return query; },
      maybeSingle: async () => ({ data: { cursor_last_work_item_id: items[0].id, items_skipped: 1,
        failure_reason: 'BUDGET_EXHAUSTED', chain_id: original.chain_id }, error: null }) };
    const total = await vm.runInNewContext('(async () => {' + block + '; return continuationsScheduled; })()', {
      console: { log() {}, warn() {} }, resumeAfterId: undefined, continuationCount: 0,
      inheritedTimeoutCounts: {}, runId: request.run_id, chainId: request.chain_id,
      allResults: [{ org_id: org, ledger_id: ledgerId, status: 'PARTIAL', skipped: 1, failure_reason: 'BUDGET_EXHAUSTED' }],
      supabase: { from() { return query; }, rpc: async (name,args) => {
        assert.equal(name, 'enqueue_daily_sync_continuation_20261120'); queued = args;
        return { data: { enqueued: true }, error: null };
      } },
    });
    assert.equal(total, 1);
    return { queued, filters };
  }
  assert.equal((await queueFrom(baseline)).queued._chain_id, request.chain_id);
  const followup = await queueFrom(candidate);
  assert.equal(followup.queued._chain_id, original.chain_id);
  assert.equal(followup.queued._run_id, request.run_id);
  assert.ok(followup.filters.some(([key,value]) => key === 'run_id' && value === request.run_id));

  // A genuinely new initial ledger still receives a checked identity write.
  const fresh = { ...request, ledger_id: '00000000-0000-4000-8000-000000000003' };
  await sql.query('INSERT INTO auto_sync_daily_ledger(id,organization_id,run_date,run_id) VALUES($1,$2,$3,$4)',
    [fresh.ledger_id, org, fresh.run_date, fresh.run_id]);
  assert.deepEqual(await bindDailySourceManifestIdentity(db, fresh, { trigger_source: 'CRON', manual_initiator_user_id: null }), fresh);
  assert.equal(stats.writes, 1);
  console.log(JSON.stringify({ engine: 'PGlite PostgreSQL', checks: ['real_guard_rejects_old_rebind', 'old_js_reproduces_failure',
    'frozen_identity_reused', 'original_hash_and_jsonb_preserved', 'no_enrollment_reread', 'new_initial_identity_written',
    'actual_old_scheduler_reproduces_failure', 'actual_scheduler_uses_frozen_cutoff', 'actual_scheduler_records_frozen_chain',
    'continuation_uses_frozen_chain_and_current_lease'], passed: 10 }));
} finally { await sql.close(); }

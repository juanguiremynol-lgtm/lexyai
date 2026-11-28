import { strict as assert } from "node:assert";
import { channelVerdict, runEstadosMonitor } from "./estadosMonitor.ts";
import { publicReadVerdict } from "./publicReadVerdict.ts";

// Synthetic HTTP-only integration: the real monitor, sync handler and stored
// adapter run together. No network sockets or judicial providers are allowed.
Deno.test({ name: "tutela SAMAI stored channel preserves independent PP scope and original observation",
  sanitizeOps: false, sanitizeResources: false, fn: async (test) => {
  const environment = { SUPABASE_URL: "https://db-fixture.invalid", SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
    PUBLICACIONES_BASE_URL: "https://pp-fixture.invalid", EXTERNAL_X_API_KEY: "synthetic-provider-key",
    SAMAI_ESTADOS_BASE_URL: "https://samai-fixture.invalid", SAMAI_ESTADOS_API_KEY: "synthetic-provider-key",
    CRON_SERVICE_KEY: "synthetic-cron-key" };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, Deno.env.get(key)]));
  for (const [key, value] of Object.entries(environment)) Deno.env.set(key, value);
  const originalFetch = globalThis.fetch, originalServe = Deno.serve;
  let handler: ((req: Request) => Promise<Response>) | undefined;
  const wi = "00000000-0000-4000-8000-000000000011", pubId = "00000000-0000-4000-8000-000000000012";
  const radicado = "1".repeat(23), observed = new Date(Date.now() - 60_000).toISOString();
  let nativeComplete = false, positive = false, enrolled = true, eligible = true, gate = "FAILED";
  let cachedResult: Record<string, unknown> | undefined;
  type Call = { host: string; path: string; method: string; body: any };
  const calls: Call[] = [], unexpected: string[] = [];
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    const body = request.method === "GET" ? null : await request.clone().json().catch(() => null);
    calls.push({ host: url.host, path: url.pathname, method: request.method, body });
    if (url.host === "samai-fixture.invalid" && url.pathname === `/persistido/${radicado}` && request.method === "GET") {
      return json({ radicado, stored_read_only: true, provider_queries: 0, consulta_completa: nativeComplete,
        persistencia_completa: nativeComplete, motivo_parcial: nativeComplete ? null : "PROVIDENCIAS_PERSISTIDAS_NO_VIGENTES",
        consultado_en: observed, providencias_consultadas_en: observed, fijaciones_desplegable_leido_en: observed,
        fijaciones_fecha_mas_antigua_leida_en: observed, fijaciones: { visible_dates: 1, covered_dates: 1 },
        total_found: positive ? 1 : 0, actuaciones: positive ? [{ Radicacion: radicado, categoria: "ESTADO",
          source_act_id: "synthetic:1", "Actuación": "Providencia sintética", fecha_providencia_iso: "2026-01-15",
          fecha_estado_iso: null, fecha_estado_procedencia: null }] : [] });
    }
    if (url.host === "db-fixture.invalid") {
      if (url.pathname === "/functions/v1/sync-publicaciones-by-work-item") {
        return cachedResult ? json(cachedResult) : handler!(request);
      }
      if (url.pathname === "/rest/v1/work_items") return json({ id: wi, organization_id: "synthetic-org", owner_id: "synthetic-owner",
        workflow_type: "TUTELA", lifecycle_state: "ACTIVE", radicado, monitoring_enabled: eligible, scraping_enabled: eligible,
        deleted_at: null, last_synced_at: null, demandantes: "SYNTHETIC ONE", demandados: "SYNTHETIC TWO" });
      if (url.pathname === "/rest/v1/work_item_provider_enrollment") return json({ enabled: enrolled });
      if (url.pathname === "/rest/v1/daily_update_cycles") return json({ channels: { pubs: { status: gate,
        error_code: "PP_DAILY_PLAN_UNVERIFIED", trace_id: "synthetic-original", token: "synthetic-fence" } } });
      if (url.pathname === "/rest/v1/cron_state") return json(null);
      if (url.pathname === "/rest/v1/work_item_acts") return json([]);
      if (url.pathname === "/rest/v1/work_item_publicaciones") return json(url.searchParams.get("select") === "id,raw_data" ? { id: pubId, raw_data: {} } : []);
      if (url.pathname === "/rest/v1/external_sync_runs") return json({ id: "synthetic-run" });
      if (url.pathname === "/rest/v1/rpc/rpc_upsert_work_item_publicaciones") return json({ parsed_count: 1,
        inserted_count: 0, updated_count: 0, skipped_count: 1, persisted_publicacion_id: pubId,
        outcomes: [{ bucket: "SKIPPED_DUPLICATE", title: "Providencia sintética" }] });
      if (url.pathname === "/rest/v1/rpc/peek_samai_estados_breaker") return json([{ paused: false }]);
      if (url.pathname === "/rest/v1/rpc/claim_public_monitor_items") return json([{ work_item_id: wi, ordinal: 1, lease_token: "synthetic-monitor-fence" }]);
      if (url.pathname === "/rest/v1/rpc/finish_public_monitor_item") return json(true);
      if (url.pathname === "/rest/v1/rpc/finish_public_monitor_hop") return json([{ status: "PARTIAL", remaining_count: 0, depth_remaining: 0 }]);
      if (url.pathname === "/rest/v1/rpc/refresh_estados_fijacion_coverage_signals") return json(null);
      if (["/rest/v1/provider_sync_traces", "/rest/v1/external_sync_run_payloads", "/rest/v1/work_item_sync_timeline", "/rest/v1/sync_traces", "/rest/v1/sync_persist_buckets"].includes(url.pathname)) return json(null, 201);
    }
    unexpected.push(`${request.method} ${url.host}${url.pathname}`);
    throw new Error("Unexpected outbound request blocked");
  };
  (Deno as any).serve = (fn: typeof handler) => { handler = fn; };
  function invariants(expectedReads: number) {
    assert.deepEqual(unexpected, []);
    assert.equal(calls.filter((call) => call.host === "samai-fixture.invalid").length, expectedReads);
    assert.equal(calls.some((call) => call.host === "pp-fixture.invalid"), false);
    assert.equal(calls.some((call) => /admit_daily_update|finish_daily_update/.test(call.path)), false);
    assert.equal(calls.some((call) => call.host === "samai-fixture.invalid" && call.method !== "GET"), false);
    assert.equal(calls.some((call) => ["/rest/v1/work_items", "/rest/v1/daily_update_cycles", "/rest/v1/work_item_provider_enrollment"].includes(call.path) && call.method !== "GET"), false);
    for (const call of calls.filter((call) => call.method !== "GET")) {
      assert.equal(Object.keys(call.body ?? {}).some((key) => ["pubs_initial_sync_completed_at", "last_successful_sync_at", "pp_estado", "pp_ultima_sync", "pubs_baseline_at"].includes(key)), false);
    }
  }
  async function invoke(extra: Record<string, unknown> = {}) {
    calls.length = 0; unexpected.length = 0;
    const response = await handler!(new Request("https://edge-fixture.invalid/sync", { method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer synthetic-service-key" },
      body: JSON.stringify({ work_item_id: wi, _scheduled: true, _samai_stored_only: true, ...extra }) }));
    return { response, result: await response.json() };
  }
  function assertScopedRows() {
    const run = calls.find((call) => call.path === "/rest/v1/external_sync_runs" && call.method === "POST")?.body;
    assert.ok(run);
    assert.equal(run.status, "PARTIAL", "one complete source cannot certify the aggregate PP+SAMAI scope");
    const pp = run.provider_attempts.find((row: any) => row.provider === "publicaciones");
    assert.equal(pp.status, "SKIPPED");
    assert.equal(pp.result_code, "SKIPPED_CHANNEL_NOT_REQUESTED");
    assert.equal(pp.inserted_count, 0);
    assert.equal(pp.skipped_count, 0);
    assert.equal(pp.latency_ms, 0);
    assert.notEqual(pp.outcome, "ROUTING_SKIP_PP_NOT_IN_CHAIN", "PP remains applicable and enrolled");
    assert.equal(run.details.source_only, "samai_estados");
    assert.equal(run.details.aggregate_scope_complete, false);
    assert.equal(calls.some((call) => call.path === "/rest/v1/external_sync_runs" && call.body?.status === "SUCCESS"), false);
    const timeline = calls.find((call) => call.path === "/rest/v1/work_item_sync_timeline")?.body;
    assert.ok(timeline);
    assert.equal(timeline.provider, "samai_estados");
    assert.equal(timeline.metadata.source_only, "samai_estados");
    assert.equal(timeline.metadata.aggregate_scope_complete, false);
  }
  try {
    await import("../sync-publicaciones-by-work-item/index.ts");
    assert.ok(handler);
    await test.step("incomplete persisted snapshot remains incomplete despite a failed global gate", async () => {
      const { result } = await invoke();
      assert.equal(result.source_complete, false);
      assert.notEqual(result.persistencia_completa, true);
      assert.equal(result.samai_estados_summary.error, "PROVIDENCIAS_PERSISTIDAS_NO_VIGENTES");
      assert.equal(calls.some((call) => call.path.includes("rpc_upsert")), false);
      invariants(1);
    });
    await test.step("a later complete empty snapshot is attributed only to SAMAI without changing PP eligibility", async () => {
      nativeComplete = true;
      const { result } = await invoke();
      assert.equal(result.source_complete, true);
      assert.equal(result.persistencia_completa, true);
      assert.equal(result.source_only, "samai_estados");
      assert.equal(result.aggregate_scope_complete, false);
      assert.equal(result.provider_used, "samai_estados");
      assert.equal(result.source_query_attempted, false);
      assert.equal(result.source_observed_at, observed);
      assertScopedRows(); invariants(1);
      const common = publicReadVerdict(true, result, 200);
      assert.equal(channelVerdict("samai_estados", result, common, true).success, true);
      assert.equal(channelVerdict("publicaciones", result, common, true).success, false);
    });
    await test.step("positive stored replays retain publication identity, count and original observation", async () => {
      positive = true;
      const records: unknown[] = [];
      for (let replay = 0; replay < 2; replay++) {
        const { result } = await invoke();
        assert.equal(result.source_complete, true, JSON.stringify({ code: result.result_code, errors: result.errors, summary: result.samai_estados_summary }));
        assert.equal(result.inserted_count, 0);
        assert.equal(result.skipped_count, 1);
        assert.equal(result.source_observed_at, observed);
        const upsert = calls.find((call) => call.path.endsWith("rpc_upsert_work_item_publicaciones"));
        assert.ok(upsert);
        records.push(JSON.parse(upsert.body.records));
        assertScopedRows(); invariants(1);
      }
      assert.deepEqual(records[0], records[1]);
      positive = false;
    });
    await test.step("disabled enrollment, ineligible matter, active gate and unauthorized channel do not read storage", async () => {
      enrolled = false; await invoke(); invariants(0); enrolled = true;
      eligible = false; await invoke(); invariants(0); eligible = true;
      gate = "STARTED"; const active = await invoke(); assert.notEqual(active.result.source_complete, true); invariants(0); gate = "FAILED";
      const unauthorized = await invoke({ _monitor_channel: "samai_estados", _scheduled: false });
      assert.equal(unauthorized.response.status, 403); invariants(0);
    });
    await test.step("the real SAMAI monitor propagates the scoped mode and finishes its individual source only", async () => {
      calls.length = 0; unexpected.length = 0;
      const response = await runEstadosMonitor(new Request("https://edge-fixture.invalid/monitor", { method: "POST",
        headers: { "content-type": "application/json", "x-cron-key": "synthetic-cron-key" },
        body: JSON.stringify({ run_id: "synthetic-samai-monitor" }) }), "samai_estados");
      assert.equal(response.status, 200);
      const invocation = calls.find((call) => call.path === "/functions/v1/sync-publicaciones-by-work-item");
      assert.equal(invocation?.body._monitor_channel, "samai_estados");
      const finish = calls.find((call) => call.path.endsWith("finish_public_monitor_item"));
      assert.equal(finish?.body._success, true);
      assert.equal(finish?.body._result.source_only, "samai_estados");
      assert.equal(finish?.body._result.aggregate_scope_complete, false);
      cachedResult = finish!.body._result;
      invariants(1);
    });
    await test.step("the PP monitor cannot certify PP from a SAMAI-only result", async () => {
      calls.length = 0; unexpected.length = 0;
      const response = await runEstadosMonitor(new Request("https://edge-fixture.invalid/monitor", { method: "POST",
        headers: { "content-type": "application/json", "x-cron-key": "synthetic-cron-key" },
        body: JSON.stringify({ run_id: "synthetic-pp-monitor" }) }), "publicaciones");
      assert.equal(response.status, 200);
      const finish = calls.find((call) => call.path.endsWith("finish_public_monitor_item"));
      assert.equal(finish?.body._success, false);
      invariants(0);
    });
  } finally {
    globalThis.fetch = originalFetch; (Deno as any).serve = originalServe;
    for (const [key, value] of Object.entries(previous)) value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
  }
} });

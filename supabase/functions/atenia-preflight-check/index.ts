/**
 * atenia-preflight-check — Pre-flight API verification for all providers.
 *
 * Runs lightweight connectivity + auth + data-shape probes against:
 *   - 4 built-in providers, agrupados por categoría:
 *       Actuaciones: CPNU (primario), SAMAI (secundario)
 *       Estados/Publicaciones: Publicaciones Procesales (primario), SAMAI Estados (secundario)
 *     (Tutelas es una categoría de work item — NO un proveedor externo; usa los 4 en cascada.)
 *   - All active external provider connectors
 *
 * Called BEFORE daily sync, periodically from heartbeat (~every 90 min),
 * or manually from the Supervisor Panel.
 */

import { isCronCaller } from "../_shared/cronAuth.ts";
import { matchesConfiguredServiceKey } from "../_shared/privilegedCaller.ts";
import { bogotaDay } from "../_shared/dailyCompletion.ts";
import { upstreamBaseUrl } from "../_shared/upstreamEndpoints.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { logAction } from "../_shared/action-logger.ts";
import { resolveCaller, isPrivileged, canAccessOrg, forbidden } from "../_shared/callerIdentity.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

interface PreflightResult {
  provider: string;
  provider_type: "BUILT_IN" | "EXTERNAL";
  category?: "ACTUACIONES" | "ESTADOS";
  role?: "PRIMARY" | "SECONDARY";
  checks: {
    connectivity: { ok: boolean; latency_ms: number; status_code?: number; error?: string };
    authentication: { ok: boolean; latency_ms: number; error?: string };
    data_shape: { ok: boolean; latency_ms: number; error?: string; sample_fields?: string[] };
    response_time: { ok: boolean; latency_ms: number; threshold_ms: number };
  };
  overall: "PASS" | "WARN" | "FAIL";
  failure_reason?: string;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // Health check
  try {
    const cloned = req.clone();
    const maybeBody = await cloned.json().catch(() => null);
    if (maybeBody?.health_check) {
      return new Response(JSON.stringify({ status: "OK", function: "atenia-preflight-check", revision: "20261215-delta-metadata" }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  } catch { /* not JSON */ }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, serviceRoleKey);

  let body: { organization_id?: string; trigger?: string } = {};
  try { body = await req.json(); } catch { /* no body */ }

  const orgId = body.organization_id;
  const trigger = body.trigger ?? "MANUAL";

  // ── Identity guard: provider diagnostics expose platform configuration ──
  const dailyTriggers = ["PRE_DAILY_SYNC", "PRE_HEARTBEAT", "CONTROLLED_DAILY_PREFLIGHT"];
  const platformDaily = !orgId && dailyTriggers.includes(trigger);
  const trusted = matchesConfiguredServiceKey(req) || (platformDaily && isCronCaller(req));
  const caller = trusted ? { kind: "service" as const } : await resolveCaller(req);
  if (!isPrivileged(caller) && !canAccessOrg(caller, orgId)) {
    return forbidden(corsHeaders, "No autorizado para ejecutar el preflight");
  }

  // Scheduled callers share the same platform probe, including its recovery budget.
  if (platformDaily) {
    const { data: slot, error } = await supabase.rpc("claim_atenia_daily_preflight");
    const json = (body: unknown, status: number) => Response.json(body, { status, headers: corsHeaders });
    if (error) return json({ ok: false, error: "PREFLIGHT_ADMISSION_UNAVAILABLE" }, 503);
    if (slot === "CACHED") {
      const { data: receipt, error: readError } = await supabase.from("atenia_preflight_checks")
        .select("overall_status,decision,results,started_at").is("organization_id", null)
        .in("trigger", dailyTriggers).not("finished_at", "is", null)
        .gte("started_at", bogotaDay() + "T00:00:00-05:00").lte("finished_at", new Date().toISOString())
        .order("started_at", { ascending: false }).limit(1).maybeSingle();
      if (readError || !receipt) return json({ ok: false, error: "PREFLIGHT_RECEIPT_UNAVAILABLE" }, 503);
      return json({ ok: true, overall: receipt.overall_status, decision: receipt.decision,
        results: receipt.results, observed_at: receipt.started_at, cached: true }, 200);
    }
    if (slot !== "RUN") return json({ ok: false, overall: "UNVERIFIED", decision: "PREFLIGHT_DEFERRED" }, 202);
  }

  const startTime = Date.now();
  const results: PreflightResult[] = [];

  try {
    // === BUILT-IN PROVIDERS ===
    // Per-provider keys take precedence over the shared EXTERNAL_X_API_KEY
    // (matches the resolution logic used by integration-health and the sync workers).
    // CANONICAL key resolution — must match PROVIDER_KEY_MAP in
    // _shared/radicadoUtils.ts, which is what the working sync adapters use.
    // SAMAI Estados is the exception: its secret is SAMAI_ESTADOS_API_KEY
    // (no `_X_` infix). Deriving the name blindly made the preflight send the
    // shared EXTERNAL_X_API_KEY and get a 401 from a healthy service.
    const sharedKey = Deno.env.get("EXTERNAL_X_API_KEY") ?? "";
    const PROVIDER_KEY_ENV: Record<string, string> = {
      CPNU: "CPNU_X_API_KEY",
      SAMAI: "SAMAI_X_API_KEY",
      TUTELAS: "TUTELAS_X_API_KEY",
      PUBLICACIONES: "PUBLICACIONES_X_API_KEY",
      SAMAI_ESTADOS: "SAMAI_ESTADOS_API_KEY",
    };
    const keyFor = (name: string): string =>
      Deno.env.get(PROVIDER_KEY_ENV[name] ?? `${name}_X_API_KEY`) ?? sharedKey;

    const builtIns = [
      {
        name: "CPNU",
        category: "ACTUACIONES" as const,
        role: "PRIMARY" as const,
        baseUrl: Deno.env.get("CPNU_BASE_URL"),
        method: "GET" as const,
        testEndpoint: (r: string) => `/snapshot?numero_radicacion=${r}`,
        testRadicado: Deno.env.get("CPNU_TEST_RADICADO") ?? "05001400301520240193000",
        apiKey: keyFor("CPNU"),
      },
      {
        name: "SAMAI",
        category: "ACTUACIONES" as const,
        role: "SECONDARY" as const,
        baseUrl: Deno.env.get("SAMAI_FEED_BASE_URL") || upstreamBaseUrl("samai_read"),
        method: "GET" as const,
        testEndpoint: (r: string) => `/buscar?numero_radicacion=${r}`,
        testRadicado: Deno.env.get("SAMAI_TEST_RADICADO") ?? "05001233300020240115300",
        apiKey: Deno.env.get("SAMAI_FEED_API_KEY") || keyFor("SAMAI"),
      },
      {
        name: "PUBLICACIONES",
        category: "ESTADOS" as const,
        role: "PRIMARY" as const,
        baseUrl: Deno.env.get("PUBLICACIONES_BASE_URL"),
        method: "GET" as const,
        // Discovery metadata is sufficient for a preflight; /historico starts a scrape.
        testEndpoint: (r: string) => `/info/${r}`,
        testRadicado: Deno.env.get("PUBLICACIONES_TEST_RADICADO") ?? "05001400301520240193000",
        apiKey: keyFor("PUBLICACIONES"),
      },
      {
        // SAMAI Estados es el proveedor secundario para estados/publicaciones.
        // Read the stored inventory. The daily GCP job owns the portal session.
        name: "SAMAI_ESTADOS",
        category: "ESTADOS" as const,
        role: "SECONDARY" as const,
        baseUrl: Deno.env.get("SAMAI_ESTADOS_BASE_URL"),
        method: "GET" as const,
        testEndpoint: (r: string) => `/persistido/${encodeURIComponent(r)}`,
        testRadicado: Deno.env.get("SAMAI_ESTADOS_TEST_RADICADO") ?? Deno.env.get("SAMAI_TEST_RADICADO") ?? "05001233300020240115300",
        apiKey: keyFor("SAMAI_ESTADOS"),
      },
    ];

    // Daily activity delivery uses the shared change reader. A metadata-only
    // request (no cursor, no details) verifies that exact contract, without
    // downloading the test matter's entire history or advancing its cursor.
    // An unavailable key must never trigger a fallback to the large feed.
    const readerKey = Deno.env.get("ANDROMEDA_API_KEY");
    const readerBase = (Deno.env.get("ANDROMEDA_BASE_URL") ||
      "https://andromeda-read-api-11974381924.us-central1.run.app").replace(/\/+$/, "");
    const builtInResults = await Promise.all(
      builtIns.map((p) => {
        if ((platformDaily || readerKey) && (p.name === "CPNU" || p.name === "SAMAI")) {
          const source = p.name.toLowerCase();
          return checkBuiltInProvider({...p, baseUrl:readerBase, deltaSource:source,
            testEndpoint:(rad) => `/v1/cambios/${encodeURIComponent(rad)}?source=${source}&limit=1`
          }, readerKey ?? "");
        }
        return checkBuiltInProvider(p, p.apiKey);
      })
    );
    results.push(...builtInResults);

    // === EXTERNAL PROVIDER CONNECTORS ===
    const { data: connectors, error: inventoryError } = await supabase
      .from("provider_connectors")
      .select("id, name, key")
      .eq("is_enabled", true);
    if (inventoryError) throw new Error("PREFLIGHT_CONNECTOR_INVENTORY_UNAVAILABLE");

    for (const connector of connectors ?? []) {
      const { data: instances } = await supabase
        .from("provider_instances")
        .select("id, is_enabled, scope, base_url, auth_type, connector_id, name, rpm_limit, timeout_ms")
        .eq("connector_id", connector.id)
        .eq("is_enabled", true)
        .limit(1);

      const instance = instances?.[0];
      if (!instance) {
        results.push({
          provider: connector.name,
          provider_type: "EXTERNAL",
          checks: {
            connectivity: { ok: false, latency_ms: 0, error: "No active instance" },
            authentication: { ok: false, latency_ms: 0, error: "No instance" },
            data_shape: { ok: false, latency_ms: 0, error: "No instance" },
            response_time: { ok: false, latency_ms: 0, threshold_ms: 10000 },
          },
          overall: "FAIL",
          failure_reason: "No active provider instance configured",
        });
        continue;
      }

      // Check secret exists
      const { data: secret } = await supabase
        .from("provider_instance_secrets")
        .select("id")
        .eq("provider_instance_id", instance.id)
        .limit(1)
        .maybeSingle();

      // Check mapping spec exists
      const { count: mappingCount } = await supabase
        .from("provider_mapping_specs")
        .select("*", { count: "exact", head: true })
        .eq("provider_connector_id", connector.id);

      const baseUrl = (instance as any).base_url;
      let connOk = false;
      let connLatency = 0;
      let probeClass:
        | "reachable_ok"
        | "reachable_auth_failed"
        | "route_not_found"
        | "unreachable"
        | "timeout"
        | "no_base_url" = "no_base_url";

      if (baseUrl) {
        try {
          const t0 = Date.now();
          const res = await fetch(baseUrl, {
            method: "HEAD",
            signal: AbortSignal.timeout(5000),
          });
          connLatency = Date.now() - t0;
          connOk = res.status < 500;
          if (res.status === 401 || res.status === 403) probeClass = "reachable_auth_failed";
          else if (res.status === 404) probeClass = "route_not_found";
          else if (res.status < 500) probeClass = "reachable_ok";
          else probeClass = "unreachable";
        } catch (err) {
          connOk = false;
          probeClass = (err instanceof Error && err.name === "TimeoutError")
            ? "timeout"
            : "unreachable";
        }
      }

      const secretOk = !!secret;
      const mappingOk = (mappingCount ?? 0) > 0;

      results.push({
        provider: connector.name,
        provider_type: "EXTERNAL",
        checks: {
          connectivity: {
            ok: connOk,
            latency_ms: connLatency,
            error: !baseUrl ? "No base URL configured" : (!connOk ? `Connection failed (${probeClass})` : undefined),
          },
          authentication: {
            ok: false,
            latency_ms: 0,
            error: secretOk ? "Credential configured; HEAD did not verify it" : "No secret configured",
          },
          data_shape: {
            ok: false,
            latency_ms: 0,
            error: mappingOk ? "Mapping configured; HEAD returned no sample" : "No mapping spec",
          },
          response_time: {
            ok: connLatency < 10000,
            latency_ms: connLatency,
            threshold_ms: 10000,
          },
        },
        overall: connOk ? "WARN" : "FAIL",
        failure_reason: `HEAD: ${probeClass}. Authentication and response shape are unverified.`,
      });
    }

    // === DECISION ===
    const failed = results.filter((r) => r.overall === "FAIL");
    const builtInFailed = failed.filter((r) => r.provider_type === "BUILT_IN");

    let overallStatus: string;
    let decision: string;

    if (results.length > 0 && results.every((r) => r.overall === "PASS")) {
      overallStatus = "ALL_PASS";
      decision = "PROCEED";
    } else if (builtInFailed.length >= 2) {
      overallStatus = "CRITICAL_FAILURE";
      decision = trigger === "PRE_DAILY_SYNC" ? "DELAY_SYNC" : "PROCEED_DEGRADED";
    } else if (failed.length > 0) {
      overallStatus = "PARTIAL";
      decision = failed.map((f) => `SKIP_PROVIDER_${f.provider}`).join(",");
    } else {
      overallStatus = "PARTIAL";
      decision = "PROCEED_DEGRADED";
    }

    const duration = Date.now() - startTime;

    // Store results
    const { error: persistenceError } = await supabase.from("atenia_preflight_checks").insert({
      organization_id: orgId ?? null,
      trigger,
      started_at: new Date(startTime).toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: duration,
      overall_status: overallStatus,
      results,
      providers_tested: results.length,
      providers_passed: results.filter((r) => r.overall === "PASS").length,
      providers_failed: failed.length,
      decision,
    });
    if (persistenceError) throw new Error(`PREFLIGHT_PERSISTENCE_FAILED (${persistenceError.code ?? "unknown"})`);

    // Log action
    await logAction(supabase, {
      action_type: "PREFLIGHT_CHECK",
      actor: "AI_AUTOPILOT",
      scope: "PLATFORM",
      organization_id: orgId ?? undefined,
      autonomy_tier: "ACT",
      reasoning: `Pre-vuelo ${trigger}: ${results.filter((r) => r.overall === "PASS").length}/${results.length} proveedores OK.${failed.length > 0 ? ` Fallidos: ${failed.map((f) => f.provider).join(", ")}.` : ""} Decisión: ${decision}.`,
      status: "EXECUTED",
      action_result: overallStatus,
      evidence: {
        trigger,
        duration_ms: duration,
        overall: overallStatus,
        decision,
        providers_tested: results.length,
        providers_passed: results.filter((r) => r.overall === "PASS").length,
        failed_providers: failed.map((f) => ({ provider: f.provider, reason: f.failure_reason })),
      },
    });

    return new Response(
      JSON.stringify({ ok: true, overall: overallStatus, decision, duration_ms: duration, results }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: (err as Error).message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});

// ─── Built-in provider check ───

async function checkBuiltInProvider(
  provider: {
    name: string;
    category?: "ACTUACIONES" | "ESTADOS";
    role?: "PRIMARY" | "SECONDARY";
    baseUrl?: string;
    method?: "GET" | "POST";
    testEndpoint: (r: string) => string;
    testBody?: (r: string) => string;
    testRadicado: string;
    deltaSource?: string;
  },
  apiKey: string
): Promise<PreflightResult> {
  const result: PreflightResult = {
    provider: provider.name,
    provider_type: "BUILT_IN",
    category: provider.category,
    role: provider.role,
    checks: {
      connectivity: { ok: false, latency_ms: 0 },
      authentication: { ok: false, latency_ms: 0 },
      data_shape: { ok: false, latency_ms: 0 },
      response_time: { ok: false, latency_ms: 0, threshold_ms: 5000 },
    },
    overall: "FAIL",
  };

  if (!provider.baseUrl) {
    result.failure_reason = `${provider.name}_BASE_URL not configured`;
    return result;
  }

  if (!apiKey) {
    result.checks.authentication = {
      ok: false,
      latency_ms: 0,
      error: `Missing ${provider.name}_X_API_KEY (and no EXTERNAL_X_API_KEY fallback)`,
    };
    result.failure_reason = provider.deltaSource ? "Missing ANDROMEDA_API_KEY" : `No API key configured for ${provider.name}`;
    return result;
  }

  // Keep the warning at 5 seconds. Allow a bounded cold start and retain
  // the elapsed time even when a request never reaches the HTTP layer.
  const t0 = Date.now();
  try {
    const url = `${provider.baseUrl}${provider.testEndpoint(provider.testRadicado)}`;
    if (provider.deltaSource) {
      const endpoint = new URL(provider.baseUrl);
      if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw new Error("Invalid change reader endpoint");
    }
    const method = provider.method ?? "GET";
    const headers: Record<string, string> = {
      "x-api-key": apiKey,
      Accept: "application/json",
    };
    if (method === "POST") headers["Content-Type"] = "application/json";
    const res = await fetch(url, {
      method,
      headers,
      body: method === "POST" && provider.testBody ? provider.testBody(provider.testRadicado) : undefined,
      signal: AbortSignal.timeout(18_000),
      redirect: "error",
      cache: "no-store",
    });
    const latency = Date.now() - t0;

    result.checks.connectivity = { ok: res.status < 500, latency_ms: latency, status_code: res.status };
    result.checks.response_time = { ok: latency < 5000, latency_ms: latency, threshold_ms: 5000 };

    if (res.status === 401 || res.status === 403) {
      result.checks.authentication = { ok: false, latency_ms: latency, error: `Auth failed (HTTP ${res.status})` };
      result.failure_reason = `Authentication failed for ${provider.name}`;
      result.overall = "FAIL";
      return result;
    }

    result.checks.authentication = { ok: res.ok, latency_ms: latency };

    if (res.status === 200) {
      try {
        const body = await res.json();
        const shapeOk = provider.deltaSource
          ? matchesDeltaMetadata(provider.deltaSource,provider.testRadicado,body)
          : matchesProbeShape(provider.name, provider.testRadicado, body);
        result.checks.data_shape = { ok: shapeOk, latency_ms: latency,
          sample_fields: body && typeof body === "object" ? Object.keys(body).slice(0, 10) : [],
          error: shapeOk ? undefined : "Unrecognized or unsuccessful provider response" };
      } catch {
        result.checks.data_shape = { ok: false, latency_ms: latency, error: "Response is not valid JSON" };
      }
    } else {
      result.checks.data_shape = { ok: false, latency_ms: latency, error: `Unexpected status ${res.status}` };
    }
  } catch (err) {
    const latency = Date.now()-t0;
    result.checks.connectivity = { ok: false, latency_ms: latency, error: (err as Error).message };
    result.checks.response_time = { ok:false, latency_ms:latency, threshold_ms:5000 };
    result.failure_reason = `Connectivity failed: ${(err as Error).message}`;
    return result;
  }

  // Determine overall
  const allOk = Object.values(result.checks).every((c) => c.ok);
  result.overall = allOk ? "PASS" : result.checks.connectivity.ok ? "WARN" : "FAIL";

  if (!allOk) {
    const failedChecks = Object.entries(result.checks).filter(([, c]) => !c.ok).map(([k]) => k);
    result.failure_reason = `Failed checks: ${failedChecks.join(", ")}`;
  }

  return result;
}

// This is a transport and schema check only. Even a valid partial proof
// must never be reported as coverage of this or any other matter.
function matchesDeltaMetadata(source:string, radicado:string, value:unknown):boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const b=value as Record<string,unknown>, p=b.proof as Record<string,unknown>|undefined;
  return /^\d{23}$/.test(radicado) && b.ok===true && !b.error && b.source===source &&
    b.radicado===radicado && b.after===null && typeof b.head==="string" &&
    /^(0|[1-9][0-9]{0,18})$/.test(b.head) && b.next===b.head &&
    Array.isArray(b.changes) && b.changes.length===0 && !("records" in b) &&
    !!p && typeof p.complete==="boolean" && (p.observed===null ||
      (typeof p.observed==="string" && Number.isFinite(Date.parse(p.observed)))) &&
    (!p.complete || (p.observed!==null && (source!=="samai" || (typeof p.run==="string" && !!p.run))));
}

function matchesProbeShape(provider: string, radicado: string, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  const payload = (body.result ?? body.data ?? body.proceso ?? body) as Record<string, unknown> | null;
  if (!payload || typeof payload !== "object") return false;
  if ([body, payload].some(b => b.ok === false || b.success === false || Boolean(b.error))) return false;
  switch (provider) {
    case "CPNU": return Array.isArray(payload.actuaciones) || Array.isArray(body.actuaciones);
    case "SAMAI": return Array.isArray(payload.feedCombinado) || Array.isArray(payload.actuaciones);
    case "SAMAI_ESTADOS": return Array.isArray(payload.estados) || Array.isArray(payload.actuaciones);
    case "PUBLICACIONES": {
      // /info returns the full identity alongside a proceso object with year and sequence.
      const sample = body.radicado_completo ?? payload.radicado_completo ?? payload.radicado ?? payload.numero_radicacion;
      if (typeof sample !== "string") return false;
      const number = sample.replace(/[\s-]/g, "");
      return /^\d{23}$/.test(number) && number === radicado.replace(/[\s-]/g, "");
    }
    default: return false;
  }
}

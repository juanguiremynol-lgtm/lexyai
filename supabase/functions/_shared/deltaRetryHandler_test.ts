import { strict as assert } from "node:assert";
import { bogotaDay } from "./dailyCompletion.ts";

Deno.test({
  name: "Delta-only continuation never falls back to a snapshot or full SAMAI inventory",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async (t) => {
    const id = crypto.randomUUID(), org = crypto.randomUUID(), radicado = "0".repeat(23);
    const env = {
      SUPABASE_URL: "https://app.fixture.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "synthetic",
      ANDROMEDA_BASE_URL: "https://delta.fixture.invalid",
      ANDROMEDA_API_KEY: "probe",
    };
    const before = Object.keys(env).map((name) => [name, Deno.env.get(name)] as const);
    const oldFetch = globalThis.fetch, oldServe = Deno.serve;
    let handler!: (req: Request) => Promise<Response>;
    try {
      for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
      Deno.serve = ((h: typeof handler) => {
        handler = h;
      }) as unknown as typeof Deno.serve;
      await import("../sync-by-work-item/index.ts");
      for (const source of ["cpnu", "samai"]) {
        for (const mode of ["same", "absent", "moved", "stale", "wrong-source", "paused",
          ...(source==="cpnu"?["tutela","tutela-stale","tutela-moved","tutela-write","tutela-pending",
             "tutela-joint-samai","tutela-joint-cpnu","tutela-joint-both"]:[])]) {
          await t.step(source + " " + mode, async () => {
            const day = bogotaDay(), now = new Date().toISOString(), run = source === "samai" ? "test" : null;
            const joint=mode.startsWith("tutela-joint");
            const packet = {
              day,
              source: mode === "wrong-source" ? (source === "cpnu" ? "samai" : "cpnu") : source,
              after: "0",
              next: mode==="tutela-write"?"1":"0",
              head: mode==="tutela-write"?"1":"0",
              observed: now,
              run,
              pending: mode==="tutela-pending",
            };
            const calls: string[] = [], stamps: string[] = [];
            let pages = 0;
            const timeline:any[]=[];
            globalThis.fetch = async (input, init) => {
              const req = new Request(input, init), url = new URL(req.url), path = url.pathname;
              if (url.origin === env.ANDROMEDA_BASE_URL && path === "/v1/cambios/" + radicado) {
                const after = url.searchParams.get("after");
                pages++;
                if (
                  req.method !== "GET" || url.searchParams.get("details") !== "1" ||
                  (!joint && url.searchParams.get("source") !== source)
                ) calls.push("invalid");
                if(joint) {
                  const provider=url.searchParams.get("source");
                  const fail=mode==="tutela-joint-both" || provider===(mode==="tutela-joint-samai"?"samai":"cpnu");
                  return Response.json({ok:true,radicado,source:provider,after,next:after,head:after,changes:[],records:[],
                    proof:fail?{observed:null,run:null,complete:false,cause:provider==="cpnu"?"CPNU_RESTRICTED":"SAMAI_NOT_FOUND"}:
                      {observed:now,run:provider==="cpnu"?null:"r",complete:true}});
                }
                return Response.json({
                  ok: true,
                  radicado,
                  source,
                  after,
                  next: after,
                  head: after,
                  changes: [],
                  records: [],
                  proof: { run, observed: mode.endsWith("stale") ? "2020-02-03T00:00:00Z" : now, complete: true },
                });
              }
              if (url.origin !== env.SUPABASE_URL || !path.startsWith("/rest/v1/")) {
                calls.push(path);
                return Response.json({}, { status: 404 });
              }
              const object = req.headers.get("accept")?.includes("vnd.pgrst.object");
              const row = (v: any) => Response.json(object ? v : v === null ? [] : [v]);
              if (req.method === "GET") {
                if (path.endsWith("/work_items")) {
                  return row({
                    id,
                    owner_id: crypto.randomUUID(),
                    organization_id: org,
                    radicado,
                    workflow_type: mode.startsWith("tutela")?"TUTELA":source === "samai" ? "CPACA" : "CGP",
                    monitoring_enabled: true,
                    scraping_enabled: true,
                    lifecycle_state: "ACTIVE",
                  });
                }
                if (path.endsWith("/work_item_provider_enrollment")) {
                  if(joint && !url.searchParams.has("provider_key"))return Response.json([
                    {provider_key:"cpnu",enabled:true},{provider_key:"samai",enabled:true}]);
                  return row({ provider_key: source, enabled: mode !== "paused" });
                }
                if(joint && path.endsWith("/cron_state") && url.searchParams.get("key")?.endsWith(":samai"))
                  return row({value:{verified:true,organization_id:org,source:"samai",radicado,revision:"0",
                    signature:"1/latest/"+Date.parse(now)}});
                if (
                  path.endsWith("/cron_state") &&
                  url.searchParams.get("key") === "eq.delta_verified_v1:" + id + ":" + source
                ) {
                  return row(
                    mode === "absent" ? null : {
                      value: {
                        verified: true,
                        organization_id: org,
                        source,
                        radicado,
                        revision: mode.endsWith("moved") ? "1" : "0",
                        signature: "1/latest/" + Date.parse(now),
                      },
                    },
                  );
                }
                if (path.endsWith("/work_item_acts")) {
                  if (
                    url.searchParams.get("select") !== "id,updated_at" || url.searchParams.get("limit") !== "1"
                  ) {
                    calls.push("bulk");
                  }
                  return Response.json([{ id: "latest", updated_at: now }], {
                    headers: { "Content-Range": "0-0/1" },
                  });
                }
                return row(null);
              }
              if (path.endsWith("/rpc/admit_daily_update")) {
                return Response.json({
                  admitted: joint,
                  reason: "DAILY_UPDATE_ALREADY_STARTED",
                  run_date: day,
                  existing: { status: "PARTIAL" },
                });
              }
              if (path.endsWith("/work_items") && req.method === "PATCH") {
                const p = await req.json();
                if (p.last_synced_at) stamps.push(p.last_synced_at);
              } else if (!path.endsWith("/work_item_sync_timeline")) calls.push(path);
              else timeline.push(await req.json());
              return new Response(null, { status: 204 });
            };
            const res = await handler(
              new Request("https://function.fixture.invalid", {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: "Bearer synthetic" },
                body: JSON.stringify({
                  _scheduled: true,
                  work_item_id: id,
                  _stored_acts_only: !joint,
                  allow_buscar: false,
                  force_refresh: false,
                  _stored_delta_only: joint?undefined:packet,
                }),
              }),
            );
            const data = await res.json();
            assert.deepEqual(calls, []);
            assert.equal(!!data.ok, mode === "same", JSON.stringify(data));
            if(joint){
              assert.equal(pages,2);
              assert.equal(data.source_complete,false);
              for(const s of ["cpnu","samai"]){
                const last=timeline.filter(e=>e.provider===s).at(-1);
                const failed=mode==="tutela-joint-both" || mode==="tutela-joint-"+s;
                assert(last,JSON.stringify(timeline));
                assert.equal(last.metadata.source_complete,!failed);
                assert.equal(last.status,failed?"partial":"empty");
                assert.equal(last.metadata.provider_cause,failed?(s==="cpnu"?"CPNU_RESTRICTED":"SAMAI_NOT_FOUND"):undefined);
                if(failed)assert(!last.metadata.source_observed_at);
              }
              assert.deepEqual(stamps,[]);
              return;
            }
            assert.equal(pages, ["same", "moved", "stale","tutela","tutela-stale","tutela-moved"].includes(mode) ? 1 : 0);
            const scoped=timeline.filter(e=>e.metadata?.source_only==='cpnu');
            assert.equal(scoped.length,mode==='tutela'?1:0);
            if(mode==='tutela'){
              assert.equal(data.code,'TUTELA_UNION_PENDING');
              assert.equal(data.source_complete,false);
              assert.equal(scoped[0].metadata.aggregate_scope_complete,false);
              assert.equal(scoped[0].metadata.source_observed_at,now);
              assert.equal(scoped[0].status,'empty');
              assert.equal(scoped[0].provider,'cpnu');
              // Readers take the last per-source receipt. A pending union
              // cannot erase this same attempt's verified CPNU observation.
              assert.equal(timeline.length,2);
              assert.equal(timeline[0].status,'pending_upstream');
              assert.equal(timeline[0].error_code,'TUTELA_UNION_PENDING');
              assert.equal(timeline[0].metadata.trace_id,scoped[0].metadata.trace_id);
              assert.equal(timeline[1],scoped[0]);
              assert.equal(timeline[1].metadata.persistencia_completa,true);
              assert.equal(timeline[1].records_inserted,0);
            }
            assert.deepEqual(stamps, mode === "same" ? [now] : []);
            if (mode === "same") {
              assert.equal(data.code, "DELTA_UNCHANGED");
              assert.equal(data.delta_revision, "0");
            }
          });
        }
      }
    } finally {
      globalThis.fetch = oldFetch;
      Deno.serve = oldServe;
      for (const [k, v] of before) {
        if (v === undefined) Deno.env.delete(k);
        else Deno.env.set(k, v);
      }
    }
  },
});

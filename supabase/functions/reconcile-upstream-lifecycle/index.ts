/**
 * reconcile-upstream-lifecycle — ITERATION 46 (E1/E2).
 *
 * Native source subscriptions are a projection of app eligibility; lifecycle
 * alone does not express a user suspension. A matter we believe is
 * eligible but which upstream has deactivated simply stops receiving data, with
 * no error anywhere — the worst possible failure mode.
 *
 * This runner records divergences and reconciles native source flags from the
 * canonical global app eligibility snapshot. It never changes app lifecycle or
 * data, and another eligible organization preserves the shared source route.
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.4";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { upstreamBaseUrl, upstreamHeaders } from "../_shared/upstreamEndpoints.ts";
import { globalProviderEligibility, anyEligibleProvider, providerEligibilityReceiptMatches } from "../_shared/globalProviderEligibility.ts";
import { requirePrivilegedCaller } from "../_shared/privilegedCaller.ts";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Legacy lifecycle-only helper, retained for callers; native repair uses the global RPC. */
const EXPECT_ACTIVE = new Set(["ACTIVE"]);

export function expectedActivo(lifecycleState: string | null | undefined): boolean {
  return EXPECT_ACTIVE.has((lifecycleState ?? "").toUpperCase());
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  // Inspection reads the global inventory through service credentials too.
  // Authenticate before either the read-only or repair path touches that data.
  const caller = await requirePrivilegedCaller(req, corsHeaders);
  if (!caller.ok) return caller.response!;

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  let body: { repair?: boolean; inspeccionar?: string[]; solo_radicados?: string[] } = {};
  try { body = await req.json(); } catch { /* report-only */ }
  const repair = body.repair === true;
  // Read-only inspection list: echoes the upstream flag for named radicados so
  // GCP's current state can be reported per matter without writing anywhere.
  const inspect = (body.inspeccionar ?? []).map((r) => String(r).replace(/\D/g, ""));
  // Repair allow-list. When present, ONLY these radicados may be re-enrolled;
  // every other divergence is still reported, never acted on.
  const soloRadicados = new Set(
    (body.solo_radicados ?? []).map((r) => String(r).replace(/\D/g, "")).filter(Boolean),
  );


  const base = upstreamBaseUrl("andromeda_read");
  let inventory: Array<Record<string, unknown>> = [];
  try {
    const res = await fetch(`${base}/radicados`, { headers: upstreamHeaders("andromeda_read") });
    if (!res.ok) {
      return json({ ok: false, error: "inventario_no_disponible", http_status: res.status }, 502);
    }
    const p = await res.json();
    inventory = (Array.isArray(p) ? p : (p?.radicados ?? p?.items ?? [])) as Array<Record<string, unknown>>;
  } catch (err) {
    return json({ ok: false, error: String(err) }, 502);
  }

  const upstreamByRadicado = new Map<string, boolean>();
  for (const r of inventory) {
    const rad = String(r.numero_radicacion ?? r.radicado ?? "").replace(/\D/g, "");
    // Only a BOOLEAN `activo` is an assertion. An inventory row that omits the
    // flag would otherwise be read as "deactivated upstream" and manufacture a
    // divergence for every matter — the exact false alarm this runner exists
    // to prevent.
    if (rad && typeof r.activo === "boolean") upstreamByRadicado.set(rad, r.activo);
  }

  const { data: items } = await supabase
    .from("work_items")
    .select("id, radicado, lifecycle_state, workflow_type,monitoring_enabled,scraping_enabled")
    .is("deleted_at", null)
    .not("radicado", "is", null);

  const seenRadicados = new Set<string>();
  const divergences: Array<Record<string, unknown>> = [];
  let repaired = 0;

  for (const wi of items ?? []) {
    const rad = String(wi.radicado ?? "").replace(/\D/g, "");
    // KK1 — only a canonical 23-digit radicado addresses anything upstream.
    if (!/^\d{23}$/.test(rad)) continue;
    if (seenRadicados.has(rad)) continue;
    seenRadicados.add(rad);
    const upstreamFlag = upstreamByRadicado.get(rad);
    // IU1 — the original blind spot. `/radicados` enumerates ENROLLED matters
    // only: a matter GCP has deactivated simply DISAPPEARS from the inventory.
    // Reading absence as "no assertion" therefore skipped precisely the class
    // we exist to catch (radicado 05607408900120260014900, 26 days dark, was
    // reported as 0 divergences). Absence is now an assertion of "not enrolled",
    // recorded under its own resolution class so it stays distinguishable from
    // an explicit activo=false.
    const ausenteDelInventario = upstreamFlag === undefined;
    const upstreamActivo = ausenteDelInventario ? false : upstreamFlag;

    let eligibility;
    try { eligibility = await globalProviderEligibility(supabase, rad); }
    catch {
      divergences.push({ work_item_id: wi.id, radicado: rad, resolution: "ELIGIBILITY_READ_FAILED" });
      continue; // No enable/disable assertion from an incomplete aggregate.
    }
    const expected = anyEligibleProvider(eligibility);
    const native = inventory.find((row) => String(row.numero_radicacion ?? row.radicado ?? "").replace(/\D/g, "") === rad);
    const nativeSources = { cpnu: native?.en_cpnu, publicaciones: native?.en_pp,
      samai: native?.en_samai, samai_estados: native?.en_samai_estados };
    const sourceFlagsMatch = Object.entries(eligibility.providers).every(([key, flag]) =>
      nativeSources[key as keyof typeof nativeSources] === flag || (!native && flag === false));
    if (expected === upstreamActivo && sourceFlagsMatch) continue;

    let resolution = ausenteDelInventario ? "AUSENTE_DEL_INVENTARIO_UPSTREAM" : "PENDIENTE";
    const repairAllowed = repair && (soloRadicados.size === 0 || soloRadicados.has(rad));
    if (repairAllowed) {
      // Native sources follow the trusted global eligibility snapshot only.
      try {
        const res = await fetch(`${base}/lifecycle`, {
          method: "POST",
          headers: { ...upstreamHeaders("andromeda_read"), "Content-Type": "application/json" },
          // Contract verified live (iter46): the endpoint rejects anything
          // without all four of these fields. KK2 — workflow_type is always
          // sent: upstream validates workflow only when it is present, so
          // omitting it skips the guard and defaults the matter to CGP.
          body: JSON.stringify({
            work_item_id: wi.id,
            radicado: rad,
            // Preserve the real lifecycle. Explicit eligibility controls
            // native sources; ACTIVE + scraping=false never becomes ARCHIVED.
            new_state: String(wi.lifecycle_state ?? "ACTIVE"),
            provider_eligibility: eligibility,
            actor: "SYSTEM",
            reason: "GLOBAL_PROVIDER_ELIGIBILITY_RECONCILIATION",
            workflow_type: String(wi.workflow_type ?? "").trim() || "INDETERMINADO",
            occurred_at: new Date().toISOString(),
          }),
        });
        const receipt = await res.json().catch(() => null);
        if (res.ok && providerEligibilityReceiptMatches(receipt, eligibility)) {
          resolution = expected ? "REENROLADO_UPSTREAM" : "FUENTES_DESHABILITADAS_UPSTREAM"; repaired++;
        } else if (res.ok) resolution = "PROVIDER_ELIGIBILITY_NOT_ACKNOWLEDGED";
        else resolution = `REENROLE_FALLIDO_${res.status}`;
      } catch { resolution = "REENROLE_INALCANZABLE"; }
    } else if (!expected && upstreamActivo) {
      // Report only; native flags are changed solely in explicit repair mode.
      resolution = "REVISION_MANUAL_UPSTREAM_ACTIVO";
    }



    const row = {
      work_item_id: wi.id,
      radicado: rad,
      local_lifecycle_state: wi.lifecycle_state,
      local_expected_activo: expected,
      upstream_activo: upstreamActivo,
      resolution,
      detected_at: new Date().toISOString(),
      resolved_at: ["REENROLADO_UPSTREAM", "FUENTES_DESHABILITADAS_UPSTREAM"].includes(resolution) ? new Date().toISOString() : null,
    };
    divergences.push({ ...row, ausente_del_inventario: ausenteDelInventario,
      expected_provider_eligibility: eligibility.providers, upstream_provider_eligibility: nativeSources });

    // One OPEN divergence per matter: clear then record (the partial unique
    // index makes ON CONFLICT unusable here).
    await supabase
      .from("upstream_lifecycle_divergences")
      .delete()
      .eq("work_item_id", wi.id)
      .is("resolved_at", null);
    await supabase.from("upstream_lifecycle_divergences").insert(row);
  }

  const inspeccion = inspect.map((rad) => ({
    radicado: rad,
    upstream_presente: upstreamByRadicado.has(rad),
    upstream_activo: upstreamByRadicado.get(rad) ?? null,
  }));

  return json({
    ok: !divergences.some((row) => ["ELIGIBILITY_READ_FAILED", "PROVIDER_ELIGIBILITY_NOT_ACKNOWLEDGED", "REENROLE_INALCANZABLE"].includes(String(row.resolution)) || String(row.resolution).startsWith("REENROLE_FALLIDO_")),
    inspeccion,
    inventario_upstream: upstreamByRadicado.size,
    inventario_sin_bandera: inventory.length - upstreamByRadicado.size,
    cartera_evaluada: items?.length ?? 0,
    divergencias: divergences.length,
    reenrolados: repaired,
    detalle: divergences,
  });
});

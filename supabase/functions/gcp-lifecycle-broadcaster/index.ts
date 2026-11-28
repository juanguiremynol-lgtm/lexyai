/**
 * gcp-lifecycle-broadcaster
 *
 * Consumes `public.gcp_lifecycle_outbox` (delivered_at IS NULL) in FIFO order,
 * POSTs each event to the GCP lifecycle webhook, and marks it delivered
 * on success. Failures increment `delivery_attempts` and record
 * `last_delivery_error`, leaving the row for a future run.
 *
 * Contract (POST body):
 *   {
 *     work_item_id, radicado, workflow_type,
 *     prev_state, new_state, reason,
 *     actor, actor_user_id, occurred_at, metadata
 *   }
 *
 * Env:
 *   GCP_LIFECYCLE_WEBHOOK_URL   — full URL to POST to
 *   GCP_LIFECYCLE_WEBHOOK_KEY   — API key sent in the `X-API-Key` header
 *                                 (accepts legacy GCP_LIFECYCLE_WEBHOOK_TOKEN as fallback)
 *
 * If GCP_LIFECYCLE_WEBHOOK_URL is not set, the run exits cleanly reporting
 * "no-op: webhook not configured". Outbox rows stay pending (no loss).
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import { globalProviderEligibility, providerEligibilityReceiptMatches } from "../_shared/globalProviderEligibility.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const BATCH_LIMIT = 50;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const webhookUrl = Deno.env.get("GCP_LIFECYCLE_WEBHOOK_URL");
  const webhookKey =
    Deno.env.get("GCP_LIFECYCLE_WEBHOOK_KEY") ??
    Deno.env.get("GCP_LIFECYCLE_WEBHOOK_TOKEN");

  const supabase = createClient(supabaseUrl, serviceKey);

  // ── P1.2 NO-OP EARLY EXIT ──
  // Head count first: an empty outbox ends the run with zero telemetry.
  const { count: outboxDepth, error: depthErr } = await supabase
    .from("gcp_lifecycle_outbox")
    .select("id", { count: "exact", head: true })
    .is("delivered_at", null);

  if (depthErr) {
    console.error("[gcp-lifecycle-broadcaster] depth check error:", depthErr);
    return new Response(
      JSON.stringify({ ok: false, error: depthErr.message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  if ((outboxDepth ?? 0) === 0) {
    return new Response(
      JSON.stringify({ ok: true, no_op: true, picked: 0, delivered: 0, failed: 0 }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  const { data: pending, error } = await supabase
    .from("gcp_lifecycle_outbox")
    .select(
      "id, work_item_id, radicado, workflow_type, prev_state, new_state, reason, actor, actor_user_id, occurred_at, metadata, delivery_attempts",
    )
    .is("delivered_at", null)
    // Order by (occurred_at, id) so events enqueued within the same
    // transaction (or the same microsecond) drain in insertion order.
    // Sequential id is the tiebreaker that guarantees FIFO semantics —
    // without it, sub-microsecond timestamp collisions can flip
    // DELETE/RESTORE pairs and leave GCP out of sync (bug: WI 018500).
    .order("occurred_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(BATCH_LIMIT);

  if (error) {
    console.error("[gcp-lifecycle-broadcaster] list error:", error);
    return new Response(
      JSON.stringify({ ok: false, error: error.message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  const total = pending?.length ?? 0;

  if (!webhookUrl) {
    console.warn(
      "[gcp-lifecycle-broadcaster] GCP_LIFECYCLE_WEBHOOK_URL not configured — retaining " +
        total + " pending events for future delivery.",
    );
    return new Response(
      JSON.stringify({
        ok: true,
        no_op: true,
        reason: "GCP_LIFECYCLE_WEBHOOK_URL not configured",
        pending: total,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  let delivered = 0;
  let failed = 0;
  let skipped_no_radicado = 0;
  let refused_malformed = 0;

  /** KK1(d) — a key GCP cannot address is never sent. */
  const canonicalKey = (raw: unknown): string | null => {
    const digits = String(raw ?? "").replace(/\D/g, "");
    return /^\d{23}$/.test(digits) ? digits : null;
  };

  for (const row of pending ?? []) {
    // Skip work items without radicado: GCP scraper never had a counterpart
    // to reconcile, so a POST would loop forever on legitimate 400 rejections.
    if (!row.radicado || String(row.radicado).trim() === "") {
      await supabase
        .from("gcp_lifecycle_outbox")
        .update({
          delivered_at: new Date().toISOString(),
          delivery_attempts: (row.delivery_attempts ?? 0) + 1,
          last_delivery_error: null,
          metadata: {
            ...(row.metadata ?? {}),
            skip_reason: "NO_RADICADO_NO_GCP_COUNTERPART",
          },
        })
        .eq("id", row.id);
      skipped_no_radicado++;
      continue;
    }

    // KK1(d)/KK2(a) — refuse rather than emit something silently ignored.
    const key = canonicalKey(row.radicado);
    const workflowType = String(row.workflow_type ?? "").trim();
    if (!key || !workflowType) {
      refused_malformed++;
      const why = !key
        ? `CLAVE_NO_CANONICA: '${row.radicado}' no es un radicado de 23 dígitos`
        : "WORKFLOW_TYPE_AUSENTE: /lifecycle omitiría su guarda de workflow";
      console.error(`[gcp-lifecycle-broadcaster] refused id=${row.id}: ${why}`);
      await supabase
        .from("gcp_lifecycle_outbox")
        .update({
          delivery_attempts: (row.delivery_attempts ?? 0) + 1,
          last_delivery_error: why,
        })
        .eq("id", row.id);
      continue;
    }


    const body = {
      work_item_id: row.work_item_id,
      radicado: key,
      workflow_type: workflowType,

      prev_state: row.prev_state,
      new_state: row.new_state,
      reason: row.reason,
      actor: row.actor,
      actor_user_id: row.actor_user_id,
      occurred_at: row.occurred_at,
      metadata: row.metadata ?? {},
    };

    try {
      // Evaluate the current global key, rather than a possibly stale outbox
      // row or only this organization. Failure retains the outbox for retry.
      const provider_eligibility = await globalProviderEligibility(supabase, key);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (webhookKey) {
        headers["X-API-Key"] = webhookKey;
      }
      const resp = await fetch(webhookUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, provider_eligibility }),
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`);
      }

      const receipt = await resp.json().catch(() => null);
      if (!providerEligibilityReceiptMatches(receipt, provider_eligibility)) {
        throw new Error("PROVIDER_ELIGIBILITY_NOT_ACKNOWLEDGED");
      }
      await supabase
        .from("gcp_lifecycle_outbox")
        .update({
          delivered_at: new Date().toISOString(),
          delivery_attempts: (row.delivery_attempts ?? 0) + 1,
          last_delivery_error: null,
        })
        .eq("id", row.id);
      delivered++;
    } catch (err) {
      failed++;
      await supabase
        .from("gcp_lifecycle_outbox")
        .update({
          delivery_attempts: (row.delivery_attempts ?? 0) + 1,
          last_delivery_error: String((err as Error)?.message ?? err).slice(0, 500),
        })
        .eq("id", row.id);
      console.warn(`[gcp-lifecycle-broadcaster] delivery failed id=${row.id}:`, err);
    }
  }

  return new Response(
    JSON.stringify({
      ok: failed === 0 && refused_malformed === 0,
      picked: total,
      delivered,
      failed,
      skipped_no_radicado,
      refused_malformed,
    }),

    { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
  );
});
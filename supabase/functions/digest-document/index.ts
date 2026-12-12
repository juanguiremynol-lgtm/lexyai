/**
 * digest-document — token-gated download link carried by the daily digest.
 *
 * HH3(b) — mechanism, expiry, authentication:
 *   • The email carries `?t=<48 hex chars>` (192 bits of entropy). The token is
 *     minted per document, per recipient, and stored in `digest_document_tokens`
 *     with an explicit expiry (30 days). Nothing about the document is in the URL.
 *   • The recipient does NOT need to be signed in — a mail client cannot carry a
 *     Supabase session, and a link that demands a login is a link he cannot open.
 *     The token is the credential; it is single-document scoped and revocable by
 *     deleting the row.
 *   • The signed storage URL it redirects to lives 10 minutes and is minted at
 *     click time, so the short-lived artefact never ages inside the mailbox.
 *
 * BINDING PRINCIPLE: the token is re-validated against `v_monitored_work_items`
 * on every click. If the matter was deleted, paused or archived after the mail
 * was sent, the link stops working — a deleted matter appears in nothing,
 * including in links already delivered.
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import { documentStatusPage } from "./status.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BUCKET = "estado-attachments";

function resolveGcpAuth(rawUrl: string): string | null {
  let host = "";
  try { host = new URL(rawUrl).host.toLowerCase(); } catch { return null; }
  if (/^publicaciones-procesales-api-[a-z0-9.-]+\.run\.app$/i.test(host)) {
    return Deno.env.get("PUBLICACIONES_X_API_KEY") || Deno.env.get("EXTERNAL_X_API_KEY") || null;
  }
  if (/^samai-estados-api-[a-z0-9.-]+\.run\.app$/i.test(host)) {
    return Deno.env.get("SAMAI_ESTADOS_API_KEY") || null;
  }
  return null;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const token = url.searchParams.get("t");
  if (!token || !/^[a-f0-9]{16,96}$/.test(token)) {
    return documentStatusPage("invalid", 400, url.hostname);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_KEY);

  const { data: row } = await admin
    .from("digest_document_tokens")
    .select("id, work_item_id, kind, publicacion_id, act_id, doc_url, doc_label, expires_at")
    .eq("token", token)
    .maybeSingle();

  if (!row) return documentStatusPage("unknown", 404, url.hostname);
  if (new Date(row.expires_at) < new Date()) {
    return documentStatusPage("expired", 410, url.hostname);
  }

  // Re-validate against the canonical monitored view on every click.
  const { data: stillMonitored } = await admin
    .from("v_monitored_work_items")
    .select("id")
    .eq("id", row.work_item_id)
    .maybeSingle();
  if (!stillMonitored) {
    return documentStatusPage("unavailable", 404, url.hostname);
  }

  try {
    await admin.rpc("bump_digest_token_usage", { p_token_id: row.id });
  } catch (_e) { /* usage telemetry must never block a download */ }


  // ── ACTUACIÓN documents: provider-authoritative URL captured at send time. ──
  if (row.kind === "ACTUACION") {
    if (!row.doc_url) return documentStatusPage("actMissing", 404, url.hostname);
    const apiKey = resolveGcpAuth(row.doc_url);
    if (!apiKey) return Response.redirect(row.doc_url, 302);
    const upstream = await fetch(row.doc_url, { headers: { "X-API-Key": apiKey, Accept: "application/pdf, */*" } });
    if (!upstream.ok) return documentStatusPage("upstream", 502, url.hostname);
    return new Response(await upstream.arrayBuffer(), {
      headers: {
        "Content-Type": upstream.headers.get("content-type") ?? "application/pdf",
        "Content-Disposition": `inline; filename="${(row.doc_label ?? "documento").replace(/[^\w.\-]/g, "_")}.pdf"`,
      },
    });
  }

  // ── ESTADO documents: private bucket, signed at click time (10 minutes). ──
  const { data: pub } = await admin
    .from("work_item_publicaciones")
    .select("id, pdf_url, pdf_storage_path, raw_data")
    .eq("id", row.publicacion_id!)
    .maybeSingle();
  if (!pub) return documentStatusPage("publicationMissing", 404, url.hostname);

  let storagePath: string | null =
    typeof pub.pdf_storage_path === "string" && pub.pdf_storage_path.trim() ? pub.pdf_storage_path : null;
  let retentionExpired = false;
  if (!storagePath) {
    const { data: rows } = await admin
      .from("estado_attachment_queue")
      .select("storage_path, status, last_error, downloaded_at")
      .eq("publicacion_id", pub.id)
      .order("downloaded_at", { ascending: false, nullsFirst: false })
      .limit(5);
    storagePath =
      (rows ?? []).find((r: any) => r.status === "downloaded" && r.storage_path)?.storage_path ?? null;
    // LS4(b) — "no tenemos la copia" y "el proveedor ya no la conserva" son
    // hechos distintos. El segundo se dice con su nombre.
    retentionExpired = (rows ?? []).some(
      (r: any) => r.status === "skipped" && r.last_error === "SOURCE_RETENTION_EXPIRED",
    );
  }

  if (!storagePath && retentionExpired) {
    return documentStatusPage("retentionExpired", 410, url.hostname);
  }

  if (storagePath) {
    const { data: signed } = await admin.storage.from(BUCKET).createSignedUrl(storagePath, 600);
    if (signed?.signedUrl) return Response.redirect(signed.signedUrl, 302);
  }

  // Fallback: fetch through the credentialed provider proxy.
  const raw = (pub.raw_data ?? {}) as Record<string, unknown>;
  const remote = [pub.pdf_url, raw.pdf_url, raw.pdf_individual_url]
    .find((v) => typeof v === "string" && /^https?:\/\//i.test(v)) as string | undefined;
  if (!remote) return documentStatusPage("attachmentMissing", 404, url.hostname);

  const apiKey = resolveGcpAuth(remote);
  if (!apiKey) return Response.redirect(remote, 302);
  const upstream = await fetch(remote, { headers: { "X-API-Key": apiKey, Accept: "application/pdf, */*" } });
  if (!upstream.ok) return documentStatusPage("upstream", 502, url.hostname);
  return new Response(await upstream.arrayBuffer(), {
    headers: { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="estado.pdf"' },
  });
});

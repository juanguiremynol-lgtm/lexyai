import assert from "node:assert/strict";
import { documentStatusPage } from "./status.ts";

const cases = [
  ["invalid", 400, "no es válido"],
  ["unknown", 404, "No se encontró el enlace"],
  ["expired", 410, "venció"],
  ["unavailable", 404, "Descarga no disponible"],
  ["actMissing", 404, "La actuación"],
  ["publicationMissing", 404, "No se encontró la publicación"],
  ["attachmentMissing", 404, "para esta publicación"],
  ["upstream", 502, "más tarde"],
  ["retentionExpired", 410, "ya no conserva la copia"],
] as const;

for (const [reason, status, clue] of cases) {
  Deno.test(`Document page: ${reason}`, async () => {
    const response = documentStatusPage(reason, status, "documentos.andromeda.legal");
    assert.equal(response.status, status);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const html = await response.text();
    assert(html.includes(clue));
    assert(html.includes('<meta name="viewport"'));
    assert(html.includes('<meta name="referrer" content="no-referrer">'));
    assert.equal(html.match(/<a\s/g)?.length, 1);
    assert(html.includes('href="https://andromeda.legal/app" rel="noreferrer"'));
    assert.match(html, /<img [^>]+andromeda-simbolo-v2\.png"[^>]*referrerpolicy="no-referrer"/);
    assert.doesNotMatch(html, /[?&]t=|sigue disponible|<script|<form/i);
  });
  Deno.test(`Readable text on the default Supabase host: ${reason}`, async () => {
    const response = documentStatusPage(reason, status, "qvuukbqcvlnvmcvcruji.supabase.co");
    assert.equal(response.status, status);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const body = await response.text();
    assert(body.includes(clue));
    assert(body.includes("https://andromeda.legal/app"));
    assert.doesNotMatch(body, /[<>]|[?&]t=|sigue disponible|supabase/i);
  });
}

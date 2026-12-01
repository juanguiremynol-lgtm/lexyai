// Generate a rollback-only integration test using the actual (private) Read API
// response saved for the two October articles. No fixture includes personal data.
import { readFileSync } from "node:fs";
import { explodeProviderPublicaciones, toCanonicalPubRow } from "../functions/_shared/canonicalPublicacionMapper.ts";

const docket = "05001400300220190003700";
const workItem = "d4b65a08-a169-4428-a831-9bc57740bf6a";
const organization = "a0000000-0000-0000-0000-000000000001";
const native = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (!Array.isArray(native) || native.length !== 2 ||
    native.some(row => row.paquete?.radicado !== docket) ||
    native.map(row => row.estado?.article_id).sort().join(",") !== "276130835,276257879") {
  throw new Error("Expected exactly the two separately identified original records for this work item");
}
const rows = explodeProviderPublicaciones(native).map(unit => toCanonicalPubRow(unit, {
  work_item_id: workItem, organization_id: organization, source_radicado: docket, source: "publicaciones",
}));
if (rows.length !== 4 || new Set(rows.map(row => row.hash_fingerprint)).size !== 2) {
  throw new Error("Native role or identity changed");
}
const fixtures = rows.map(row => ({ row, expected: "SKIPPED_DUPLICATE" }));
const invalid = [
  raw => { raw.gcs_url_pdf_actuacion += "changed-hash"; },
  raw => { raw.paquete.radicado = "00000000000000000000000"; },
  raw => { raw.documentos_pdf[0].pdf_url += "changed-file"; },
  raw => { raw.estado.fecha_fijacion_impresa = "2026-10-25"; },
];
for (const [index, damage] of invalid.entries()) {
  const row = structuredClone(rows[index]);
  damage(row.raw_data.raw_data);
  fixtures.push({ row, expected: "REJECTED_TRIGGER" });
}
const load = path => readFileSync(new URL(path, import.meta.url), "utf8");
const migration = load("../migrations/20261201042500_pp_preserve_reviewed_article_files.sql");
const operation = load("../release/pp_reviewed_juzgado_2_october_2026.sql");
const literal = JSON.stringify(fixtures);
if (literal.includes("$pp_fixtures$")) throw new Error("Unexpected SQL delimiter in the provider response");
console.log(`BEGIN;
${migration}
${operation}
${operation}
DO $test$
DECLARE f jsonb; result jsonb;
BEGIN
  FOR f IN SELECT value FROM jsonb_array_elements($pp_fixtures$${literal}$pp_fixtures$::jsonb) LOOP
    result := public.rpc_upsert_work_item_publicaciones(f->'row');
    IF (result#>>'{outcomes,0,bucket}') IS DISTINCT FROM (f->>'expected') THEN
      RAISE EXCEPTION 'Unexpected admission outcome %', result->'errors';
    END IF;
    IF f->>'expected'='SKIPPED_DUPLICATE' AND NOT EXISTS (SELECT FROM public.work_item_publicaciones p
      WHERE p.id=(result->>'persisted_publicacion_id')::uuid AND p.hash_fingerprint=f#>>'{row,hash_fingerprint}'
        AND p.raw_data->'pp_reviewed_article_files'=p.provenance->'pp_reviewed_article_files') THEN
      RAISE EXCEPTION 'Reviewed metadata or role identity lost'; END IF;
  END LOOP;
  IF (SELECT count(*) FROM public.work_item_publicaciones p WHERE p.work_item_id='${workItem}'
    AND p.provenance ? 'pp_reviewed_article_files' AND p.published_at::date='2026-10-27' AND p.fecha_fijacion::date='2026-10-27'
    AND p.fecha_providencia::date='2026-10-23' AND NOT p.is_archived) <> 2
    OR (SELECT count(*) FROM public.estado_attachment_queue q JOIN public.work_item_publicaciones p ON q.publicacion_id=p.id
      WHERE p.work_item_id='${workItem}' AND p.provenance ? 'pp_reviewed_article_files'
        AND q.remote_url=p.pdf_url) <> 2 THEN RAISE EXCEPTION 'Incorrect retained inventory'; END IF;
END $test$;
SELECT 4 AS accepted_replays, 4 AS rejected_changes, 2 AS reviewed_publications, 2 AS original_files;
ROLLBACK;`);

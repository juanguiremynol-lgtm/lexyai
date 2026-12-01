import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { documentosEnrichmentPatch, mergeActDocumentos, normalizeActDocumentos } from "./actDocumentos.ts";

Deno.test("a verified stored alias stays within its native attachment on replay", () => {
  const radicado = '0'.repeat(23), sha = 'a'.repeat(64);
  const legacy = { nombre: '001_copia', origen: 'backfill_2026-09-05_por_radicado_indice', objeto_creado_en: '2026-08-01', bytes: 12, metadata_variants: [{ previous: true }] };
  const canonical = { descripcion: '001 copia', radicado, indice_actuacion: '00067', sha256: sha,
    tokenDocumento: 'x,' + btoa(JSON.stringify({ r: radicado, h: sha })) + ',y',
    alias_cache_samai: { radicado, indice: '67', bytes: 12, sha256: sha, descriptor: legacy } };
  const result = mergeActDocumentos([{ ...legacy, __samai_stored_slots: ['r:0'] }], [{ ...canonical, __samai_stored_slots: ['c:0'] }]);
  assertEquals(result?.length, 1);
  assertEquals(result?.[0].alias_cache_samai, canonical.alias_cache_samai);
  assertEquals(result?.[0].__samai_stored_slots, ['r:0', 'c:0']);
  assertEquals(mergeActDocumentos([canonical], [legacy])?.length, 1);
  assertEquals(mergeActDocumentos([canonical], [{ ...legacy, metadata_variants: undefined }])?.length, 1);
  for (const different of [{ ...legacy, bytes: 13 }, { ...legacy, origen: 'other' },
    { ...legacy, metadata_variants: [{ previous: true }, { new: true }] }, { ...legacy, url: 'different' }]) {
    assertEquals(mergeActDocumentos([canonical], [different])?.length, 2);
  }
  assertEquals(mergeActDocumentos([{ ...canonical, indice_actuacion: '68' }], [legacy])?.length, 2);
  assertEquals(mergeActDocumentos([{ ...canonical, sha256: 'b'.repeat(64) }], [legacy])?.length, 2);
});

function historicalSamaiAttachments() {
  const radicado = '05001233300020240115300', sha256 = 'bd'.repeat(32);
  const prefix = `https://storage.googleapis.com/andromeda-samai-documentos-2026/samai/${radicado}/`;
  const historical = (nombre: string) => ({
    nombre, gcs_url: prefix + nombre, bytes: 17061, objeto_creado_en: '2026-08-01T07:00:00Z',
    origen: 'backfill_2026-09-05_por_radicado_indice', metadata_variants: [{ ruta: nombre }],
  });
  const legacy = normalizeActDocumentos([historical('001_copia.pdf'), historical('001_copia_2.pdf')])!;
  const proofs = legacy.map(descriptor => ({
    radicado, indice: '67', sha256, bytes: 17061, descriptor, url_objeto: descriptor.gcs_url,
  }));
  const token = (d: string) => 'x,' + btoa(JSON.stringify({ r: radicado, h: sha256, d })) + ',y';
  const [canonical, independent] = normalizeActDocumentos([
    { radicado, indice_actuacion: '00067', descripcion: '001 copia', sha256,
      tokenDocumento: token('a'), gcs_url: legacy[0].gcs_url, aliases_cache_samai: proofs },
    { radicado, indice_actuacion: '00067', descripcion: '001 copia', sha256,
      tokenDocumento: token('b'), gcs_url: legacy[0].gcs_url },
  ])!;
  return { legacy, proofs, canonical, independent };
}

Deno.test("two independently certified SAMAI cache copies replay in any order without losing native grants or stored slots", () => {
  const { legacy, proofs, canonical, independent } = historicalSamaiAttachments();
  const first = { ...legacy[0], __samai_stored_slots: ['r:0'] };
  const second = { ...legacy[1], __samai_stored_slots: ['r:1'] };
  const owner = { ...canonical, __samai_stored_slots: ['c:0'] };
  for (const order of [[first, second, owner], [owner, second, first], [second, owner, first]]) {
    const rows = mergeActDocumentos(order, [independent])!;
    assertEquals(rows.length, 2);
    assertEquals(rows[0].aliases_cache_samai, proofs);
    assertEquals(rows[0].__samai_stored_slots, order.flatMap(row => row.__samai_stored_slots));
    assertEquals(rows[1].tokenDocumento, independent.tokenDocumento);
    assertEquals(mergeActDocumentos(rows, legacy), rows);
    assertEquals(documentosEnrichmentPatch(rows, null, legacy, null), null);
  }
  const mixed = { ...canonical, alias_cache_samai: proofs[0], aliases_cache_samai: [proofs[1]] };
  assertEquals(mergeActDocumentos(legacy, [mixed]), [mixed]);
});

Deno.test("SAMAI cache proofs do not combine fragments, discard changed history, or equate documents just by URL or bytes", () => {
  const { legacy, proofs, canonical, independent } = historicalSamaiAttachments();
  const [a, b] = proofs;
  for (const bad of [null, {}, [], 'invalid', { ...a, sha256: 'ab'.repeat(32) }, { ...a, indice: '68' },
    { ...a, radicado: '0'.repeat(23) }, { ...a, bytes: b.bytes + 1 }, { ...a, url_objeto: b.url_objeto },
    { ...a, url_objeto: undefined }, { ...a, descriptor: b.descriptor }]) {
    const owner = { ...canonical, aliases_cache_samai: [bad, b] };
    // The valid second proof cannot supply missing evidence for the first.
    const rows = mergeActDocumentos([owner], legacy)!;
    assertEquals(rows.length, 2);
    assertEquals(rows[1], legacy[0]);
  }
  for (const different of [{ ...legacy[0], objeto_creado_en: '2026-08-02' }, { ...legacy[0], bytes: 1 },
    { ...legacy[0], metadata_variants: [{ ruta: 'otra' }] }, { ...legacy[0], nombre: 'otro' }, { ...legacy[0], origen: 'otro' }]) {
    assertEquals(mergeActDocumentos([canonical], [different]), [canonical, different]);
  }
  const projected = { ...legacy[0], metadata_variants: undefined };
  assertEquals(mergeActDocumentos([canonical], [projected]), [canonical]);
  const competing = { ...independent, aliases_cache_samai: proofs };
  assertEquals(mergeActDocumentos([canonical, competing], [legacy[0]]), [canonical, competing, legacy[0]]);
  const foreignUrl = a.url_objeto!.replace(a.radicado, '0'.repeat(23));
  const foreign = { ...legacy[0], gcs_url: foreignUrl };
  const misplaced = { ...canonical, aliases_cache_samai: [{ ...a, descriptor: foreign, url_objeto: foreignUrl }] };
  assertEquals(mergeActDocumentos([misplaced], [foreign]), [misplaced, foreign]);
});

Deno.test("documents: preserve a linkless descriptor and provider metadata", () => {
  const docs = normalizeActDocumentos([{ tokenDocumento: "token-1", nombre: "anexo.pdf", estado: "CLASIFICADA", consulta: { status: "restricted" } }]);
  assertEquals(docs?.[0].id, "token-1");
  assertEquals(docs?.[0].consulta, { status: "restricted" });
  assertEquals(docs?.[0].disponible, false);
});

Deno.test("documents: additive enrichment retains both documents and original URLs", () => {
  const prior = [{ id: "A", url: "https://source.example/a", foo: "kept" }, { id: "B", url: "https://source.example/b" }];
  const patch = documentosEnrichmentPatch(prior, null, [{ id: "A", gcs_url: "https://storage.googleapis.com/test/a.pdf", sha256: "hash", size: 1200 }], null);
  assertEquals(patch?.documentos.length, 2);
  assertEquals(patch?.documentos[0].foo, "kept");
  assertEquals(patch?.documentos[0].url, "https://source.example/a");
  assertEquals(patch?.documentos[0].gcs_url, "https://storage.googleapis.com/test/a.pdf");
});

Deno.test("documents: filename alone cannot merge two documents or identify a later link", () => {
  const docs = normalizeActDocumentos([{ nombre: "anexo.pdf" }, { nombre: "anexo.pdf", url: "https://source.example/one" }, { nombre: "anexo.pdf", url: "https://source.example/two" }]);
  assertEquals(docs?.length, 3);
});

Deno.test("documents: conflicting provider identities stay distinct even with a shared URL", () => {
  const docs = normalizeActDocumentos([{ id: "A", url: "https://source.example/shared" }, { id: "B", url: "https://source.example/shared" }]);
  assertEquals(docs?.length, 2);
});

Deno.test("documents: failed CPNU download keeps its source link without claiming availability", () => {
  const docs = normalizeActDocumentos([{ id: '4033646621', url: 'https://consultaprocesos.ramajudicial.gov.co:448/api/v2/Descarga/Documento/4033646621', estado: 'FALLIDO', error: 'HTTP 500', disponible: true }]);
  assertEquals(docs?.[0].disponible, false);
  assertEquals(docs?.[0].estado, 'FALLIDO');
});

Deno.test("documents: merging repeated failed descriptors cannot promote a retained URL", () => {
  const doc = { id: 'X', url: 'https://source.example/failing.pdf', estado: 'FALLIDO', disponible: false };
  const merged = mergeActDocumentos([doc], [{ ...doc, error: 'HTTP 500', disponible: true }]);
  assertEquals(merged?.length, 1);
  assertEquals(merged?.[0].disponible, false);
});

Deno.test("documents: dated readable stored copy survives a failed retry of its original URL", () => {
  const g = 'https://storage.googleapis.com/andromeda-cpnu-documentos-2026/a.pdf';
  const stored = { id: 'A', url: g, gcs_url: g, estado: 'FALLIDO', descarga_estado: 'descargado_y_leido', descarga_observado_en: '2026-10-20T10:00:00Z',
    pdf_verificacion: { paginas: 2, paginas_leidas: 2, bytes: 2048, sha256: 'a'.repeat(64) }, disponible: true };
  const retry = { id: 'A', url: 'https://source.example/a.pdf', estado: 'FALLIDO', descarga_estado: 'no_verificada', descarga_observado_en: '2026-10-20T11:00:00Z', disponible: false };
  const merged = mergeActDocumentos([stored], [retry]);
  assertEquals(merged?.[0].gcs_url, g);
  assertEquals(merged?.[0].disponible, true);
});

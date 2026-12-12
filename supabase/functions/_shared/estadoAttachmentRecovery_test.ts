import { publicPpDocumentCorrespondence, recoverEstadoAttachment, type EstadoRecoveryPorts } from './estadoAttachmentRecovery.ts';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';

const bytes = new TextEncoder().encode('fixture processed sheet');
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const sha = hash(bytes), rad = '05001000000020260000000';
const path = rad + '/tabla_estados/' + sha + '.pdf';
const proxy = (name: string) => 'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' +
  btoa(name).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const bucket = 'https://storage.googleapis.com/andromeda-pp-documentos-2026/';
const url = proxy(path);

function fixture() {
  const proof = { causa:'PLANILLA_IDENTIDAD_IMPRESA_VERIFICADA', article_id:'123', numero_publicacion:'0115',
    numero_documento:'115', fecha_documento:'2026-07-22', fecha_estado_declarada:'2026-07-22',
    despacho_consultado:rad.slice(0,12), source_document_identity_sha256:'8'.repeat(64) };
  const layer = { fuente:'tabla_estado', gcs_url_tabla:bucket + path, sha256_tabla:sha,
    estado:{ article_id:'123', numero:'115', fecha_fijacion_impresa:'2026-07-22',
      despacho_consultado:rad.slice(0,12), identidad_planilla:{...proof} },
    documento_atribucion:{radicado:rad, identidad_planilla:{...proof}},
    documentos_pdf:[{tipo:'auto', pdf_url:'https://example.invalid/auto'}, {tipo:'estado', pdf_url:url}] };
  const pub = { source:'publicaciones', source_radicado:rad, pdf_url:url,
    raw_data:{tipo:'Estado Electrónico', key:'estado:123:115:fixture', article_id:'123',
      estado_numero:'115', pdf_url:url, raw_data:layer} };
  const row = {id:'q', publicacion_id:'p', filename:null, remote_url:url, attempt_count:2,
    max_attempts:5, storage_path:'p/q/' + sha + '.pdf', last_error:'document_correspondence_unverified'};
  return {pub, layer, row};
}

async function run(data: ReturnType<typeof fixture>, stored: Uint8Array | null, origin = bytes) {
  const writes: any[] = [], available: boolean[] = [];
  let requests = 0, uploads = 0;
  const ports: EstadoRecoveryPorts = {
    publication:async () => data.pub,
    readStored:async () => stored,
    fetchOrigin:async () => { requests++; return origin; },
    inspect:async input => ({sha256:hash(input), bytes:input.length, pages:1, pagesRead:1, textSha256:'test', method:'mock'}),
    upload:async (_path, input) => { uploads++; stored = input; },
    saveQueue:async patch => { writes.push(patch); },
    setPrimaryAvailability:async ok => { available.push(ok); },
  };
  const result = await recoverEstadoAttachment(data.row, ports);
  return {result, uploads, requests, available, last:writes.at(-1)};
}

Deno.test('verified printed sheet reuses exact stored copy without another fetch or upload', async () => {
  const data = fixture();
  const h = await run(data, bytes);
  assert.equal(h.requests, 0);
  assert.equal(h.uploads, 0);
  assert.deepEqual(h.available, [true]);
  assert.equal(h.last.status, 'downloaded');
  assert.equal(h.last.validation_evidence.correspondence.method, 'source_declared_sha256');
  assert.equal(h.last.validation_evidence.correspondence.identity_check, 'pp_printed_sheet_copy');
  assert.equal(h.last.validation_evidence.correspondence.digest_field, 'sha256_tabla');
  assert.equal(h.last.validation_evidence.correspondence.expected_sha256,h.last.validation_evidence.reading.sha256);
  assert.equal(h.last.validation_evidence.correspondence.expected_sha256, sha);
  assert.equal(h.last.validation_evidence.download_source, 'storage_revalidated');
});

Deno.test('different bytes fail, corrected origin may repair an invalid retained copy', async () => {
  const wrong = new Uint8Array([4, 5, 6]);
  const bad = await run(fixture(), wrong, wrong);
  assert.equal(bad.result.error, 'source_document_hash_mismatch');
  assert.equal(bad.uploads, 0);
  assert(!bad.available.includes(true));
  const repaired = await run(fixture(), wrong);
  assert.equal(repaired.requests, 1);
  assert.equal(repaired.uploads, 1);
  assert.equal(repaired.last.status, 'downloaded');
});

Deno.test('contradictory identity blocks the sheet even when the generic hash matches', async () => {
  for (const change of [
    ({pub}: any) => pub.source_radicado = '0'.repeat(23),
    ({pub}: any) => pub.pdf_url += 'broken',
    ({pub}: any) => pub.raw_data.tipo = 'Providencia',
    ({pub}: any) => pub.raw_data.article_id = '345',
    ({layer}: any) => layer.gcs_url_tabla += 'broken',
    ({layer}: any) => layer.sha256_tabla = 'f'.repeat(64),
    ({layer}: any) => layer.documentos_pdf[1].tipo = 'auto',
    ({layer}: any) => layer.documentos_pdf[1].hash_documento = '1'.repeat(64),
    ({layer}: any) => layer.documentos_pdf.push(layer.documentos_pdf[1]),
    ({layer}: any) => layer.estado.identidad_planilla.numero_documento = '114',
    ({layer}: any) => layer.documento_atribucion.identidad_planilla.fecha_documento = '2026-07-21',
    ({layer}: any) => layer.documento_atribucion.radicado = '2'.repeat(23),
  ]) {
    const data = fixture();
    Object.assign(data.pub.raw_data, {hash_documento:sha});
    change(data);
    assert.equal(publicPpDocumentCorrespondence(data.pub, url), null);
    const h = await run(data, bytes);
    assert.equal(h.result.error, 'document_correspondence_unverified');
    assert(!h.available.includes(true));
    assert.equal(h.requests, 0);
  }
});

Deno.test('processed hash never applies to raw planilla or a different proxy', () => {
  const {pub, layer} = fixture();
  assert.equal(publicPpDocumentCorrespondence(pub, url.replace('us-central1', 'us-west1')), null);
  const original = rad + '/raw/estados/planilla.pdf';
  pub.pdf_url = pub.raw_data.pdf_url = layer.documentos_pdf[1].pdf_url = proxy(original);
  Object.assign(layer, {gcs_url_pdf_estado:bucket + original});
  const proof = publicPpDocumentCorrespondence(pub, pub.pdf_url);
  assert.equal(proof?.method, 'public_source_document_path');
  assert.equal(proof?.expected_sha256, undefined);
});

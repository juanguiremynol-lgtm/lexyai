import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ppArchivePacket } from './ppArchivePacket.ts';
import { explodeProviderPublicaciones, toCanonicalPubRow } from './canonicalPublicacionMapper.ts';
import { conflictingPPNativeRows, ppPublicationAttributionConflict } from './ppExplicitPublicationDates.ts';
import { publicationDownloadUrls } from './samaiEstadosIngestion.ts';
import { declaredEstadoDocumentHash, publicPpDocumentCorrespondence } from './estadoAttachmentRecovery.ts';
import { storedArchivePartial } from './ppDurableContract.ts';

const radicado = '05001318909920250012300';
const article = '777777';
const bucket = 'https://storage.googleapis.com/andromeda-pp-documentos-2026';
const provider = 'https://publicaciones-procesales-api-11974381924.us-central1.run.app';
const origin = 'https://publicacionesprocesales.ramajudicial.gov.co/c/document_library/get_file' +
  '?groupId=111&uuid=11111111-1111-4111-8111-111111111111';
const nativeSha = 'a'.repeat(64);
const originalURL = `${bucket}/${radicado}/raw/estados/${nativeSha}.pdf`;
const context = { work_item_id: 'fixture-case', organization_id: 'fixture-org', source_radicado: radicado };

function fixture(printed = '2026-11-30', number = '24') {
  const proof = {
    seleccion: 'ROLLING_ARCHIVE_CASE_PACKET', radicado, article_id: article,
    fecha_documento: printed, numero_documento: number, numero_publicacion: '037',
    fecha_publicacion_articulo: '2026-11-29', printed_court_identity: 'native:' + radicado.slice(0, 12),
    url_documento: origin, sha256_original: nativeSha, paginas_estado: [1], paginas_providencia: [3, 4, 5],
  };
  const document = (tipo: string, directory: string, hash: string, titulo: string, fecha: string, paginas_fuente: number[]) => {
    const key = `${radicado}/${directory}/${hash}.pdf`;
    return { gcs: `${bucket}/${key}`, descriptor: {
      tipo, titulo, fecha, pdf_url: provider + '/pdf/' + btoa(key).replace(/=+$/, ''),
      hash_documento: hash, copia_derivada: true, url_original: originalURL, paginas_fuente,
    } };
  };
  const state = document('estado', 'tabla_estados', 'b'.repeat(64), `Estado ${number} del ${printed}`, printed, [1]);
  const ruling = document('auto', 'autos', 'c'.repeat(64), 'Sentencia', '2026-11-27', [3, 4, 5]);
  return {
    fecha_providencia_impresa: '2026-11-27', gcs_url_tabla: state.gcs, gcs_url_auto: ruling.gcs,
    estado: { article_id: article, numero: number, fecha_publicacion_portal: null, fecha_fijacion_impresa: printed,
      despacho_consultado: radicado.slice(0, 12), identidad_planilla: { ...proof } },
    documento_atribucion: { radicado, identidad_planilla: proof,
      originales: [{ tipo: 'paquete_estado_providencias', url_original: originalURL, url_origen: origin,
        sha256_original: nativeSha, lectura_comprobada: true, paginas_renderizadas: 8 }],
      fila_estado: { metodo: 'celdas_identidad_completa', article_id: article, pagina: 1, tabla: 1, fila: 2,
        id_origen: `${article}:p1:t1:r2`, identidad_celda: radicado, fecha_celda: '27/11/2026' } },
    documentos_pdf: [state.descriptor, ruling.descriptor],
  };
}

Deno.test('PP archive creates two dated rows and queues only their role-specific verified copies', () => {
  const data = fixture();
  const units = explodeProviderPublicaciones({ actuaciones: [data] });
  assertEquals(units.length, 2);
  const state = toCanonicalPubRow(units[0], context);
  assertEquals(state.published_at, null);
  assertEquals(state.fecha_fijacion?.slice(0, 10), '2026-11-30');
  assertEquals(state.fecha_providencia?.slice(0, 10), '2026-11-27');
  for (const [index, unit] of units.entries()) {
    const row = toCanonicalPubRow(unit, context);
    const doc = data.documentos_pdf[index];
    assertEquals(publicationDownloadUrls(unit), [doc.pdf_url]);
    assertEquals(declaredEstadoDocumentHash(row, doc.pdf_url), doc.hash_documento);
    assertEquals(publicPpDocumentCorrespondence(row, doc.pdf_url)?.expected_sha256, doc.hash_documento);
    assertEquals(publicPpDocumentCorrespondence(row, data.documentos_pdf[1 - index].pdf_url), null);
  }
  assertEquals(ppPublicationAttributionConflict(units[0], radicado.slice(0, -2) + '02'), true);
});

Deno.test('contradictory or unbound pages cannot be recovered, and distinct verified sheets may share the same portal article', () => {
  const [unit] = explodeProviderPublicaciones({ actuaciones: [fixture()] });
  const row = toCanonicalPubRow(unit, context);
  const [different] = explodeProviderPublicaciones({ actuaciones: [fixture('2026-11-28', '23')] });
  const [same] = explodeProviderPublicaciones({ actuaciones: [fixture()] });
  const bad = fixture();
  bad.documentos_pdf[1].paginas_fuente = [3, 4, 6];
  assertEquals(ppArchivePacket(bad, radicado), null);
  assertEquals(conflictingPPNativeRows(row, [
    { ...toCanonicalPubRow(different, context), id: 'other-sheet' },
    { ...toCanonicalPubRow(same, context), id: 'same-sheet', hash_fingerprint: 'prior-fingerprint' },
    { ...row, id: 'legacy', hash_fingerprint: 'legacy-fingerprint', raw_data: { article_id: article } },
  ]), ['same-sheet', 'legacy']);
});

Deno.test('stored archive positives preserve incomplete coverage and must match the completed attempt window', () => {
  const runId = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';
  const window = { desde: '2026-11-29', hasta: '2026-11-30' };
  const observation = '2026-11-30T14:00:00Z';
  const attempt = { backend_run_id: runId, radicado, consulta_completa: false, estado: 'PARCIAL',
    intento_observado_en: observation, eventos_detectados: 1, persistencia_completa: true, checkpoint: window };
  const history = { ...attempt, ventana_solicitada: window, ultimo_trabajo: attempt,
    actuaciones: [fixture(), fixture('2026-11-28'), { estado: { article_id: article } }] };
  const result = storedArchivePartial(history, radicado);
  assertEquals(result?.accepted, 1);
  assertEquals(result?.body.consulta_completa, false);
  assertEquals(storedArchivePartial({ ...history, backend_run_id: 'other-run' }, radicado), null);
});

Deno.test('a closed daily read receives the two recovered copies without opening another extraction', async () => {
  const originalServe = Deno.serve;
  (Deno as unknown as { serve: unknown }).serve = () => ({ finished: Promise.resolve() });
  const { readStoredDailyPublicaciones } = await import('../sync-publicaciones-by-work-item/index.ts')
    .finally(() => { Deno.serve = originalServe; });
  const nativeDailyId = '11111111-1111-4111-8111-111111111111';
  const runId = '22222222-2222-4222-8222-222222222222';
  const now = Date.now();
  const day = new Date(now - 5 * 3600_000).toISOString().slice(0, 10);
  const from = new Date(Date.parse(day) - 14 * 86_400_000).toISOString().slice(0, 10);
  const checkpoint = { desde: '2026-11-29', hasta: '2026-11-30' };
  const latest = { backend_run_id: runId, radicado, tipo_cobertura: 'PUBLICA', consulta_completa: false,
    estado: 'PARCIAL', intento_observado_en: new Date(now - 1000).toISOString(),
    eventos_detectados: 1, persistencia_completa: true, checkpoint };
  const daily = { ...latest, backend_run_id: nativeDailyId, tipo_cobertura: 'RECIENTE',
    eventos_detectados: 0, motivo_parcial: 'EXTRACCION_DOCUMENTO_NO_VERIFICADA',
    checkpoint: { desde: from, hasta: day } };
  const snapshot = { ...latest, actuaciones: [fixture()], ultimo_trabajo: latest, run_status: 'LECTURA_PARCIAL',
    ventana_solicitada: checkpoint, plan_diario: { dia_bogota: day, publica: daily } };
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    return Promise.resolve(Response.json(url.endsWith('/runs/' + nativeDailyId) ? daily : snapshot));
  };
  try {
    const result = await readStoredDailyPublicaciones(radicado, 'https://pp.invalid', 'test-key', day);
    assertEquals(result.publicaciones.length, 2);
    assertEquals(result.readIncomplete, true);
    assertEquals(result.persistedPartial?.backendRunId, runId);
    assertEquals(requests, [`GET https://pp.invalid/historico/${radicado}`, `GET https://pp.invalid/runs/${nativeDailyId}`]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

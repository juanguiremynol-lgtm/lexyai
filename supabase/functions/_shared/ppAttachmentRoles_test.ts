import { deepStrictEqual as eq } from 'node:assert/strict';
import { explodeProviderPublicaciones } from './canonicalPublicacionMapper.ts';
import { publicationDownloadUrls } from './samaiEstadosIngestion.ts';

const radicado = '0'.repeat(21) + '01';
const asset = (key: string) => ({
  url: 'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/' +
    btoa(key).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
  source: 'https://storage.googleapis.com/andromeda-pp-documentos-2026/' + key,
});
const sheet = asset(radicado + '/raw/estados/sheet.pdf');
const order = asset(radicado + '/raw/actuaciones/42/order.pdf');
function raw() {
  return {
    estado: { article_id: '42', numero: '7' },
    documento_atribucion: { radicado },
    gcs_url_pdf_estado: sheet.source, gcs_url_pdf_actuacion: order.source,
    documentos_pdf: [
      { tipo: 'auto', pdf_url: order.url, titulo: 'Auto del estado' },
      { tipo: 'estado', pdf_url: sheet.url, titulo: 'Planilla' },
    ],
  };
}
function plan(units = explodeProviderPublicaciones([raw()]), rad = radicado) {
  return units.map((pub, index) => publicationDownloadUrls(pub, { units, index, radicado: rad }));
}

Deno.test('PP queues just the two matching primary roles and replay retains both keys', () => {
  const units = explodeProviderPublicaciones([raw()]);
  const before = structuredClone(units);
  const first = plan(units);
  eq(first.map(urls => urls.length), [1, 1]);
  eq(first, [[sheet.url], [order.url]]);
  eq(plan(units), first);
  eq(units, before);
});

Deno.test('PP keeps independent annexes and untyped descriptors', () => {
  const other = 'https://example.test/annex';
  const extra = 'https://example.test/extra';
  const item = raw();
  const units = explodeProviderPublicaciones([{ ...item, attachments: [{ url: other }],
    documentos_pdf: [...item.documentos_pdf, { pdf_url: extra }] }]);
  eq(plan(units), [[sheet.url, extra, other], [order.url, extra, other]]);
});

Deno.test('PP leaves orphaned, uncertain, other-source and other-instance routes untouched', () => {
  const units = explodeProviderPublicaciones([raw()]);
  const unchanged = (rows = units, rad = radicado) =>
    eq(plan(rows, rad), rows.map(pub => publicationDownloadUrls(pub)));
  unchanged([units[0]]);
  unchanged([units[1]]);
  unchanged([units[0], structuredClone(units[1])]);
  unchanged(units, '0'.repeat(23));
  unchanged([units[0], { ...units[1], article_id: '43' }]);
  unchanged(units.map(pub => ({ ...pub, _source_provider: 'samai_estados' })));
  const item = raw();
  unchanged(explodeProviderPublicaciones([{ ...item, gcs_url_pdf_actuacion: sheet.source }]));
  unchanged(explodeProviderPublicaciones([{ ...item, paquete: { radicado: '0'.repeat(23) } }]));
  unchanged(explodeProviderPublicaciones([{ ...item,
    documentos_pdf: [{ ...item.documentos_pdf[0], article_id: '43' }, item.documentos_pdf[1]] }]));
  unchanged(explodeProviderPublicaciones([{ ...item,
    documentos_pdf: [{ ...item.documentos_pdf[0], gcs_url: 'https://example.test/other' }, item.documentos_pdf[1]] }]));
  unchanged(explodeProviderPublicaciones([{ ...item,
    documentos_pdf: [...item.documentos_pdf, { tipo: 'auto', pdf_url: 'https://example.test/extra' }] }]));
});

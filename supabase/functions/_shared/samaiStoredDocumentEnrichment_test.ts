import { assertEquals, assertRejects } from 'https://deno.land/std@0.208.0/assert/mod.ts';
import { enrichStoredSamaiDocuments, StoredSamaiEnrichmentError } from './samaiStoredDocumentEnrichment.ts';
import { mergeActDocumentos } from './actDocumentos.ts';

const oldDoc = { id: 'synthetic-doc', url: 'https://example.invalid/source.pdf', descarga_observado_en: '2026-01-01T12:00:00Z', descarga_estado: 'pendiente', __samai_stored_slots: ['c:0'] };
const row = { id: 'synthetic-act', source: 'samai', hash_fingerprint: 'synthetic-fp', description: 'Auto - Índice: 1', raw_data: { origen_indice: '1', indice: '1', anotacion: 'Índice: 1', documentos: [{ ...oldDoc, __samai_stored_slots: ['r:0'] }] }, documentos: [oldDoc] };
const incoming = { anexos: 1, _stored_fingerprint: 'synthetic-fp', actuacion: 'Auto', anotacion: 'Índice: 1', indice: '1', fecha_actuacion: '2026-01-01', documentos: [{ id: 'synthetic-doc', url: 'https://example.invalid/source.pdf', descarga_observado_en: '2026-01-02T12:00:00Z', descarga_estado: 'fallido' }], documentos_observados_en: '2026-01-02T12:00:00Z', raw_data: { source_act_id: 'samai_actuaciones:1', source_row_version: '10', raw_inventory_ref: { stored_read_only: true } } };

Deno.test('stored document merge stays bounded and retains all opaque history slots', async () => {
  let merged = 0;
  const client = { from() { throw new Error('giant legacy read forbidden'); }, rpc(name: string, args: Record<string, unknown>) {
    if (name === 'read_samai_stored_act_documents') return Promise.resolve({ data: { row, version: '123' } });
    assertEquals(name, 'merge_samai_stored_act_documents');
    assertEquals(args._expected_version, '123');
    const docs = args._documentos as Record<string, unknown>[];
    assertEquals(docs.length, 1);
    assertEquals(new Set(docs[0].__samai_stored_slots as string[]), new Set(['c:0', 'r:0']));
    assertEquals(JSON.stringify(args).length < 10000, true);
    merged++;
    return Promise.resolve({ data: { id: row.id, hash_fingerprint: row.hash_fingerprint, documentos: null } });
  } };
  const result = await enrichStoredSamaiDocuments(client, 'synthetic-wi', row.id, incoming);
  assertEquals(result.id, row.id);
  assertEquals(merged, 1);
});

Deno.test('stored document CAS conflict re-reads, connection failure is uncertain and no silent legacy fallback', async () => {
  let reads = 0, writes = 0;
  const client = { rpc(name: string) {
    if (name.startsWith('read_')) { reads++; return Promise.resolve({ data: { row, version: String(reads) } }); }
    writes++;
    return Promise.resolve(writes === 1 ? { data: null } : { error: { code: 'HTTP504', message: 'connection lost' } });
  } };
  const error = await assertRejects(() => enrichStoredSamaiDocuments(client, 'synthetic-wi', row.id, incoming), StoredSamaiEnrichmentError);
  assertEquals(error.uncertain, true);
  assertEquals(reads, 2);
});

Deno.test('stored document recovery never hides a required text enrichment', async () => {
  const client = { rpc(name: string) {
    assertEquals(name, 'read_samai_stored_act_documents');
    return Promise.resolve({ data: { row, version: '123' } });
  } };
  await assertRejects(() => enrichStoredSamaiDocuments(client, 'synthetic-wi', row.id, { ...incoming, anotacion: 'Índice: 1, texto nuevo completo' }), StoredSamaiEnrichmentError, 'SEMANTIC_ENRICHMENT_REQUIRED');
});

Deno.test('opaque handles neither change evidence comparison nor duplicate observations', () => {
  const merged = mergeActDocumentos([oldDoc], [{ ...oldDoc, __samai_stored_slots: ['r:0'] }]);
  const plain = { ...oldDoc, __samai_stored_slots: undefined };
  const baseline = mergeActDocumentos([plain], [plain]);
  assertEquals(merged?.length, 1);
  assertEquals(merged?.[0].metadata_variants, baseline?.[0].metadata_variants);
  assertEquals(new Set(merged?.[0].__samai_stored_slots as string[]), new Set(['c:0', 'r:0']));
});

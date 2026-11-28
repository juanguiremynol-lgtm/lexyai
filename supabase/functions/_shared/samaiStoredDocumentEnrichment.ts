import { compareProviderOrigins, extractActOrigin, originFromRow, planEnrichment, type IncomingAct } from './actOriginIdentity.ts';
import { mergeActDocumentos, normalizeActDocumentos } from './actDocumentos.ts';
import { observationCanonicalizer } from './actDocumentObservation.ts';

// Histories stay in PostgreSQL. Current descriptors use the existing merge
// rules; opaque handles preserve every historical variant without loading it
// into the Edge worker. These handles are never accepted from a provider.
function withoutHandles(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutHandles);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== '__samai_stored_slots').map(([key, v]) => [key, withoutHandles(v)]));
  return value;
}

export class StoredSamaiEnrichmentError extends Error {
  constructor(message: string, readonly uncertain = false, readonly sqlState?: string) { super(message); }
}

// deno-lint-ignore no-explicit-any
export async function enrichStoredSamaiDocuments(client: any, workItemId: string, actId: string,
  incoming: IncomingAct & { [key: string]: unknown }, maxAttempts = 3): Promise<Record<string, any>> {
  const native = incoming.raw_data as Record<string, unknown>;
  const identity = { _work_item_id: workItemId, _act_id: actId, _fingerprint: incoming._stored_fingerprint,
    _act_date: incoming.fecha ?? incoming.fecha_actuacion,
    _indice: extractActOrigin({ indice: incoming.indice, anotacion: incoming.anotacion }).indice,
    _source_act_id: native.source_act_id, _row_version: native.source_row_version,
    _inventory_ref: native.raw_inventory_ref };
  const observed = incoming.documentos_observados_en;
  if (typeof observed !== 'string' || !Number.isFinite(Date.parse(observed))) {
    throw new StoredSamaiEnrichmentError('SAMAI_STORED_DOCUMENT_OBSERVATION_REQUIRED');
  }
  const inputDocs = withoutHandles(incoming.documentos);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { data: projected, error: readError } = await client.rpc('read_samai_stored_act_documents', identity);
    if (readError) throw new StoredSamaiEnrichmentError(`SAMAI_STORED_DOCUMENT_READ_FAILED: ${readError.message}`, false, readError.code);
    const row = projected?.row;
    if (!row?.id || row.id !== actId || !projected.version) throw new StoredSamaiEnrichmentError('SAMAI_STORED_DOCUMENT_IDENTITY_UNVERIFIED');
    const relation = compareProviderOrigins(originFromRow(row), extractActOrigin({ indice: incoming.indice, anotacion: incoming.anotacion }), 'samai');
    if (relation !== 'equivalent') throw new StoredSamaiEnrichmentError('SAMAI_STORED_DOCUMENT_ORIGIN_UNVERIFIED');
    const canonical = observationCanonicalizer();
    const normalized = { ...incoming, documentos: normalizeActDocumentos(inputDocs, canonical) };
    const plan = planEnrichment(row, normalized, relation, undefined, { provider: 'samai', canonical });
    // Text or legal metadata must follow its separate reviewed ingestion path;
    // a document-only recovery must not silently lose it or trigger raw_data
    // legal effects merely to update attachment observations.
    if (plan?.anotacion_grew || plan?.healed_contamination) {
      throw new StoredSamaiEnrichmentError('SAMAI_STORED_SEMANTIC_ENRICHMENT_REQUIRED');
    }
    const existing = mergeActDocumentos(row.documentos, row.raw_data?.documentos, canonical);
    const merged = mergeActDocumentos(existing, normalized.documentos, canonical);
    const { data, error } = await client.rpc('merge_samai_stored_act_documents', {
      ...identity, _expected_version: projected.version, _documentos: merged, _observed_at: observed,
    });
    if (error) throw new StoredSamaiEnrichmentError(`SAMAI_STORED_DOCUMENT_MERGE_FAILED: ${error.message}`, error.code !== '57014', error.code);
    if (data?.id === actId && data.hash_fingerprint === incoming._stored_fingerprint) return data;
    // Null is a compare-and-set conflict. Re-read current descriptors and union
    // them again; no old writer may overwrite an intervening enrichment.
  }
  throw new StoredSamaiEnrichmentError('SAMAI_STORED_DOCUMENT_CAS_CONFLICT');
}

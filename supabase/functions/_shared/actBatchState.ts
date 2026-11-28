/**
 * ITER70 rev.3 — persistence-state helpers for sync-by-work-item.
 *
 * - loadAllActiveActs: COMPLETE, paginated read of a work item's live acts.
 *   Any page error throws: identity resolution must never run on a partial set.
 * - resolvePersistedAct: after a confirmed RPC success, read back the real row
 *   (UUID + document state) by fingerprint. Never fabricates ids.
 * - ActDocState: effective documentos state per act id, updated after every
 *   confirmed write so later items in the same batch never compare against a
 *   stale snapshot (prevents degrading 2 descriptors to 1).
 */

import { compareProviderOrigins, extractActOrigin, hasStableOrigin, originFromRow, planEnrichment, sameStoredEvidence, type IncomingAct, type HistoricalRepairScope } from './actOriginIdentity.ts';
import { documentosEnrichmentPatch, normalizeActDocumentos, mergeActDocumentos } from './actDocumentos.ts';
import { observationCanonicalizer, sameDocumentObservation } from './actDocumentObservation.ts';
import { enrichStoredSamaiDocuments, StoredSamaiEnrichmentError } from './samaiStoredDocumentEnrichment.ts';

export const ACT_SELECT_COLUMNS =
  "id, act_date, description, fecha_registro_source, inicia_termino, raw_data, hash_fingerprint, source, recurso_consecutivo, documentos, documentos_observados_en";
// Identity matching needs the raw origin metadata, but never the document
// inventory. The service-only, invoker-security view removes only that JSON
// field; the exact complete row is re-read before any enrichment.
export const ACT_IDENTITY_SELECT_COLUMNS =
  "id, act_date, description, fecha_registro_source, inicia_termino, raw_data, hash_fingerprint, source, recurso_consecutivo, documentos_observados_en";

export class ActLoadError extends Error {
  constructor(message: string, readonly persistenceUnknown = false, readonly sqlState?: string) {
    super(message);
    this.name = "ActLoadError";
  }
}

// deno-lint-ignore no-explicit-any
type Client = any;

export async function loadAllActiveActs(
  client: Client,
  workItemId: string,
  pageSize = 1000,
  maxPages = 200,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const { data, error } = await client
      .from("work_item_acts")
      .select(ACT_SELECT_COLUMNS)
      .eq("work_item_id", workItemId)
      .eq("is_archived", false)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new ActLoadError(`existing acts read failed at offset ${from}: ${error.message}`, false, error.code);
    if (!Array.isArray(data)) throw new ActLoadError(`existing acts read returned no data at offset ${from}`);
    out.push(...data);
    if (data.length < pageSize) return out;
  }
  throw new ActLoadError(`existing acts exceed ${maxPages * pageSize} rows; refusing partial identity set`);
}

/** Load every identity candidate in bounded pages without transferring the
 * stored inventory twice. A missing view or failed page aborts the entire
 * batch; it must never silently fall back to an incomplete candidate set. */
export async function loadAllActiveActIdentities(
  client: Client,
  workItemId: string,
  pageSize = 100,
  maxPages = 2000,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const { data, error } = await client
      .from("sync_act_identity_candidates_20261108")
      .select(ACT_IDENTITY_SELECT_COLUMNS)
      .eq("work_item_id", workItemId)
      .eq("is_archived", false)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new ActLoadError(`existing act identity read failed at offset ${from}: ${error.message}`, false, error.code);
    if (!Array.isArray(data)) throw new ActLoadError(`existing act identity read returned no data at offset ${from}`);
    out.push(...data);
    if (data.length < pageSize) return out;
  }
  throw new ActLoadError(`existing acts exceed ${maxPages * pageSize} rows; refusing partial identity set`);
}

/** After a confirmed fresh read, retain only identity evidence in the batch.
 * This doesn't mutate the source row or its persisted attachment history. */
export function compactActIdentityRow<T extends Record<string, any>>(row: T): T {
  const raw = row.raw_data;
  let compactRaw = raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    compactRaw = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "documentos"));
  }
  return { ...row, raw_data: compactRaw, documentos: null };
}

export interface PersistedAct {
  id: string;
  source?: string | null;
  hash_fingerprint?: string | null;
  description: string | null;
  raw_data: Record<string, unknown> | null;
  documentos: unknown;
  documentos_observados_en: string | null;
}

/** Returns the real row for a fingerprint, null when absent; throws on read error. */
export async function resolvePersistedAct(
  client: Client,
  workItemId: string,
  fingerprint: string,
  storedSamai?: IncomingAct & { [key: string]: unknown },
): Promise<PersistedAct | null> {
  const { data, error } = await client
    .from(storedSamai ? "sync_act_identity_candidates_20261108" : "work_item_acts")
    // source + hash_fingerprint are identity inputs: without them the intra-batch
    // candidate is invisible to provider-scoped resolution and a second native
    // origin sharing date/title collapses onto the first row's fingerprint.
    .select(storedSamai ? ACT_IDENTITY_SELECT_COLUMNS : "id, source, hash_fingerprint, act_date, fecha_registro_source, recurso_consecutivo, description, raw_data, documentos, documentos_observados_en")
    .eq("work_item_id", workItemId)
    .eq("hash_fingerprint", fingerprint)
    .eq("is_archived", false)
    .limit(1)
    .maybeSingle();
  if (error) throw new ActLoadError(`persisted act read-back failed: ${error.message}`, true, error.code);
  if (!data || typeof data.id !== "string") return null;
  if (storedSamai) {
    try {
      return await enrichStoredSamaiDocuments(client, workItemId, data.id,
        { ...storedSamai, _stored_fingerprint: fingerprint }) as PersistedAct;
    } catch (failure) {
      if (failure instanceof StoredSamaiEnrichmentError) throw new ActLoadError(failure.message, failure.uncertain, failure.sqlState);
      throw failure;
    }
  }
  return data as PersistedAct;
}

export interface DocState {
  documentos: unknown;
  documentos_observados_en: string | null;
}

export class ActDocState {
  private map = new Map<string, DocState>();
  set(id: string, s: DocState) {
    this.map.set(id, { documentos: s.documentos ?? null, documentos_observados_en: s.documentos_observados_en ?? null });
  }
  get(id: string): DocState {
    return this.map.get(id) ?? { documentos: null, documentos_observados_en: null };
  }
}

/** Atomic raw-data/document enrichment. A zero-row conditional PATCH is a
 * conflict, never success: re-read BOTH values and recompute the union. */
export async function enrichPersistedAct(
  client: Client,
  workItemId: string,
  actId: string,
  incoming: IncomingAct & { documentos_observados_en?: unknown; [key: string]: unknown },
  opts: { provider?: string | null; repair?: HistoricalRepairScope | null } = {},
  maxAttempts = 3,
): Promise<Record<string, any>> {
  const native=incoming.raw_data as Record<string,unknown>|undefined;
  if(opts.provider?.toLowerCase()==='samai' && native?.raw_inventory_ref) {
    const {data:confirmed,error}=await client.rpc('confirm_samai_stored_act',{
      _work_item_id:workItemId,_act_id:actId,_fingerprint:incoming._stored_fingerprint,
      _description:`${incoming.actuacion}${incoming.anotacion?' - '+incoming.anotacion:''}`,
      _act_date:incoming.fecha??incoming.fecha_actuacion,
      _indice:extractActOrigin({indice:incoming.indice,anotacion:incoming.anotacion}).indice,
      _source_act_id:native.source_act_id,_row_version:native.source_row_version,
      _inventory_ref:native.raw_inventory_ref,_documentos:incoming.documentos??null,
    });
    if(error)throw new ActLoadError(`stored SAMAI confirmation failed: ${error.code??''} ${error.message??''}`,
      String(error.code??'')!=='57014',error.code);
    if(confirmed?.id===actId && confirmed.hash_fingerprint===incoming._stored_fingerprint)return confirmed;
    // A mismatch requires enrichment, not deduplication. Its opaque histories
    // must stay in PostgreSQL; never fall back to the giant legacy row read.
    try { return await enrichStoredSamaiDocuments(client, workItemId, actId, incoming, maxAttempts); }
    catch (failure) {
      if (failure instanceof StoredSamaiEnrichmentError) throw new ActLoadError(failure.message, failure.uncertain, failure.sqlState);
      throw failure;
    }
  }
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { data: row, error: readError } = await client.from('work_item_acts')
      .select(ACT_SELECT_COLUMNS).eq('work_item_id', workItemId).eq('id', actId)
      .eq('is_archived', false).maybeSingle();
    if (readError || !row) throw new ActLoadError(`enrichment fresh read failed: ${readError?.message ?? 'row missing'}`, false, readError?.code);
    const storedOrigin = originFromRow(row);
    const incomingOrigin = extractActOrigin({ indice: incoming.indice, anotacion: incoming.anotacion });
    const provider = opts.provider || row.source;
    const relation = compareProviderOrigins(storedOrigin, incomingOrigin, provider);
    const stableStored = hasStableOrigin(storedOrigin), stableIncoming = hasStableOrigin(incomingOrigin);
    if (relation === 'conflict' || relation !== 'equivalent' && (stableStored || stableIncoming)) {
      throw new ActLoadError('enrichment rejected: insufficient or conflicting origin evidence');
    }
    const incomingDescription = `${incoming.actuacion}${incoming.anotacion ? ' - ' + incoming.anotacion : ''}`;
    const confirmedText = row.description === incomingDescription
      || (provider?.toLowerCase() === 'samai' && sameStoredEvidence(row, incomingDescription));
    if (relation !== 'equivalent' && !confirmedText) {
      throw new ActLoadError('enrichment rejected: unconfirmed source text changed');
    }
    // One canonicalizer per fresh read: the merges below share immutable stored
    // histories, which previously were re-serialized by every merge (CPU limit).
    const canonical = observationCanonicalizer();
    // The documentos column and raw_data.documentos are normally two parsed
    // copies of one value; reuse a single tree when they are structurally equal
    // so the identity-keyed cache applies to both. Different values stay apart.
    const rawDocs = row.raw_data?.documentos;
    const storedDocs = Array.isArray(row.documentos) && Array.isArray(rawDocs) && sameDocumentObservation(row.documentos, rawDocs)
      ? rawDocs : row.documentos;
    const normalized = { ...incoming, documentos: normalizeActDocumentos(incoming.documentos, canonical) };
    const plan = planEnrichment({ ...row, documentos: storedDocs }, normalized, relation, undefined, { ...opts, canonical });
    const docs = documentosEnrichmentPatch(storedDocs, row.documentos_observados_en, mergeActDocumentos(rawDocs, incoming.documentos, canonical), incoming.documentos_observados_en, undefined, canonical);
    const dates: Record<string, string> = {};
    for (const [column, input] of [['fecha_registro_source', 'fecha_registro'], ['inicia_termino', 'fecha_inicia_termino']]) {
      const value = incoming[input];
      if (row[column] == null && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) dates[column] = value;
    }
    const incomingProc = typeof incoming._idProceso === 'string' && incoming._idProceso ? incoming._idProceso : null;
    const addProc = !!incomingProc && !(row.raw_data as any)?._idProceso;
    if (!plan && !docs && Object.keys(dates).length === 0 && !addProc) return row;
    const raw = { ...(plan?.raw_data ?? row.raw_data ?? {}) };
    // Provider process provenance is append-only: never overwrite a stored one.
    if (addProc) raw._idProceso = incomingProc;
    for (const key of ['fecha_registro', 'estado', 'anexos', 'indice', 'instancia']) {
      const value = incoming[key];
      if (value !== undefined && value !== null && value !== '') raw[key] = value;
    }
    if (docs) raw.documentos = docs.documentos;
    const update = { raw_data: raw, ...docs, ...dates,
      ...(plan?.event_summary ? { event_summary: plan.event_summary } : {}),
      last_seen_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    const { data, error } = await client.rpc('rpc_enrich_work_item_act', {
      p_work_item_id: workItemId, p_act_id: actId,
      p_expected_raw_data: row.raw_data ?? null,
      p_expected_documentos: row.documentos ?? null,
      p_patch: update,
    }).select(ACT_SELECT_COLUMNS);
    if (error) {
      const sqlState = String(error.code || '');
      // PostgreSQL's 57014 explicitly cancels the statement. An HTTP timeout
      // or lost gateway response cannot tell us whether the write committed.
      throw new ActLoadError(`enrichment RPC failed: ${sqlState} ${String(error.message || 'unknown error').slice(0, 400)}`, sqlState !== '57014', sqlState);
    }
    if (Array.isArray(data) && data.length === 1 && data[0].id === actId) return data[0];
    // Zero rows means another writer changed a compared value; retry from a
    // fresh read. No success count or downstream effect occurs here.
  }
  throw new ActLoadError(`enrichment CAS affected zero rows after ${maxAttempts} fresh-read attempts`);
}

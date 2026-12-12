import { upstreamBaseUrl } from './upstreamEndpoints.ts';
import { getApiKeyForProvider } from './radicadoUtils.ts';

export interface StoredSamaiActPage {
  contract: 'samai-stored-act-pages/v1';
  radicado: string;
  stored_read_only: true;
  provider_queries: 0;
  snapshot_id: string;
  source_run_id: string;
  source_observed_at: string;
  source_complete: boolean;
  persistencia_completa: boolean;
  total_found: number;
  offset: number;
  page_index: number;
  limit: number;
  next_cursor: string | null;
  actuaciones: Array<Record<string, unknown>>;
  page_sha256: string;
  inventory: Array<{ source_act_id: string; row_version: string }>;
}

const sha256 = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest(
  'SHA-256', new TextEncoder().encode(value)))).map(byte => byte.toString(16).padStart(2, '0')).join('');

type ExpectedPage = {
  radicado: string; page: number; count?: number; snapshot?: string; observed?: string; sourceRun?: string;
};

/** Verify the read-only transport independently of the judicial observation.
 * Only the dated recovery path below can consume a partial transport, and
 * then only for the exact row versions in a previously certified inventory. */
async function verifyTransport(value: unknown, expected: ExpectedPage): Promise<StoredSamaiActPage> {
  const p = value as StoredSamaiActPage;
  const count=expected.count??p?.total_found;
  if (!p || p.contract !== 'samai-stored-act-pages/v1' || p.radicado !== expected.radicado
      || !/^\d{23}$/.test(p.radicado) || p.stored_read_only !== true || p.provider_queries !== 0
      || typeof p.source_complete !== 'boolean' || typeof p.persistencia_completa !== 'boolean'
      || !/^[a-f0-9]{64}$/.test(p.snapshot_id) || !p.source_run_id
      || !/(?:Z|[+-]\d{2}:\d{2})$/.test(p.source_observed_at) || !Number.isFinite(Date.parse(p.source_observed_at))
      || !Number.isInteger(count) || count<0 || count>500 || p.total_found !== count || p.limit !== 10
      || p.page_index !== expected.page || p.offset !== expected.page * 10
      || expected.snapshot && p.snapshot_id !== expected.snapshot
      || expected.observed && p.source_observed_at !== expected.observed
      || expected.sourceRun && p.source_run_id !== expected.sourceRun
      || !Array.isArray(p.actuaciones) || p.actuaciones.length !== Math.min(10, count-p.offset)
      || new Set(p.actuaciones.map(row=>row.source_act_id)).size!==p.actuaciones.length
      || !Array.isArray(p.inventory) || p.inventory.length !== count
      || (p.offset + p.actuaciones.length < p.total_found ? typeof p.next_cursor !== 'string' || !p.next_cursor : p.next_cursor !== null)
      || new Set(p.inventory.map(row => row.source_act_id)).size !== p.inventory.length
      || p.inventory.some(row => !row.source_act_id || !/^\d+$/.test(row.row_version))
      || p.actuaciones.some(row => !p.inventory.some(ref => ref.source_act_id===row.source_act_id && ref.row_version===row.source_row_version))) {
    throw new Error('SAMAI_STORED_PAGE_IDENTITY_OR_COMPLETENESS');
  }
  if (await sha256(JSON.stringify(p.actuaciones)) !== p.page_sha256) throw new Error('SAMAI_STORED_PAGE_HASH_MISMATCH');
  return p;
}

export async function verifyStoredSamaiPage(value: unknown, expected: ExpectedPage): Promise<StoredSamaiActPage> {
  const p = value as StoredSamaiActPage;
  if (p?.source_complete === false || p?.persistencia_completa === false) throw new Error('SAMAI_STORED_SOURCE_INCOMPLETE');
  return await verifyTransport(value, expected);
}

/** Stored GET only. Bound response bytes before JSON.parse/normalization. No
 * /buscar, provider fallback, refresh, polling or detached work is permitted. */
async function readPage(radicado: string, cursor: string | null | undefined, transport: typeof fetch): Promise<unknown> {
  const base = (Deno.env.get('SAMAI_FEED_BASE_URL') || upstreamBaseUrl('samai_read')).replace(/\/+$/, '');
  const key = Deno.env.get('SAMAI_FEED_API_KEY') || (await getApiKeyForProvider('samai')).value;
  if (!key) throw new Error('SAMAI_STORED_PAGE_CREDENTIAL_MISSING');
  const url = new URL(base + '/stored/actuaciones');
  url.searchParams.set('numero_radicacion', radicado);
  url.searchParams.set('limit','10');
  if (cursor) url.searchParams.set('cursor',cursor);
  const response = await transport(url, { method:'GET', headers:{ 'X-API-Key':key }, signal:AbortSignal.timeout(30_000) });
  if (!response.ok) {
    void response.body?.cancel();
    throw new Error(response.status===409 ? 'SAMAI_STORED_SNAPSHOT_CHANGED'
      :response.status===413?'SAMAI_STORED_PAGE_PAYLOAD_TOO_LARGE':`SAMAI_STORED_PAGE_HTTP_${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('SAMAI_STORED_PAGE_BODY_MISSING');
  const chunks: Uint8Array[] = [];
  let size=0;
  try {
    while (true) {
      const next=await reader.read();
      if (next.done) break;
      size+=next.value.length;
      if (size>4*1024*1024) throw new Error('SAMAI_STORED_PAGE_EXCEEDS_BOUND');
      chunks.push(next.value);
    }
  } finally { void reader.cancel().catch(()=>{}); }
  const bytes=new Uint8Array(size);
  let offset=0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset+=chunk.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function fetchStoredSamaiPage(expected: ExpectedPage,
  cursor?: string | null, transport: typeof fetch = fetch): Promise<StoredSamaiActPage> {
  return verifyStoredSamaiPage(await readPage(expected.radicado, cursor, transport), expected);
}

/** Historical delivery never consumes a source verdict from the latest run.
 * Walk only server-issued cursors, each pinned to a single transport snapshot.
 * Only IDs in the original inventory can be returned. A row with changed xmin
 * can corroborate an existing identity, but cannot authorize a new act. */
export async function readSamaiDeliveryRows(
  radicado: string,
  requested: readonly {source_act_id:string;row_version:string}[],
  transport: typeof fetch = fetch,
) {
  const started = Date.now();
  const raw = await readPage(radicado, null, transport);
  let page = await verifyTransport(raw, {radicado, page:0});
  const location = new Map(page.inventory.map((ref, i) => [ref.source_act_id, Math.floor(i/10)]));
  const targets = new Set(requested.map(ref => ref.source_act_id));
  const last = Math.max(0, ...requested.map(ref => location.get(ref.source_act_id) ?? -1));
  const rows: Record<string, unknown>[] = [];
  const hashes: Record<number,string> = {};
  for (let i = 0; i <= last; i++) {
    if (i > 0) {
      if (!page.next_cursor || Date.now()-started > 45000) throw new Error('SAMAI_STORED_DELIVERY_CURSOR_PENDING');
      const next = await readPage(radicado, page.next_cursor, transport);
      const prior = page;
      page = await verifyTransport(next, {radicado,page:i,count:prior.total_found,snapshot:prior.snapshot_id,
        observed:prior.source_observed_at,sourceRun:prior.source_run_id});
      if (page.inventory.some((r,n) => r.source_act_id !== prior.inventory[n].source_act_id ||
          r.row_version !== prior.inventory[n].row_version)) throw new Error('SAMAI_STORED_SNAPSHOT_CHANGED');
    }
    if (!page.actuaciones.every((row,n) => {
      const ref = page.inventory[page.offset+n];
      const native = String(ref.source_act_id).match(/^samai_actuaciones:(\d+)$/)?.[1];
      const docs = row.raw_inventory_ref as Record<string, unknown> | undefined;
      return !!native && String(row.id) === native && row.source_act_id === ref.source_act_id &&
        row.source_row_version === ref.row_version && row.radicado === radicado &&
        row.fuente === 'expediente' && row.categoria === 'ACTUACION' &&
        docs?.stored_read_only === true && typeof docs.sha256 === 'string' && /^[a-f0-9]{64}$/.test(docs.sha256) &&
        docs.path === '/stored/actuaciones/'+native+'/inventory?numero_radicacion='+radicado+'&snapshot_id='+page.snapshot_id;
    })) throw new Error('SAMAI_STORED_DELIVERY_ROW_MISMATCH');
    const found = page.actuaciones.filter(row => targets.has(String(row.source_act_id)));
    if (found.length) { hashes[i]=page.page_sha256; rows.push(...found); }
  }
  return {rows, hashes, transportSnapshot:page.snapshot_id, transportRun:page.source_run_id};
}

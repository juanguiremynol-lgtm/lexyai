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

/** Validate before normalization; pages from different observations never mix. */
export async function verifyStoredSamaiPage(value: unknown, expected: {
  radicado: string; page: number; count?: number; snapshot?: string; observed?: string; sourceRun?: string;
}): Promise<StoredSamaiActPage> {
  const p = value as StoredSamaiActPage;
  const count=expected.count??p?.total_found;
  if(p?.source_complete===false || p?.persistencia_completa===false)throw new Error('SAMAI_STORED_SOURCE_INCOMPLETE');
  if (!p || p.contract !== 'samai-stored-act-pages/v1' || p.radicado !== expected.radicado
      || !/^\d{23}$/.test(p.radicado) || p.stored_read_only !== true || p.provider_queries !== 0
      || p.source_complete !== true || p.persistencia_completa !== true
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

/** Stored GET only. Bound response bytes before JSON.parse/normalization. No
 * /buscar, provider fallback, refresh, polling or detached work is permitted. */
export async function fetchStoredSamaiPage(expected: Parameters<typeof verifyStoredSamaiPage>[1],
  cursor?: string | null, transport: typeof fetch = fetch): Promise<StoredSamaiActPage> {
  const base = (Deno.env.get('SAMAI_FEED_BASE_URL') || upstreamBaseUrl('samai_read')).replace(/\/+$/, '');
  const key = Deno.env.get('SAMAI_FEED_API_KEY') || (await getApiKeyForProvider('samai')).value;
  if (!key) throw new Error('SAMAI_STORED_PAGE_CREDENTIAL_MISSING');
  const url = new URL(base + '/stored/actuaciones');
  url.searchParams.set('numero_radicacion', expected.radicado);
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
  return verifyStoredSamaiPage(JSON.parse(new TextDecoder().decode(bytes)),expected);
}

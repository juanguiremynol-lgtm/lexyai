import { isAndromedaCopyUrl } from './act-attachments-inventory';
import type { SamaiStoredOriginal } from './samai-stored-original';

/** The XML object URL opens in a tab but may omit CORS headers. Google's
 * public JSON media route serves the SAME bucket/object with browser CORS.
 * This does not change access rights or request any personal credentials. */
export function documentDownloadUrl(url: string): string {
  if (!isAndromedaCopyUrl(url)) return url;
  const [bucket, ...key] = new URL(url).pathname.slice(1).split('/');
  return `https://storage.googleapis.com/download/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(decodeURIComponent(key.join('/')))}?alt=media`;
}

/** Fetch a blob so cross-origin downloads do not silently become viewer tabs. */
export async function downloadDocument(url: string, filename: string, original?: SamaiStoredOriginal): Promise<void> {
  if (original && (original.url !== url || !isAndromedaCopyUrl(url))) throw new Error('document_url_mismatch');
  const response = await fetch(documentDownloadUrl(url), { signal: AbortSignal.timeout(original ? 180_000 : 30_000) });
  if (!response.ok) throw new Error('document_download_unavailable');
  const blob = await response.blob();
  if (!blob.size) throw new Error('document_download_empty');
  if (original) {
    if (blob.size !== original.bytes) throw new Error('document_size_mismatch');
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== original.sha256) throw new Error('document_hash_mismatch');
  }
  const mediaTypes = { doc: 'application/msword', msg: 'application/vnd.ms-outlook', zip: 'application/zip' };
  const objectUrl = URL.createObjectURL(original ? blob.slice(0, blob.size, mediaTypes[original.format]) : blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  const extension = original ? '.' + original.format : new URL(url).pathname.match(/\.(pdf|zip|xlsx)$/i)?.[0];
  let safeName = filename.replace(/[\\/\u0000-\u001f]/g, '_');
  if (original) {
    // Historical storage keys and MIME say PDF, including original Outlook messages.
    safeName = safeName.replace(/\(\.(?:doc|msg|zip)\)\s*NroActua\s+\d+$/i, '')
      .replace(/(?:\.(?:pdf|doc|msg|zip))+$/i, '').trim() || 'documento';
  }
  link.download = extension && !safeName.toLowerCase().endsWith(extension.toLowerCase()) ? safeName + extension : safeName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

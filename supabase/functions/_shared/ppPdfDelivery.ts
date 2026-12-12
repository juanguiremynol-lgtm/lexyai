import { downloadEstadoDocument, estadoDocumentAccess } from './estadoDocumentAccess.ts';
import type { EstadoPdfReading } from './estadoAttachmentRecovery.ts';

// Only the authenticated, exact PP origin can provide a reading. This never
// decides publication identity, a case match, or the availability of a PDF.
const exact = /^https:\/\/publicaciones-procesales-api-11974381924\.us-central1\.run\.app\/pdf\/([A-Za-z0-9_-]+)$/;
const field = 'X-Andromeda-PDF-Proof';
const sha = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes).buffer))]
    .map(b => b.toString(16).padStart(2, '0')).join('');

/** Each instance is scoped to just one claimed queue row. The attestation
 * travels with the single PDF response. A stored copy still uses its own
 * reader and packages always run the original case-page checks. */
export function pdfDelivery(env: (name: string) => string | undefined,
  local: (data: Uint8Array, pages?: number[]) => Promise<EstadoPdfReading>, request: typeof fetch = fetch) {
  const receipts = new WeakMap<Uint8Array, EstadoPdfReading>();
  return {
    fetchOrigin: async (url: string, whole = false) => {
      const asset = whole && exact.exec(url)?.[1];
      if (!asset || estadoDocumentAccess(url, env)?.source !== 'publicaciones') {
        return downloadEstadoDocument(url, env, request);
      }
      let proof: string | null = null;
      const bytes = await downloadEstadoDocument(url, env, async (input, init) => {
        if (String(input) !== url || init?.redirect !== 'manual') throw Error('pp_proof_redirect');
        const headers = new Headers(init.headers);
        headers.set(field, 'v1');
        const res = await request(input, { ...init, headers });
        if (res.redirected || (res.url && res.url !== url) || (res.status >= 300 && res.status < 400)) {
          throw Error('pp_proof_redirect');
        }
        if (res.ok && res.status !== 200) throw Error('pp_partial_pdf_response');
        proof = res.headers.get(field);
        return res;
      });
      // A previous revision of the PP service may not advertise the header.
      if (proof === null) return bytes;
      const m = /^v1\.([0-9a-f]{64})\.([1-9]\d{0,3})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(proof);
      if (!m || +m[2] > 1000 || !new TextDecoder().decode(bytes.subarray(0,1024)).includes('%PDF-') ||
          !new TextDecoder().decode(bytes.subarray(-2048)).includes('%%EOF') ||
          await sha(new TextEncoder().encode(asset)) !== m[4] || await sha(bytes) !== m[1]) {
        throw Error('pp_pdf_receipt_mismatch');
      }
      receipts.set(bytes, { sha256: m[1], bytes: bytes.length, pages: +m[2], pagesRead: +m[2],
        textSha256: m[3], method: 'pp-cloud-v1-mupdf-text-and-displaylist-every-page; no-render-or-signature-check' });
      return bytes;
    },
    inspect: async (bytes: Uint8Array, pages?: number[]) => {
      const receipt = receipts.get(bytes);
      receipts.delete(bytes);
      if (!pages?.length && receipt) return receipt;
      return local(bytes, pages);
    },
  };
}

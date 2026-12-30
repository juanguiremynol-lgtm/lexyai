import type { NormalizedPublicacion } from './providerAdapters/types.ts';
import { publicPpDocumentCorrespondence } from './estadoAttachmentRecovery.ts';
import type { ProviderPubUnit } from './canonicalPublicacionMapper.ts';
import { isPPArchivePacket, ppArchivePacket } from './ppArchivePacket.ts';

/** Preserve every provider row up to the canonical mapper and RPC. Date and
 * the first characters of a title are not evidence that two publications
 * are the same. The RPC owns persistence/deduplication and its row outcomes.
 * raw_data keeps provider identity, all documents and act relationships. */
export function samaiEstadosToProviderUnits(publicaciones: NormalizedPublicacion[]): ProviderPubUnit[] {
  return publicaciones.map((np) => {
    const raw = np.raw_data ?? {};
    const date = np.fecha_fijacion || '';
    return {
      key: String(raw.source_act_id || raw.id || `samai_estado_${np.hash_fingerprint}`),
      tipo: np.tipo_publicacion || 'Estado',
      titulo: np.title || np.tipo_publicacion || 'Estado SAMAI',
      fecha_publicacion: date || null,
      fecha_estado_raw: typeof raw.fecha_estado_normalizada === 'string' ? raw.fecha_estado_normalizada : null,
      fecha_auto_raw: np.fecha_providencia || (typeof raw.fecha_providencia_normalizada === 'string' ? raw.fecha_providencia_normalizada : null),
      pdf_url: np.pdf_url,
      url: np.entry_url,
      tipo_evento: 'Estado Electrónico',
      asset_id: String(raw.source_act_id || raw.hash_documento || `samai_${np.hash_fingerprint}`),
      clasificacion: {
        categoria: 'Estado Electrónico',
        descripcion: String(raw['Anotación'] || raw.anotacion || raw['Docum. a notif.'] || np.tipo_publicacion),
        // This signals an announced URL only. It is not a PDF validation result.
        es_descargable: !!np.pdf_url,
      },
      raw_data: raw,
      _source_provider: 'samai_estados',
    };
  });
}

type DownloadUnit = Partial<Pick<ProviderPubUnit, 'pdf_url' | 'raw_data' | 'tipo' | 'article_id' | '_source_provider'>>;
type QueueContext = { units: readonly DownloadUnit[]; index: number; radicado: string };

/** The mapper emits the sheet immediately before the order from the same
 * native object. Only suppress a sibling's primary URL when the queue's own
 * correspondence check proves BOTH original paths and roles independently.
 * Any missing unit, alias ambiguity or differing instance retains prior routing. */
function siblingPrimary(pub: DownloadUnit, ctx: QueueContext): string | undefined {
  const { units, index, radicado } = ctx;
  const sheet = pub.tipo === 'Estado Electrónico';
  const peer = units[index + (sheet ? 1 : -1)];
  const raw = pub.raw_data;
  if (units[index] !== pub || !raw || peer?.raw_data !== raw ||
      pub.tipo !== (sheet ? 'Estado Electrónico' : 'Providencia') ||
      peer.tipo !== (sheet ? 'Providencia' : 'Estado Electrónico') ||
      !pub.article_id || pub.article_id !== peer.article_id || pub.pdf_url === peer.pdf_url ||
      raw.fuente === 'traslado' || !Array.isArray(raw.documentos_pdf)) return;
  const att = raw.documento_atribucion as Record<string, unknown> | undefined;
  if (att?.radicado !== radicado || att.asociacion_no_acreditada || raw.asociacion_no_acreditada) return;
  for (const item of [raw, raw.estado, raw.paquete, att, att.paquete, att.fila_estado, ...raw.documentos_pdf]) {
    if (!item || typeof item !== 'object') continue;
    const evidence = item as Record<string, unknown>;
    if ((evidence.radicado != null && evidence.radicado !== radicado) ||
        (evidence.article_id != null && String(evidence.article_id) !== pub.article_id)) return;
  }
  for (const unit of [pub, peer]) {
    if (!unit.pdf_url || (unit._source_provider && unit._source_provider !== 'publicaciones')) return;
    const role = unit.tipo === 'Providencia' ? 'auto' : 'estado';
    const docs = raw.documentos_pdf.filter(d => d?.tipo === role || d?.pdf_url === unit.pdf_url);
    if (docs.length !== 1 || docs[0]?.tipo !== role || docs[0].pdf_url !== unit.pdf_url ||
        (docs[0].gcs_url && docs[0].gcs_url !== unit.pdf_url)) return;
    const proof = publicPpDocumentCorrespondence({
      source: 'publicaciones', source_radicado: radicado, raw_data: raw,
    }, unit.pdf_url);
    if (proof?.method !== 'public_source_document_path' ||
        proof.article_id !== pub.article_id || proof.document_kind !== role) return;
  }
  return peer.pdf_url;
}

/** One preferred URL per announced document, retaining every document. Scalar
 * pdf/gcs/origin URLs are aliases for the primary document, not extra annexes. */
export function publicationDownloadUrls(pub: DownloadUnit, ctx?: QueueContext): string[] {
  const raw = pub.raw_data ?? {};
  if (isPPArchivePacket(raw)) {
    const archive = ppArchivePacket(raw, (raw.documento_atribucion as { radicado?: string })?.radicado);
    const doc = archive?.documents.find(document => document.proxy === pub.pdf_url);
    return doc ? [doc.proxy] : [];
  }
  const sibling = ctx && siblingPrimary(pub, ctx);
  const urls = new Set<string>();
  if (typeof pub.pdf_url === 'string' && pub.pdf_url.startsWith('https://')) urls.add(pub.pdf_url);
  for (const field of ['documentos', 'anexos_documentos', 'documentos_pdf', 'attachments']) {
    const docs = raw[field];
    if (!Array.isArray(docs)) continue;
    for (const doc of docs) {
      const url = [doc?.gcs_url, doc?.pdf_url, doc?.urlDescarga, doc?.url_descarga, doc?.urlVer, doc?.url]
        .find((candidate) => typeof candidate === 'string' && candidate.startsWith('https://'));
      if (url && !(field === 'documentos_pdf' && url === sibling)) urls.add(url);
    }
  }
  return [...urls];
}

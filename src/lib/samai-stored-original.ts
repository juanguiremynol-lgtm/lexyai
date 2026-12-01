import { samaiGrantIdentity } from '../../supabase/functions/_shared/samaiGrantIdentity';
import { isAndromedaCopyUrl } from './act-attachments-inventory';

type Descriptor = Record<string, any>;
export interface SamaiStoredOriginal {
  url: string;
  format: 'doc' | 'msg' | 'zip';
  bytes: number;
  sha256: string;
}

/** A dated read of the historical object's bytes and structure. This says
 * nothing about the judicial content or the availability of a provider URL. */
export function samaiStoredOriginal(doc: Descriptor): SamaiStoredOriginal | null {
  const alias = doc.alias_cache_samai;
  const receipt = alias?.archivo_verificacion;
  if (receipt?.fuente !== 'cotejo_objeto_samai') return null;
  const { formato, estructura, bytes, sha256, radicado, indice, verificado_en } = receipt;
  const validStructure = (formato === 'doc' && estructura === 'cfb_word_document_table') ||
    (formato === 'msg' && estructura === 'cfb_mapi_properties') ||
    (formato === 'zip' && estructura === 'zip_crc_completo' && receipt.crc_comprobado === true &&
      receipt.lectura_completa === true && Number.isSafeInteger(receipt.archivos) && receipt.archivos > 0);
  if (!validStructure || typeof verificado_en !== 'string' || !Number.isFinite(Date.parse(verificado_en))) return null;
  const identity = samaiGrantIdentity(doc);
  if (!identity || !Array.isArray(receipt.identidad_concesion) || JSON.stringify(receipt.identidad_concesion) !== identity) return null;
  const [sourceCase, sourceHash, , , , , label] = receipt.identidad_concesion;
  const extension = String(label).match(/\.([a-z0-9]+)(?:\)\s*NroActua\s+\d+)?$/i)?.[1].toLowerCase();
  if (extension !== formato || radicado !== sourceCase || doc.radicado !== radicado || alias.radicado !== radicado ||
      typeof indice !== 'string' || !/^\d+$/.test(indice) || indice !== alias.indice ||
      indice !== String(doc.indice_actuacion ?? '').replace(/^0+(?=\d)/, '')) return null;
  const descriptor = alias.descriptor;
  const url = alias.url_objeto;
  if (descriptor?.origen !== 'backfill_2026-09-05_por_radicado_indice' || !descriptor.nombre ||
      !isAndromedaCopyUrl(url) || url !== descriptor.gcs_url ||
      !new URL(url).pathname.startsWith(`/andromeda-samai-documentos-2026/samai/${radicado}/`) ||
      url.endsWith('/') || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes !== descriptor.bytes || bytes !== alias.bytes ||
      sha256 !== sourceHash.toLowerCase() || sha256 !== alias.sha256 || (doc.sha256 != null && sha256 !== doc.sha256)) return null;
  const cache = doc.recuperacion_cache;
  const latest = { cacheIssue: cache?.cacheIssue, cachedObjectUrl: cache?.cachedObjectUrl,
    observedAt: cache?.cacheObservedAt || doc.descarga_observado_en };
  const failures = [latest, ...(Array.isArray(cache?.knownInvalidCopies) ? cache.knownInvalidCopies : [])];
  if (failures.some(f => f?.cachedObjectUrl === url && ['stored_object_missing', 'stored_hash_mismatch'].includes(f.cacheIssue) &&
      Date.parse(f.observedAt) >= Date.parse(verificado_en))) return null;
  return { url, format: formato, bytes, sha256 };
}

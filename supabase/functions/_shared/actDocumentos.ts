import { sameSamaiGrant, samaiGrantIdentity } from './samaiGrantIdentity.ts';
import { documentObservationAt, mergeDocumentObservation, hasArchiveReading, observationCanonicalizer, sameDocumentObservation } from './actDocumentObservation.ts';
/**
 * actDocumentos.ts — ITERATION 60.
 *
 * CPNU attaches documents at the ACTUACIÓN level and serves them through two
 * public calls (discovery + download). GCP now ingests them, uploads the bytes
 * to its own bucket and emits the resulting descriptors on each act.
 *
 * There is no canonical documents table in Andromeda: every provider hangs its
 * files off its own act row (SAMAI does it with `anexos_documentos`). CPNU
 * follows the same precedent — `work_item_acts.documentos` (jsonb array) plus
 * `documentos_observados_en`.
 *
 * `documentos_observados_en` is NOT decorative: without it `NULL` and `[]` are
 * indistinguishable, so "the provider says there are none" reads the same as
 * "nobody asked yet" and a half-finished backfill looks like full coverage.
 */

export interface ActDocumento {
  /** Retain provider metadata and provenance, including unlinked descriptors. */
  [key: string]: unknown;
  /** Provider-native identity (idRegDocumento). Never the filename: the same
   *  `01ActaReparto.pdf` repeats across thousands of matters. */
  id: string | null;
  nombre: string | null;
  tipo: string | null;
  descripcion: string | null;
  url: string | null;
  /** ITER66 — provider-authoritative download URL (GCS bucket). */
  gcs_url: string | null;
  /** ITER66 — the provider's own route; public but SPA-broken. Fallback only. */
  url_origen: string | null;
  fecha_carga: string | null;
  estado: string | null;
  /**
   * ITER64 — true when the descriptor carries a retrievable URL.
   * CPNU announces documents on the act (`documentos:[{nombre, url:""}]`,
   * `anexos: 1`) before GCP has resolved the download link. Dropping those
   * descriptors made an announced-but-unlinked PDF read exactly like "the
   * provider says there are none" — a false absence. We keep them and say so.
   */
  disponible: boolean;
}

const ID_KEYS = ["idRegDocumento", "id_reg_documento", "id", "documento_id", "tokenDocumento"];
const NOMBRE_KEYS = ["nombre", "nombre_archivo", "filename", "name"];
const TIPO_KEYS = ["tipo", "tipo_documento", "mime", "content_type", "tipoArchivo"];
const DESC_KEYS = ["descripcion", "description"];
const GCS_KEYS = ["gcs_url", "gcsUrl", "public_url", "url_publica"];
const ORIGEN_KEYS = ["url_origen", "urlOrigen", "urlDescargaOriginal", "url_descarga", "urlDescarga", "urlVer"];
const URL_KEYS = [...GCS_KEYS, "url", "urlDescarga", "url_descarga", "urlVer", ...ORIGEN_KEYS];
const FECHA_KEYS = ["fechaCarga", "fecha_carga", "fecha", "uploaded_at"];
const ESTADO_KEYS = ["estado", "resultado", "status"];

function str(raw: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

/** A retained source URL is provenance even after its download fails; it must
 * not turn a failed download back into an available document. Only a dated,
 * fully read own copy may outrank a legacy failed provider status. */
function failedDownload(doc: Record<string, unknown>): boolean {
  const state = str(doc, ESTADO_KEYS)?.toUpperCase();
  if (state == null || !['FALLIDO', 'FAILED', 'ERROR', 'ERROR_DESCARGA'].includes(state)) return false;
  const reading = doc.pdf_verificacion as Record<string, unknown> | undefined;
  const pdfRead = Number.isSafeInteger(reading?.paginas) && Number(reading?.paginas) > 0
    && reading?.paginas_leidas === reading?.paginas
    && Number.isSafeInteger(reading?.bytes) && Number(reading?.bytes) > 5
    && typeof reading?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(reading.sha256 as string)
    && (doc.sha256 == null || doc.sha256 === reading?.sha256);
  const ownCopy = [doc.gcs_url, doc.url].some((value) => {
    if (typeof value !== 'string' || /%2f|%5c|\\|(?:\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|$)/i.test(value)) return false;
    try {
      const url = new URL(value);
      const [bucket, object] = url.pathname.split('/').filter(Boolean);
      return url.protocol === 'https:' && url.hostname === 'storage.googleapis.com'
        && !url.port && !url.username && !url.password && !url.search && !url.hash && !!object
        && ['andromeda-cpnu-documentos-2026', 'andromeda-samai-documentos-2026'].includes(bucket);
    } catch { return false; }
  });
  if (documentObservationAt(doc) != null && doc.descarga_estado === 'descargado_y_leido'
    && ownCopy && (pdfRead || hasArchiveReading(doc))) return false;
  return true;
}

/**
 * Normalize the provider's `documentos` payload.
 * Returns `null` when the provider did not express the field at all — that is
 * "not observed", and it must never be flattened into an empty array.
 */
export function normalizeActDocumentos(raw: unknown, canonical: (value: any) => string = observationCanonicalizer()): ActDocumento[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  const out: ActDocumento[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const src = item as Record<string, unknown>;
    const gcs = str(src, GCS_KEYS);
    const origen = str(src, ORIGEN_KEYS);
    const url = gcs ?? str(src, URL_KEYS);
    const doc: ActDocumento = {
      ...src,
      id: str(src, ID_KEYS),
      nombre: str(src, NOMBRE_KEYS),
      tipo: str(src, TIPO_KEYS),
      descripcion: str(src, DESC_KEYS),
      url,
      gcs_url: gcs,
      url_origen: origen,
      fecha_carga: str(src, FECHA_KEYS),
      estado: str(src, ESTADO_KEYS) ?? (url ? null : "SIN_ENLACE_DEL_PROVEEDOR"),
      disponible: !failedDownload(src) && (documentObservationAt(src) == null ? !!url : src.descarga_estado === 'descargado_y_leido' && !!(src.pdf_verificacion || hasArchiveReading(src)) && !!url),
    };
    // A descriptor with no identity, no URL and no filename carries nothing.
    if (Object.keys(src).length === 0) continue;
    out.push(doc);
  }
  // Preserve uncertain name-only announcements; a filename cannot establish
  // that a later linked descriptor is the same document.
  return mergeActDocumentos([], out, canonical) ?? [];
}

const historicalSamaiOrigin = 'backfill_2026-09-05_por_radicado_indice';

function hasSamaiAliasProof(doc: ActDocumento): boolean {
  return !!doc.alias_cache_samai || (Array.isArray(doc.aliases_cache_samai) && doc.aliases_cache_samai.length > 0);
}

/** A reconciliation may already have retained the full historical descriptor
 * inside its attributed native row. Only suppress that exact retained input. */
function retainedSamaiAlias(canonical: ActDocumento, candidate: ActDocumento): boolean {
  if (candidate.origen !== historicalSamaiOrigin) return false;
  const identity = samaiGrantIdentity(canonical);
  if (!identity) return false;
  const [radicado, hash] = JSON.parse(identity);
  const index = String(canonical.indice_actuacion ?? '').replace(/^0+(?=\d)/, '');
  function matches(value: unknown, requireObjectUrl: boolean): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proof = value as Record<string, any>;
    if (proof.radicado !== radicado || proof.radicado !== canonical.radicado || !index || proof.indice !== index ||
        typeof proof.sha256 !== 'string' || proof.sha256 !== hash.toLowerCase() ||
        (canonical.sha256 != null && canonical.sha256 !== proof.sha256) ||
        !Number.isSafeInteger(proof.bytes) || proof.bytes < 0) return false;
    const retained = proof.descriptor;
    if (!retained || retained.origen !== candidate.origen || !retained.nombre || retained.nombre !== candidate.nombre ||
        retained.bytes !== proof.bytes || retained.objeto_creado_en !== candidate.objeto_creado_en) return false;
    if (requireObjectUrl) {
      const prefix = `https://storage.googleapis.com/andromeda-samai-documentos-2026/samai/${radicado}/`;
      if (typeof proof.url_objeto !== 'string' || proof.url_objeto !== retained.gcs_url ||
          !proof.url_objeto.startsWith(prefix) || proof.url_objeto.length === prefix.length) return false;
    }
    // Compact reads omit opaque history. New historical variants must survive.
    const { metadata_variants: priorHistory, ...prior } = retained;
    const { metadata_variants: nextHistory, ...next } = candidate;
    return sameDocumentObservation(prior, next) &&
      (nextHistory == null || sameDocumentObservation(priorHistory, nextHistory));
  }
  return matches(canonical.alias_cache_samai, false) || (Array.isArray(canonical.aliases_cache_samai) &&
    canonical.aliases_cache_samai.some(proof => matches(proof, true)));
}

// Resolve against all supplied native rows first: both historical copies may
// precede the sole canonical row. Emit at the earliest slot and keep all fences.
function foldRetainedSamaiAliases(docs: ActDocumento[]): ActDocumento[] {
  const owners = docs.filter(hasSamaiAliasProof);
  if (!owners.length) return docs;
  const canonicalRows = new Set(owners);
  const emitted = new Map<ActDocumento, ActDocumento>();
  const out: ActDocumento[] = [];
  for (const doc of docs) {
    let owner = canonicalRows.has(doc) ? doc : undefined;
    if (!owner && doc.origen === historicalSamaiOrigin) {
      const matches = owners.filter(native => retainedSamaiAlias(native, doc));
      const first = matches[0];
      if (first && matches.every(native => native === first || sameSamaiGrant(first, native) === true)) owner = first;
    }
    if (!owner) { out.push(doc); continue; }
    let row = emitted.get(owner);
    if (!row) {
      row = { ...owner };
      delete row.__samai_stored_slots;
      out.push(row);
      emitted.set(owner, row);
    }
    if (Array.isArray(doc.__samai_stored_slots)) {
      const slots = Array.isArray(row.__samai_stored_slots) ? row.__samai_stored_slots : [];
      row.__samai_stored_slots = [...new Set([...slots, ...doc.__samai_stored_slots])];
    }
  }
  return out;
}

/** Additive union: filenames alone cannot identify two different documents. */
/** `canonicalObservation` may be shared only by merges over the same immutable
 * fresh read (one enrichment attempt); stored variant histories are then
 * canonicalized once instead of once per merge. */
export function mergeActDocumentos(existing: unknown, incoming: unknown, canonicalObservation: (value: any) => string = observationCanonicalizer()): ActDocumento[] | null {
  if (!Array.isArray(existing) && !Array.isArray(incoming)) return null;
  const out: ActDocumento[] = [];
  const docs = [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]
    .filter((value): value is ActDocumento => value && typeof value === 'object');
  for (const value of foldRetainedSamaiAliases(docs)) {
    const doc = { ...value } as ActDocumento;
    if (failedDownload(doc)) doc.disponible = false;
    const index = out.findIndex((old) => {
      // Neither the object URL nor its bytes identify a legal attachment.
      if (old.origen === historicalSamaiOrigin || doc.origen === historicalSamaiOrigin) {
        if (old.origen === doc.origen) return sameDocumentObservation(old, doc);
        const other = old.origen === historicalSamaiOrigin ? doc : old;
        if (hasSamaiAliasProof(other) || samaiGrantIdentity(other) !== null) return false;
      }
      if (old.sha256 && doc.sha256 && old.sha256 !== doc.sha256) return false;
      const grant = sameSamaiGrant(old,doc);
      if (grant !== null) return grant;
      if (old.id && doc.id && old.id !== doc.id) return false;
      if (old.id && doc.id) return old.id === doc.id;
      if (hasSamaiAliasProof(old) || hasSamaiAliasProof(doc)) return sameDocumentObservation(old, doc);
      const links = [old.url, old.gcs_url, old.url_origen].filter(Boolean);
      return [doc.url, doc.gcs_url, doc.url_origen].some((url) => url && links.includes(url)) || sameDocumentObservation(old, doc);
    });
    if (index < 0) { out.push(doc); continue; }
    const old = out[index];
    let merged = { ...doc, ...old };
    for (const [key, value] of Object.entries(doc)) {
      if (merged[key] === null || merged[key] === undefined || merged[key] === '') merged[key] = value;
    }
    const urls = [...new Set([...(Array.isArray(old.url_alternativas) ? old.url_alternativas : []), ...(Array.isArray(doc.url_alternativas) ? doc.url_alternativas : []), old.url, old.gcs_url, old.url_origen, doc.url, doc.gcs_url, doc.url_origen].filter((url): url is string => typeof url === 'string' && !!url))];
    if (urls.some((url) => ![merged.url, merged.gcs_url, merged.url_origen].includes(url))) merged.url_alternativas = urls;
    merged.disponible = !!(merged.url || merged.gcs_url || merged.url_origen);
    if (merged.disponible && merged.estado === 'SIN_ENLACE_DEL_PROVEEDOR') merged.estado = doc.estado === 'SIN_ENLACE_DEL_PROVEEDOR' ? null : doc.estado;
    if (sameSamaiGrant(old,doc) === true) merged.token_aliases = [...new Set([...(Array.isArray(old.token_aliases) ? old.token_aliases : []), ...(Array.isArray(doc.token_aliases) ? doc.token_aliases : []), old.tokenDocumento, doc.tokenDocumento].filter(Boolean))];
    merged = mergeDocumentObservation(old, doc, merged, canonicalObservation) as ActDocumento;
    // Internal compact-read handles are not document evidence. Keep every
    // original slot when two descriptors coalesce; PostgreSQL restores their
    // opaque histories under the same row-version fence before persisting.
    const storedSlots = [...new Set([
      ...(Array.isArray(old.__samai_stored_slots) ? old.__samai_stored_slots : []),
      ...(Array.isArray(doc.__samai_stored_slots) ? doc.__samai_stored_slots : []),
    ])];
    if (storedSlots.length) merged.__samai_stored_slots = storedSlots;
    if (failedDownload(merged)) merged.disponible = false;
    out[index] = merged;
  }
  return out;
}

/** true when the provider expressed the documents field on this unit. */
export function documentosObserved(raw: unknown): boolean {
  return Array.isArray(raw);
}

/**
 * ITER67 — the read API now emits its OWN `documentos_observados_en`, which is
 * when the provider actually looked, not when we happened to sync. Prefer it;
 * fall back to our sync clock only when the provider stays silent about it.
 */
export function resolveDocumentosObservadosEn(
  raw: unknown,
  providerObservedAt: unknown,
  now: string = new Date().toISOString(),
): string | null {
  if (typeof providerObservedAt === "string" && providerObservedAt.trim()) {
    const parsed = Date.parse(providerObservedAt);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return documentosObserved(raw) ? now : null;
}

/**
 * ITER67 — an act already stored is still allowed to LEARN documents. The old
 * sync skipped duplicates wholesale, so a PDF that materialised after the first
 * read stayed forever as "sin enlace del proveedor". Enrichment only: never
 * replace linked descriptors with poorer ones, never flatten to `[]`.
 */
export function documentosEnrichmentPatch(
  existing: unknown,
  existingObservedAt: string | null,
  incomingRaw: unknown,
  providerObservedAt: unknown,
  now: string = new Date().toISOString(),
  canonical: (value: any) => string = observationCanonicalizer(),
): { documentos: ActDocumento[]; documentos_observados_en: string | null } | null {
  const incoming = normalizeActDocumentos(incomingRaw, canonical);
  if (!incoming) return null;

  const current = Array.isArray(existing)
    ? (normalizeActDocumentos(existing, canonical) ?? [])
    : null;

  const merged = mergeActDocumentos(current, incoming, canonical);
  if (merged === null) return null;
  const improves = current === null || !sameDocumentObservation(merged, current);

  if (!improves) return null;

  return {
    documentos: merged,
    documentos_observados_en:
      resolveDocumentosObservadosEn(incomingRaw, providerObservedAt, now) ??
      existingObservedAt,
  };
}

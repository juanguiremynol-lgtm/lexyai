/**
 * actOriginIdentity.ts — ITER70 (rev. 2 after independent review).
 *
 * Root cause: SAMAI's read API (external samai-read-api) returns memoriales
 * with NO `indice`, NO `fechaRegistro`, `anexos: null` and no URL. Both identity
 * layers (canonical fingerprint = date + title head; semantic key = date +
 * title + fecha_registro) then saw two different "RECIBE MEMORIALES ONLINE"
 * filings of the same day as ONE act and the "longer anotación wins" backfill
 * grafted solicitud B onto row A.
 *
 * The provider carries an origin identity inside the text (ventanilla virtual
 * "solicitud No. NNNN" + exact radicación timestamp) and, sometimes, `indice`.
 *
 * Rules:
 *  - v1 fingerprints are never redefined (fingerprint-immutability rule).
 *  - Identity resolution compares ALL candidate rows that share the v1 prefix or
 *    the semantic key, and matches by component EQUIVALENCE (any shared
 *    component equal). A row first stored as solicitud:X keeps its fingerprint
 *    when indice:N later appears — it is never re-keyed.
 *  - A versioned fingerprint `<v1>_o<hash>` is minted only on INSERT of a new
 *    origin when v1 is already taken by a different origin.
 *  - Enrichment (origin components + attachment inventory) is independent of
 *    the anotación length criterion.
 */

import { mergeActDocumentos } from './actDocumentos.ts';
import { mergeAnexosObservation } from './actDocumentObservation.ts';

export interface ActOriginIdentity {
  key: string | null;
  indice: string | null;
  solicitud: string | null;
  /** Verbatim "dd/mm/yyyy hh:mm:ss" from the text, when present. */
  radicada_en: string | null;
}

const SOLICITUD_RE = /solicitud\s+No\.?\s*(\d{4,})/i;
const RADICADA_EN_RE = /de\s+fecha:\s*(\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?)/i;
const ANEXOS_RE = /Documentos\s+anexos:\s*(\d+)/i;
const ARCHIVOS_RE = /\b(\d+)\s*-?\s*archivos?\b/i;

function clean(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s && s.toLowerCase() !== "null" && s.toLowerCase() !== "undefined" ? s : null;
}

/** Primary key preference: text-borne components first (present from the very
 *  first read), indice last (may appear later). Display/diagnostic only. */
function primaryKey(o: Omit<ActOriginIdentity, "key">): string | null {
  if (o.solicitud) return `solicitud:${o.solicitud}`;
  if (o.radicada_en) return `radicada:${o.radicada_en}`;
  if (o.indice) return `indice:${o.indice}`;
  return null;
}

function make(o: Omit<ActOriginIdentity, "key">): ActOriginIdentity {
  const indice = o.indice && /^\d+$/.test(o.indice) ? o.indice.replace(/^0+(?=\d)/, '') : o.indice;
  const normalized = { ...o, indice };
  return { ...normalized, key: primaryKey(normalized) };
}

export function extractActOrigin(input: {
  indice?: unknown;
  anotacion?: unknown;
  description?: unknown;
}): ActOriginIdentity {
  const text = `${clean(input.anotacion) ?? ""} ${clean(input.description) ?? ""}`;
  return make({
    indice: clean(input.indice),
    solicitud: text.match(SOLICITUD_RE)?.[1] ?? null,
    radicada_en: text.match(RADICADA_EN_RE)?.[1] ?? null,
  });
}

/**
 * Origin of a stored row. The protected `description` (first text ever
 * written) is authoritative for text components; raw_data.anotacion may be
 * contaminated and is deliberately NOT read. Stored origen_* components are
 * added when they do not contradict the description.
 */
export function originFromRow(row: {
  description?: string | null;
  raw_data?: Record<string, unknown> | null;
}): ActOriginIdentity {
  const rd = (row.raw_data ?? {}) as Record<string, unknown>;
  const fromDesc = extractActOrigin({ description: row.description });
  const storedSol = clean(rd.origen_solicitud);
  const storedRad = clean(rd.origen_radicada_en);
  return make({
    indice: clean(rd.origen_indice) ?? consolidatedIndice(rd, row.description) ?? clean(rd.indice),
    solicitud: fromDesc.solicitud ?? storedSol,
    radicada_en: fromDesc.radicada_en ?? storedRad,
  });
}

/** Legacy consolidated rows keep the provider-native id inside
 * raw_data.consolidated_from while raw_data.indice holds a list position.
 * Only a single, unanimous id is used; disagreement yields null. */
function norm(v: unknown): string {
  return String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** A legacy display ellipsis is not a new judicial event. Require the entire
 * retained annotation to equal the source, corroborated by the protected
 * description prefix. Never match on the prefix or date/title alone. */
export function sameStoredEvidence(
  row: Pick<CandidateRow, 'description' | 'raw_data'>,
  evidence: string | null | undefined,
  allowRequestTitleOnly = false,
): boolean {
  const source = clean(evidence), description = clean(row.description);
  if (!source || !description) return false;
  if (description === source) return true;
  const rd = row.raw_data ?? {};
  const act = clean(rd.actuacion), annotation = clean(rd.anotacion);
  if (!act || `${act}${annotation ? ` - ${annotation}` : ''}` !== source) return false;
  if (allowRequestTitleOnly && description === act) return true;
  if (!/(?:\.\.\.|…)\s*$/.test(description)) return false;
  const prefix = description.replace(/(?:\.\.\.|…)\s*$/, '');
  return !!prefix && source.startsWith(prefix);
}
/** An absorbed entry may be a DIFFERENT act (other anotación, same day); its
 * id is used only when its own text equals the active row's description. */
function consolidatedIndice(rd: Record<string, unknown>, description?: string | null): string | null {
  const desc = norm(description);
  if (!desc) return null;
  const list = Array.isArray(rd.consolidated_from) ? rd.consolidated_from : [];
  const ids = new Set<string>();
  for (const e of list) {
    if (String((e as any)?.source ?? '').toLowerCase() !== 'cpnu') continue;
    const er = (e as any)?.raw_data ?? {};
    const act = norm(er.actuacion), an = norm(er.anotacion);
    if (!act || (an ? `${act} - ${an}` : act) !== desc) continue;
    const v = clean((e as any)?.raw_data?.indice);
    if (v) ids.add(v.replace(/^0+(?=\d)/, ''));
  }
  return ids.size === 1 ? [...ids][0] : null;
}

export type OriginRelation = "equivalent" | "conflict" | "indeterminate";

/**
 * equivalent    — at least one shared component is equal and none differs.
 * conflict      — at least one shared component differs.
 * indeterminate — one side has no origin, or no component type is shared.
 */
export function compareOrigins(a: ActOriginIdentity, b: ActOriginIdentity): OriginRelation {
  let same = 0;
  let diff = 0;
  for (const k of ["solicitud", "radicada_en"] as const) {
    if (a[k] && b[k]) {
      if (a[k] === b[k]) same++;
      else diff++;
    }
  }
  if (diff > 0) return "conflict";
  // indice is positional: upstream renumbers it between snapshots and CPNU/SAMAI
  // number independently. Equal indices corroborate; different ones never conflict.
  if (a.indice && b.indice && a.indice === b.indice) same++;
  if (same > 0) return "equivalent";
  return "indeterminate";
}

/** True when the origin carries a text-borne (non-positional) component. */
export function hasStableOrigin(o: ActOriginIdentity): boolean {
  return !!(o.solicitud || o.radicada_en);
}

/** CPNU consActuacion is a native event identity, unlike SAMAI's position in
 * a paginated grid. Two known CPNU ids never merge on equal date/title. */
export function compareProviderOrigins(a: ActOriginIdentity, b: ActOriginIdentity, provider?: string | null): OriginRelation {
  if (provider?.toLowerCase() === 'cpnu' && a.indice && b.indice && a.indice !== b.indice) return 'conflict';
  return compareOrigins(a, b);
}

/** Backward-compatible helper. */
export function originsConflict(a: ActOriginIdentity, b: ActOriginIdentity): boolean {
  return compareOrigins(a, b) === "conflict";
}

export function mergeOrigins(a: ActOriginIdentity, b: ActOriginIdentity): ActOriginIdentity {
  return make({
    indice: a.indice ?? b.indice,
    solicitud: a.solicitud ?? b.solicitud,
    radicada_en: a.radicada_en ?? b.radicada_en,
  });
}

function hash32(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Versioned fingerprint minted only when inserting a new origin over a taken v1. */
export function originVersionedFingerprint(v1: string, origin: ActOriginIdentity): string {
  if (!origin.key) return v1;
  return `${v1}_o${hash32(origin.key)}`;
}

// ─────────────── Identity resolution ───────────────

export interface CandidateRow {
  id: string;
  source?: string | null;
  hash_fingerprint: string | null;
  semantic_key?: string | null;
  description: string | null;
  raw_data: Record<string, unknown> | null;
  documentos?: unknown;
  documentos_observados_en?: string | null;
}

/** Shared by the real batch loader and confirmed-write projection. */
export function toActIdentityCandidate(row: Record<string, any>, semanticKey?: string): CandidateRow {
  return {
    id: row.id, source: row.source ?? null, hash_fingerprint: row.hash_fingerprint ?? null,
    semantic_key: semanticKey ?? `${row.act_date || ''}|${(row.description || '').split(' - ')[0].toUpperCase().trim()}|${row.fecha_registro_source || ''}|${row.recurso_consecutivo || '00'}`,
    description: row.description ?? null, raw_data: row.raw_data ?? null,
    documentos: row.documentos ?? null, documentos_observados_en: row.documentos_observados_en ?? null,
  };
}

export type IdentityDecision =
  | { kind: "match"; row: CandidateRow; relation: OriginRelation; via: "fingerprint" | "semantic" }
  | { kind: "insert"; fingerprint: string; reason: "new" | "origin_conflict" };

/**
 * Decide whether `incoming` is an existing row or a new act. Candidates are the
 * rows whose fingerprint is v1 or v1_o*, plus rows sharing the semantic key.
 */
export function resolveActIdentity(input: {
  v1: string;
  semanticKey: string | null;
  provider?: string | null;
  incoming: ActOriginIdentity;
  /** Exact source text provides repeatability when origin components are absent. */
  evidence?: string | null;
  rows: CandidateRow[];
}): IdentityDecision {
  const { v1, semanticKey, incoming } = input;
  // Cache only for this decision: candidate mutation between confirmed writes
  // remains visible to the next decision, including inferred legacy origins.
  const origins = new Map<CandidateRow, ActOriginIdentity>();
  const origin = (row: CandidateRow) => {
    const cached = origins.get(row);
    if (cached) return cached;
    const value = originFromRow(row);
    origins.set(row, value);
    return value;
  };
  // A source request and its exact filing text can survive a corrected event
  // date. A date-based fingerprint alone must not create the request again.
  // Never use title/day alone, and retain ambiguity rather than choosing a row.
  if (incoming.solicitud && input.evidence) {
    const stable = input.rows.filter(r => (!input.provider || r.source === input.provider)
      && origin(r).solicitud === incoming.solicitud
      && compareOrigins(origin(r), incoming) !== 'conflict'
      && sameStoredEvidence(r, input.evidence, input.provider === 'samai'));
    // Older imports could put the registration day in the event-date field.
    // When both copies survived, use the unique row whose dates and instance
    // match the current source as well as the same request and full filing text.
    if (input.provider === 'samai' && stable.length > 1 && semanticKey) {
      const sameEvent = stable.filter(row => row.semantic_key === semanticKey);
      if (sameEvent.length === 1) return { kind: 'match', row: sameEvent[0], relation: 'equivalent', via: 'semantic' };
      // Legacy imports can omit the registration date on the correct row.
      // Only prefer that row when the other copies are on the exact official
      // registration day for this same act and instance.
      const [eventDay, title, registrationDay, instance, extra] = semanticKey.split('|');
      const day = /^\d{4}-\d{2}-\d{2}$/;
      if (extra === undefined && day.test(eventDay) && day.test(registrationDay) && eventDay !== registrationDay) {
        const legacy = stable.filter(row => row.semantic_key === `${eventDay}|${title}||${instance}`);
        if (legacy.length === 1 && stable.every(row => row === legacy[0]
          || row.semantic_key === `${registrationDay}|${title}|${registrationDay}|${instance}`)) {
          return { kind: 'match', row: legacy[0], relation: 'equivalent', via: 'semantic' };
        }
      }
    }
    const indexed = stable.filter(r => incoming.indice && origin(r).indice === incoming.indice);
    const candidate = indexed.length === 1 ? indexed[0] : stable.length === 1 ? stable[0] : null;
    if (candidate) return { kind: 'match', row: candidate, relation: 'equivalent', via: 'semantic' };
  }
  const providerRows = input.rows.filter(r => !input.provider || r.source === input.provider);
  const byFp = providerRows.filter(
    (r) => r.hash_fingerprint === v1 || (r.hash_fingerprint ?? "").startsWith(`${v1}_o`),
  );
  const bySem = semanticKey
    ? providerRows.filter((r) => r.semantic_key === semanticKey && !byFp.includes(r))
    : [];
  const rank = (r: CandidateRow) => (r.hash_fingerprint === v1 ? 0 : 1);
  const fpSorted = [...byFp].sort((a, b) => rank(a) - rank(b));

  // A row that already carries the incoming native id EXPLICITLY (origen_indice)
  // wins over any legacy row whose id is only inferred: enriching the legacy
  // row would collide with the explicit owner on the structural unique index.
  if (incoming.indice) {
    const owners = providerRows.filter(r => {
      const own = clean((r.raw_data as any)?.origen_indice);
      return own && own.replace(/^0+(?=\d)/, '') === incoming.indice
        && compareProviderOrigins(origin(r), incoming, input.provider) === 'equivalent'
        // SAMAI grid positions are not global native ids. A later snapshot
        // may reuse one for another event; retain its date/content scope.
        && (input.provider?.toLowerCase() !== 'samai'
          || ((byFp.includes(r) || bySem.includes(r)) && sameStoredEvidence(r, input.evidence)));
    });
    if (owners.length === 1) return { kind: 'match', row: owners[0], relation: 'equivalent', via: byFp.includes(owners[0]) ? 'fingerprint' : 'semantic' };
  }
  for (const [list, via] of [[fpSorted, "fingerprint"], [bySem, "semantic"]] as const) {
    const eq = list.find((r) => compareProviderOrigins(origin(r), incoming, input.provider) === "equivalent"
      && (input.provider?.toLowerCase() !== 'samai'
        || hasStableOrigin(origin(r)) && hasStableOrigin(incoming)
        || sameStoredEvidence(r, input.evidence)));
    if (eq) return { kind: "match", row: eq, relation: "equivalent", via };
  }
  for (const [list, via] of [[fpSorted, "fingerprint"], [bySem, "semantic"]] as const) {
    const ind = list.find((r) => {
      const stored = origin(r);
      return compareProviderOrigins(stored, incoming, input.provider) !== 'conflict' && !hasStableOrigin(stored) && !hasStableOrigin(incoming) &&
        (input.evidence === undefined || sameStoredEvidence(r, input.evidence));
    });
    if (ind) return { kind: "match", row: ind, relation: "indeterminate", via };
  }
  const v1Taken = input.rows.some((r) => r.hash_fingerprint === v1);
  const conflicted = byFp.length + bySem.length > 0;
  return {
    kind: "insert",
    fingerprint: v1Taken
      ? incoming.key ? originVersionedFingerprint(v1, incoming) : `${v1}_o${hash32(`unconfirmed:${input.evidence ?? ''}`)}`
      : v1,
    reason: conflicted ? "origin_conflict" : "new",
  };
}

// ─────────────── Attachment inventory per act ───────────────

/**
 * desconocido      — no evidence of any document query (absence of a link
 *                    proves nothing).
 * sin_anexos       — the provider explicitly reported zero.
 * enlaces_sin_verificar — descriptors with URLs exist; bytes not verified.
 * restringido / sesion_requerida / error — ONLY from a recorded attempt.
 * disponible / parcial — ONLY after byte verification (read side).
 */
export type AnexosEstado =
  | "desconocido"
  | "sin_anexos"
  | "enlaces_sin_verificar"
  | "restringido"
  | "sesion_requerida"
  | "error"
  | "disponible"
  | "parcial";

export interface DocumentQueryAttempt {
  status: "restricted" | "session_required" | "error" | "ok";
  at: string;
  detail?: string | null;
}

export interface AnexosInventario {
  anunciados: number | null;
  enlaces_registrados: number;
  estado: AnexosEstado;
  causa: string;
  fuente_conteo: "campo_anexos" | "texto_actuacion" | "descriptores" | null;
  intento: DocumentQueryAttempt | null;
}

function explicitCount(v: unknown): number | null {
  if (typeof v !== "number" && !(typeof v === "string" && /^\d+$/.test(v.trim()))) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function buildAnexosInventario(input: {
  anexos?: unknown;
  anotacion?: unknown;
  documentos?: Array<{ [key: string]: unknown; url?: string | null; gcs_url?: string | null }> | null;
  attempt?: DocumentQueryAttempt | null;
}): AnexosInventario {
  const text = clean(input.anotacion) ?? "";
  let anunciados = explicitCount(input.anexos);
  let fuente: AnexosInventario["fuente_conteo"] = anunciados !== null ? "campo_anexos" : null;
  if (anunciados === null) {
    const m = text.match(ANEXOS_RE) ?? text.match(ARCHIVOS_RE);
    if (m) {
      anunciados = Number(m[1]);
      fuente = "texto_actuacion";
    }
  }
  const docs = Array.isArray(input.documentos) ? input.documentos : null;
  const links = (docs ?? []).filter((d) => !!(d?.gcs_url || d?.url)).length;
  // Visible descriptors do not prove how many annexes the source announced.
  const attempt = input.attempt ?? null;

  let estado: AnexosEstado;
  let causa: string;
  if (attempt?.status === "restricted") {
    estado = "restringido";
    causa = `Consulta registrada el ${attempt.at}: el proveedor indica reserva.${attempt.detail ? " " + attempt.detail : ""}`;
  } else if (attempt?.status === "session_required") {
    estado = "sesion_requerida";
    causa = `Consulta registrada el ${attempt.at}: el proveedor exige sesión.${attempt.detail ? " " + attempt.detail : ""}`;
  } else if (attempt?.status === "error") {
    estado = "error";
    causa = `Consulta registrada el ${attempt.at} falló: ${attempt.detail ?? "sin detalle"}.`;
  } else if (links > 0) {
    estado = "enlaces_sin_verificar";
    causa = anunciados !== null
      ? `${links} de ${anunciados} anexo(s) con enlace registrado; contenido no verificado.`
      : `${links} enlace(s) registrado(s); contenido no verificado.`;
  } else if (anunciados === 0) {
    estado = "sin_anexos";
    causa = fuente === "campo_anexos"
      ? "El proveedor informa cero anexos."
      : "El texto de la actuación informa cero anexos.";
  } else {
    estado = "desconocido";
    causa = anunciados
      ? `La actuación anuncia ${anunciados} anexo(s); no hay registro de consulta documental ni enlaces.`
      : "Sin evidencia de consulta documental para esta actuación.";
  }
  return { anunciados, enlaces_registrados: links, estado, causa, fuente_conteo: fuente, intento: attempt };
}

// ─────────────── Enrichment (independent of anotación length) ───────────────

export interface IncomingAct {
  actuacion: string;
  anotacion: string | null;
  anexos: unknown;
  indice: unknown;
  documentos: Array<{ [key: string]: unknown; url?: string | null; gcs_url?: string | null }> | null;
}

export interface EnrichmentPlan {
  raw_data: Record<string, unknown>;
  event_summary?: string;
  healed_contamination: boolean;
  anotacion_grew: boolean;
}

/** JSON-value equality independent of object key order. jsonb returns keys in
 * its own order, so an order-sensitive comparison reported every stored
 * inventory as changed and rewrote unchanged rows on every sync. Keys holding
 * `undefined` are absent in JSON and are ignored, as JSON.stringify did. */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a !== 'object' || typeof b !== 'object') return JSON.stringify(a) === JSON.stringify(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]));
  }
  const ka = Object.keys(a).filter(k => (a as any)[k] !== undefined);
  const kb = Object.keys(b).filter(k => (b as any)[k] !== undefined);
  return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && sameJsonValue((a as any)[k], (b as any)[k]));
}
const same = sameJsonValue;

/**
 * Patch for a matched row. Origin components and inventory are refreshed on
 * every match; the anotación changes only when the origins are equivalent (or
 * the stored row carries no origin at all) and either:
 *  - the stored anotación belongs to a DIFFERENT origin than the row's own
 *    protected description (contamination) and the incoming one is the row's
 *    own → restored, previous value kept for audit; or
 *  - the incoming anotación is longer (legacy truncation backfill).
 */
/**
 * Historical contamination repair is OFF by default. It runs only when the
 * caller passes an explicit scope naming the provider and the approved act
 * ids (with a prior backup, per the repair plan). Normal sync never repairs.
 */
export interface HistoricalRepairScope {
  provider: "samai";
  approvedActIds: ReadonlySet<string>;
}

export function planEnrichment(
  row: CandidateRow,
  incoming: IncomingAct,
  relation: OriginRelation,
  now: string = new Date().toISOString(),
  opts: { provider?: string | null; repair?: HistoricalRepairScope | null; canonical?: (value: any) => string } = {},
): EnrichmentPlan | null {
  const repairAllowed = !!opts.repair &&
    (opts.provider ?? "").toLowerCase() === opts.repair.provider &&
    opts.repair.approvedActIds.has(row.id);
  const rd = { ...(row.raw_data ?? {}) } as Record<string, unknown>;
  const rowOrigin = originFromRow(row);
  const inOrigin = extractActOrigin({ indice: incoming.indice, anotacion: incoming.anotacion });
  // An index-only entry cannot enrich a known solicitud without a shared
  // non-conflicting component. This includes attachments and scalar metadata.
  if (relation !== 'equivalent' && (rowOrigin.key || inOrigin.key)) return null;
  const next: Record<string, unknown> = mergeAnexosObservation(rd, (incoming as IncomingAct & { anexos_observacion?: unknown }).anexos_observacion);

  if (relation === "equivalent" || !rowOrigin.key) {
    const merged = mergeOrigins(rowOrigin, inOrigin);
    next.origen_indice = merged.indice;
    next.origen_solicitud = merged.solicitud;
    next.origen_radicada_en = merged.radicada_en;
    next.origen_clave = merged.key;
  }

  const prevInv = (rd.anexos_inventario ?? null) as AnexosInventario | null;
  const documentos = mergeActDocumentos(row.documentos ?? rd.documentos, incoming.documentos, opts.canonical);
  if (documentos !== null) next.documentos = documentos;
  next.anexos_inventario = buildAnexosInventario({
    anexos: incoming.anexos ?? prevInv?.anunciados,
    anotacion: incoming.anotacion,
    documentos,
    attempt: prevInv?.intento ?? null,
  });

  let healed = false;
  let grew = false;
  let eventSummary: string | undefined;
  const newAnot = (incoming.anotacion ?? "").trim();
  const oldAnot = String(rd.anotacion ?? "").trim();
  const textAllowed = relation === "equivalent" || (!rowOrigin.key && relation === "indeterminate");
  if (textAllowed && newAnot) {
    const storedAnotOrigin = extractActOrigin({ anotacion: oldAnot });
    const contaminated = rowOrigin.key !== null &&
      compareOrigins(storedAnotOrigin, rowOrigin) === "conflict" &&
      compareOrigins(inOrigin, rowOrigin) === "equivalent";
    if (contaminated && !repairAllowed) {
      // Contaminated history is left untouched (no text change, no novedad)
      // until an approved, backed-up repair names this row explicitly.
    } else if (contaminated) {
      next.anotacion = newAnot;
      next.anotacion_reparada = { en: now, anterior: oldAnot, motivo: "anotacion_de_otro_origen" };
      healed = true;
    } else if (
      newAnot.length > oldAnot.length ||
      (oldAnot.endsWith("…") && newAnot.length >= oldAnot.length - 1)
    ) {
      next.anotacion = newAnot;
      grew = true;
    }
    if (healed || grew) {
      eventSummary = `${incoming.actuacion}${newAnot ? " - " + newAnot : ""}`.slice(0, 500);
    }
  }

  if (same(next, rd) && !eventSummary) return null;
  return { raw_data: next, event_summary: eventSummary, healed_contamination: healed, anotacion_grew: grew };
}

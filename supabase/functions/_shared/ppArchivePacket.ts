import { hasUnaccreditedAssociationFlag, plausibleCivilDate } from './ppDateRoles.ts';

const ARCHIVE_PACKET = 'ROLLING_ARCHIVE_CASE_PACKET';
const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const BUCKET = 'https://storage.googleapis.com/andromeda-pp-documentos-2026';
const PROXY = 'https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/';

export function isPPArchivePacket(raw: any): boolean {
  return raw?.estado?.identidad_planilla?.seleccion === ARCHIVE_PACKET ||
    raw?.documento_atribucion?.identidad_planilla?.seleccion === ARCHIVE_PACKET;
}

const isDay = (day: unknown): day is string => typeof day === 'string' && plausibleCivilDate(day) === day;

function nativeOriginal(value: string): boolean {
  if (typeof value !== 'string') return false;
  const url = URL.parse(value);
  if (url?.origin !== 'https://publicacionesprocesales.ramajudicial.gov.co' ||
      url.username || url.password || url.hash) return false;
  if (url.pathname === '/c/document_library/get_file') {
    return /^\d+$/.test(url.searchParams.get('groupId') ?? '') && UUID.test(url.searchParams.get('uuid') ?? '');
  }
  const parts = url.pathname.split('/');
  return parts[1] === 'documents' && /^\d+$/.test(parts[2] ?? '') && UUID.test(parts[5] ?? '');
}

function orderedPages(value: unknown, limit: number): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((p, i) =>
    Number.isSafeInteger(p) && p > 0 && p <= limit && (i === 0 || value[i - 1] < p));
}

/** An archive packet proves a dated state and its ruling for one case.
 * The wrapper article's date never becomes the printed sheet's publication date. */
export function ppArchivePacket(raw: any, expectedRadicado: string | null | undefined) {
  const state = raw?.estado;
  const evidence = raw?.documento_atribucion;
  const proof = evidence?.identidad_planilla;
  const stateProof = state?.identidad_planilla;
  const row = evidence?.fila_estado;
  const article = String(state?.article_id ?? '');
  const printed = state?.fecha_fijacion_impresa;
  const number = String(state?.numero ?? '');
  const portalDate = proof?.fecha_publicacion_articulo;
  const rulingDay = raw?.fecha_providencia_impresa;
  if (!expectedRadicado || !/^\d{23}$/.test(expectedRadicado) ||
      proof?.seleccion !== ARCHIVE_PACKET || stateProof?.seleccion !== ARCHIVE_PACKET ||
      proof.radicado !== expectedRadicado || evidence.radicado !== expectedRadicado ||
      hasUnaccreditedAssociationFlag(evidence.asociacion_no_acreditada) ||
      !/^\d+$/.test(article) || proof.article_id !== article || stateProof.article_id !== article ||
      proof.sha256_original !== stateProof.sha256_original || proof.url_documento !== stateProof.url_documento ||
      state?.despacho_consultado !== expectedRadicado.slice(0, 12) ||
      proof.printed_court_identity !== `native:${state.despacho_consultado}` ||
      !isDay(printed) || proof.fecha_documento !== printed || !isDay(rulingDay) || rulingDay > printed ||
      state.fecha_publicacion_portal !== null || !isDay(portalDate) ||
      !/^\d{1,4}$/.test(number) || !/^\d{1,4}$/.test(proof.numero_documento ?? '') ||
      !/^\d{1,4}$/.test(proof.numero_publicacion ?? '') || Number(proof.numero_documento) !== Number(number) ||
      (Number(proof.numero_publicacion) === Number(number) &&
        (!isDay(proof.fecha_estado_declarada) || proof.fecha_estado_declarada === printed)) ||
      !SHA256.test(proof.sha256_original ?? '') || !nativeOriginal(proof.url_documento) ||
      row?.metodo !== 'celdas_identidad_completa' || row?.article_id !== article ||
      String(row?.identidad_celda ?? '').replace(/[\s.\-–—/]/g, '') !== expectedRadicado ||
      ![row?.pagina, row?.tabla, row?.fila].every(n => Number.isSafeInteger(n) && n > 0) ||
      row.id_origen !== `${article}:p${row.pagina}:t${row.tabla}:r${row.fila}` ||
      row.fecha_celda !== rulingDay.split('-').reverse().join('/')) return null;
  const originalURL = `${BUCKET}/${expectedRadicado}/raw/estados/${proof.sha256_original}.pdf`;
  const original = Array.isArray(evidence.originales) && evidence.originales.find((doc: any) =>
    doc?.tipo === 'paquete_estado_providencias' && doc?.url_original === originalURL &&
    doc?.url_origen === proof.url_documento && doc?.lectura_comprobada === true && doc?.sha256_original === proof.sha256_original);
  const length = original?.paginas_renderizadas;
  const statePages = proof.paginas_estado;
  const rulingPages = proof.paginas_providencia;
  if (!Number.isSafeInteger(length) || length < 2 || length > 1000 ||
      !orderedPages(statePages, length) || statePages.length !== 1 || statePages[0] !== row.pagina ||
      !orderedPages(rulingPages, length) || rulingPages[0] <= row.pagina ||
      rulingPages.some((p, i) => i > 0 && rulingPages[i - 1] + 1 !== p) ||
      !Array.isArray(raw.documentos_pdf) || raw.documentos_pdf.length !== 2) return null;
  const docs = [
    { kind: 'estado', directory: 'tabla_estados', gcs: raw.gcs_url_tabla, day: printed, pages: statePages },
    { kind: 'auto', directory: 'autos', gcs: raw.gcs_url_auto, day: rulingDay, pages: rulingPages },
  ].map(({ kind, directory, gcs, day, pages }) => {
    const doc = raw.documentos_pdf.find((item: any) => item?.tipo === kind);
    const sha = doc?.hash_documento;
    const key = `${expectedRadicado}/${directory}/${sha}.pdf`;
    const proxy = PROXY + btoa(key).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    return SHA256.test(sha ?? '') && gcs === `${BUCKET}/${key}` && doc?.pdf_url === proxy &&
      doc?.fecha === day && doc.copia_derivada === true && doc.url_original === originalURL &&
      orderedPages(doc.paginas_fuente, length) && doc.paginas_fuente.length === pages.length &&
      doc.paginas_fuente.every((p: number, i: number) => p === pages[i])
      ? { kind, proxy, gcs, sha, key } : null;
  });
  if (!docs[0] || !docs[1]) return null;
  return {
    article, printed, number, portalDate, portalNumber: String(proof.numero_publicacion),
    identity: `${article}/estado/${printed}/${Number(number)}`, documents: [docs[0], docs[1]],
  };
}

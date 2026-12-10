import { isAndromedaCopyUrl, type FetchLike } from "../act-attachments-inventory";
import type { readEstadoPdf } from "../../../supabase/functions/_shared/estadoPdfReading";

const CPNU = "https://consultaprocesos.ramajudicial.gov.co:448/api/v2";
const CPNU_BUCKET = "https://storage.googleapis.com/andromeda-cpnu-documentos-2026/cpnu/";
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_TEXT = 36_000;

type Row = Record<string, unknown>;
type ReadPdf = typeof readEstadoPdf;
type Act = {
  id: string;
  work_item_id: string;
  source?: string;
  source_radicado?: string | null;
  act_date?: string;
  is_archived?: boolean;
  raw_data?: Row | null;
  documentos?: unknown;
};

function rows(value: unknown): Row[] {
  const items = Array.isArray(value) ? value : [value];
  return items.filter((item): item is Row => !!item && typeof item === "object" && !Array.isArray(item));
}

function nativeId(value: unknown): string | null {
  const string = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof string === "string" && /^[1-9]\d{0,17}$/.test(string) ? string : null;
}

async function fetchBounded(fetchImpl: FetchLike, url: string, limit: number, headers?: HeadersInit) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8_000);
  try {
    const response = await fetchImpl(url, { headers, redirect: "error", signal: abort.signal });
    if (response.status !== 200 || response.headers.has("content-range")) {
      await response.body?.cancel().catch(() => {});
      throw new Error("HTTP_" + response.status);
    }
    if (!response.body || Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel().catch(() => {});
      throw new Error("RESPUESTA_FUERA_DE_LIMITE");
    }
    const chunks: Uint8Array[] = [];
    const reader = response.body.getReader();
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new Error("RESPUESTA_FUERA_DE_LIMITE");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

function json(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(bytes));
}

type Document = { id: string; nombre: string; copia: string | null };
type CpnuRead = { baseUrl: string; snapshotUrl?: string; apiKey?: string };

function matchingCopy(candidate: Row, radicado: string, nativeAct: string, id: string) {
  const url = candidate.gcs_url ?? candidate.url;
  return isAndromedaCopyUrl(url) && url.startsWith(CPNU_BUCKET + radicado + "/" + nativeAct + "/" + id + "_")
    ? url : null;
}

async function cpnuDocuments(
  act: Act, radicado: string, sequence: string, fetchImpl: FetchLike,
  cpnuRead: CpnuRead, requestedId?: string,
) {
  const headers = cpnuRead.apiKey ? { "X-API-Key": cpnuRead.apiKey } : undefined;
  const stored = json(await fetchBounded(fetchImpl,
    cpnuRead.baseUrl.replace(/\/+$/, "") + "/work-items/" + encodeURIComponent(act.work_item_id) + "/actuaciones",
    4 * 1024 * 1024, headers,
  ));
  const list = rows(stored)[0];
  if (list?.ok !== true || !Array.isArray(list.actuaciones)) throw new Error("LECTURA_CPNU_INCOMPLETA");

  // CPNU stores the sequence separately from the identifier for document lookup.
  // Rebind via the stored provider row for this exact case, sequence and date.
  const matches = rows(list.actuaciones).filter((item) => (
    (item.radicado_23 ?? item.llave_proceso) === radicado
    && nativeId(item.cons_actuacion) === sequence
    && String(item.fecha_actuacion ?? "").slice(0, 10) === act.act_date
  ));
  let match = matches.length === 1 ? matches[0] : null;
  const nativeCase = nativeId(act.raw_data?._idProceso);
  if (!match && cpnuRead.snapshotUrl && nativeCase) {
    // The case registry and the collector's stored snapshot are separate.
    // This GET reuses the existing observation, never starting a new scrape.
    const snapshotUrl = new URL(cpnuRead.snapshotUrl);
    snapshotUrl.searchParams.set("numero_radicacion", radicado);
    const snapshot = rows(json(await fetchBounded(fetchImpl, snapshotUrl.href, 4 * 1024 * 1024, headers)))[0];
    if (snapshot?.found !== true || snapshot.restringido === true) throw new Error("SNAPSHOT_CPNU_NO_DISPONIBLE");
    const nested = rows(snapshot.data)[0];
    const candidates = rows(nested?.actuaciones ?? snapshot.actuaciones).filter((item) => (
      item.llaveProceso === radicado
      && nativeId(item._idProceso) === nativeCase
      && nativeId(item.consActuacion) === sequence
      && String(item.fechaActuacion ?? "").slice(0, 10) === act.act_date
    ));
    if (candidates.length === 1) {
      match = {
        id_reg_actuacion: candidates[0].idRegActuacion,
        con_documentos: candidates[0].conDocumentos,
        documentos: candidates[0].documentos,
      };
    }
  }
  if (!match) throw new Error("ACTUACION_CPNU_NO_ATRIBUIDA");
  const nativeAct = nativeId(match.id_reg_actuacion);
  if (!nativeAct) throw new Error("ID_CPNU_NO_DISPONIBLE");

  const copies = [...rows(match.documentos), ...rows(act.documentos)];
  const documents = new Map<string, Document>();
  for (const item of copies) {
    const id = nativeId(item.id_reg_documento ?? item.id);
    if (!id || nativeId(item.id_reg_actuacion) !== nativeAct || nativeId(item.cons_actuacion) !== sequence
      || item.radicado !== radicado) continue;
    const name = String(item.nombre ?? id);
    if (String(item.tipo ?? "").toLowerCase() !== "pdf" && !/\.pdf$/i.test(name)) continue;
    const copy = matchingCopy(item, radicado, nativeAct, id) ?? documents.get(id)?.copia ?? null;
    documents.set(id, { id, nombre: name.slice(0, 180), copia: copy });
  }
  // The stored flag can be false even when the provider serves attachments.
  // Check the official inventory for this already identified act without a sync.
  if (documents.size === 0 || (requestedId && !documents.has(requestedId))) {
    const result = json(await fetchBounded(fetchImpl, CPNU + "/Proceso/DocumentosActuacion/" + nativeAct, 512 * 1024));
    if (!Array.isArray(result)) throw new Error("INVENTARIO_CPNU_NO_VERIFICABLE");
    if (result.length === 0 && documents.size === 0 && match.con_documentos !== true) {
      return { nativeAct, documents, noAttachments: true };
    }
    let matchedInventory = false;
    for (const item of rows(result)) {
      const id = nativeId(item.idRegDocumento);
      if (!id || nativeId(item.consActuacion) !== sequence) continue;
      matchedInventory = true;
      const name = String(item.nombre ?? id);
      if (String(item.tipo ?? "").toLowerCase() !== "pdf" && !/\.pdf$/i.test(name)) continue;
      documents.set(id, { id, nombre: name.slice(0, 180), copia: documents.get(id)?.copia ?? null });
    }
    if (!matchedInventory) throw new Error("INVENTARIO_CPNU_NO_VERIFICABLE");
  }
  return { nativeAct, documents, noAttachments: false };
}

type ReadingRequest = { documento_id?: string; pagina?: number; limite_paginas?: number };

export async function readCpnuActPdf(args: {
  act: Act;
  radicado: unknown;
  request: ReadingRequest;
  fetchImpl: FetchLike;
  cpnuRead: CpnuRead;
  readPdf: ReadPdf;
}) {
  const { act, radicado, request, fetchImpl, cpnuRead, readPdf } = args;
  const sequence = nativeId(act.raw_data?.origen_indice ?? act.raw_data?.indice);
  if (act.source !== "cpnu" || act.is_archived || !sequence || !act.act_date ||
      typeof radicado !== "string" || !/^\d{23}$/.test(radicado) || act.source_radicado !== radicado) {
    return { estado: "identidad_cpnu_no_verificada" };
  }
  let step = "inventario";
  try {
    const { nativeAct, documents, noAttachments } = await cpnuDocuments(
      act, radicado, sequence, fetchImpl, cpnuRead, request.documento_id,
    );
    const encontrados = [...documents.values()].map(({ id, nombre }) => ({ documento_id: id, nombre }));
    const id = request.documento_id ?? (documents.size === 1 ? encontrados[0].documento_id : undefined);
    const doc = id ? documents.get(id) : undefined;
    if (!doc) return {
      estado: request.documento_id ? "documento_no_asociado"
        : documents.size ? "seleccione_documento" : noAttachments ? "sin_documentos" : "sin_documentos_pdf",
      documentos: encontrados,
    };

    const original = CPNU + "/Descarga/Documento/" + doc.id;
    let url = doc.copia ?? original;
    step = "descarga";
    let bytes: Uint8Array;
    try {
      bytes = await fetchBounded(fetchImpl, url, MAX_PDF_BYTES);
    } catch (error) {
      if (url === original) throw error;
      url = original;
      bytes = await fetchBounded(fetchImpl, url, MAX_PDF_BYTES);
    }
    step = "lectura";
    const start = request.pagina ?? 1;
    const limit = request.limite_paginas ?? 8;
    const window = Array.from({ length: limit }, (_, i) => start + i);
    // Read page one as well so later page requests still verify the same case.
    const pdf = await readPdf(bytes, [...new Set([1, ...window])]);
    const texts = pdf.pageTexts ?? [];
    const pdfHasCase = new RegExp("(?<!\\d)" + radicado.split("").join("[\\s.\\u2010-\\u2015-]*") + "(?!\\d)");
    if (!texts.slice(0, 1).some((text) => pdfHasCase.test(text))) {
      return { estado: "radicado_no_cotejado_en_pdf", documento_id: doc.id };
    }
    if (start > pdf.pages) return { estado: "pagina_fuera_de_rango", paginas_totales: pdf.pages };
    const paginas = [];
    let chars = 0;
    for (const pagina of window.filter((n) => n <= pdf.pages)) {
      const text = texts[pagina - 1] ?? "";
      if (chars + text.length > MAX_RESPONSE_TEXT && paginas.length) break;
      const texto = text.slice(0, MAX_RESPONSE_TEXT);
      chars += texto.length;
      paginas.push({ pagina, texto, texto_truncado: texto.length < text.length });
    }
    const next = start + paginas.length;
    const complete = start === 1 && next > pdf.pages && paginas.every((page) => page.texto.trim() && !page.texto_truncado);
    return {
      estado: complete ? "leido" : "lectura_parcial",
      radicado,
      id_actuacion_cpnu: nativeAct,
      documento_id: doc.id,
      nombre: doc.nombre,
      enlace_pdf: url,
      procedencia: url === original ? "original_cpnu" : "copia_andromeda",
      sha256: pdf.sha256,
      bytes: pdf.bytes,
      paginas_totales: pdf.pages,
      paginas,
      pagina_siguiente: next <= pdf.pages ? next : null,
      lectura_completa: complete,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "";
    const code = /^[A-Z0-9_]{3,90}$/.test(detail) ? detail : "NO_VERIFICADO";
    return { estado: "lectura_no_disponible", etapa: step, motivo: code };
  }
}

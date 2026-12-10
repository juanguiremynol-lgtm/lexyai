import { describe, expect, it, vi } from "vitest";
import { readCpnuActPdf } from "../lib/mcp/cpnu-act-pdf";
import { getActAttachments } from "../lib/mcp/act-attachments-core";

const radicado = "01234567890120260012300";
const act = {
  id: "act-uuid",
  work_item_id: "matter-uuid",
  source: "cpnu",
  source_radicado: radicado,
  act_date: "2026-12-09",
  raw_data: { origen_indice: "128894346", _idProceso: "4567" },
  documentos: [],
};
const upstream = {
  radicado_23: radicado,
  cons_actuacion: "128894346",
  id_reg_actuacion: "12345",
  fecha_actuacion: "2026-12-09T00:00:00",
  con_documentos: true,
  documentos: [],
};
const descriptor = { idRegDocumento: 67890, consActuacion: 128894346, nombre: "Auto.pdf", tipo: "pdf" };

function setup(upstreamRows = [upstream], inventory = [descriptor], texts = [
  "Radicado: 012345678901-2026-00123-00", "RESUELVE: confirmar.",
]) {
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "https://cpnu-read.example/work-items/matter-uuid/actuaciones") {
      expect(new Headers(init?.headers).get("X-API-Key")).toBe("read-key");
      return Response.json({ ok: true, actuaciones: upstreamRows });
    }
    expect(new Headers(init?.headers).has("X-API-Key")).toBe(false);
    if (url.endsWith("/DocumentosActuacion/12345")) return Response.json(inventory);
    if (url.endsWith("/Descarga/Documento/67890")) return new Response("%PDF-verified-fixture%%EOF");
    throw new Error("Unexpected fetch to " + url);
  });
  const readPdf = vi.fn(async (bytes: Uint8Array) => ({
    sha256: "a".repeat(64), bytes: bytes.length, pages: texts.length, pagesRead: texts.length,
    textSha256: "b".repeat(64), method: "fixture", pageTexts: texts,
  }));
  const args = { act, radicado, request: {}, fetchImpl, readPdf, cpnuRead: { baseUrl: "https://cpnu-read.example", apiKey: "read-key" } };
  return { args, fetchImpl, readPdf };
}

describe("CPNU PDF reading via MCP", () => {
  it("recovers exact native documents missing from the application inventory and returns page text", async () => {
    const { args, fetchImpl, readPdf } = setup();
    expect(await readCpnuActPdf(args)).toMatchObject({
      estado: "leido", documento_id: "67890", id_actuacion_cpnu: "12345", procedencia: "original_cpnu",
      paginas_totales: 2, paginas: [{ pagina: 1 }, { pagina: 2, texto: "RESUELVE: confirmar." }],
      lectura_completa: true, pagina_siguiente: null,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(readPdf).toHaveBeenCalledWith(expect.any(Uint8Array), [1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("returns a continuation while retaining a page-one identity check", async () => {
    const { args, readPdf } = setup();
    expect(await readCpnuActPdf({ ...args, request: { limite_paginas: 1 } }))
      .toMatchObject({ estado: "lectura_parcial", pagina_siguiente: 2, lectura_completa: false });
    expect(await readCpnuActPdf({ ...args, request: { pagina: 2, limite_paginas: 1 } }))
      .toMatchObject({ estado: "lectura_parcial", paginas: [{ pagina: 2 }], pagina_siguiente: null });
    expect(readPdf).toHaveBeenLastCalledWith(expect.any(Uint8Array), [1, 2]);
  });

  it("does not select a same-number act on a different instance or ambiguous matching rows", async () => {
    for (const upstreamRows of [[{ ...upstream, radicado_23: radicado.slice(0, -2) + "01" }], [upstream, upstream]]) {
      const { args, fetchImpl } = setup(upstreamRows);
      expect(await readCpnuActPdf(args)).toMatchObject({ estado: "lectura_no_disponible", motivo: "ACTUACION_CPNU_NO_ATRIBUIDA" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("reuses a stored collector snapshot when the case registry lacks the act", async () => {
    const { args, fetchImpl } = setup([]);
    const snapshot = {
      found: true,
      actuaciones: [{
        llaveProceso: radicado, consActuacion: 128894346, idRegActuacion: 12345,
        _idProceso: 4567, fechaActuacion: "2026-12-09T00:00:00", conDocumentos: false,
      }],
    };
    const read = (caseId: number) => readCpnuActPdf({
      ...args,
      cpnuRead: { ...args.cpnuRead, snapshotUrl: "https://cpnu-jobs.example/snapshot" },
      fetchImpl: async (url, init) => url === "https://cpnu-jobs.example/snapshot?numero_radicacion=" + radicado
        ? Response.json({ ...snapshot, actuaciones: [{ ...snapshot.actuaciones[0], _idProceso: caseId }] })
        : fetchImpl(url, init),
    });
    expect(await read(4568)).toMatchObject({ estado: "lectura_no_disponible", motivo: "ACTUACION_CPNU_NO_ATRIBUIDA" });
    expect(await read(4567)).toMatchObject({ estado: "leido", documento_id: "67890" });
  });

  it("does not use a document id from the caller to fetch a different document", async () => {
    const { args, fetchImpl } = setup();
    expect(await readCpnuActPdf({ ...args, request: { documento_id: "98989" } }))
      .toMatchObject({ estado: "documento_no_asociado" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps no attachments distinct from an unavailable inventory", async () => {
    const zero = setup([{ ...upstream, con_documentos: false }], []);
    expect(await readCpnuActPdf(zero.args)).toMatchObject({ estado: "sin_documentos" });
    expect(zero.fetchImpl).toHaveBeenCalledTimes(2);
    const missing = setup([upstream], []);
    expect(await readCpnuActPdf(missing.args)).toMatchObject({ estado: "lectura_no_disponible", motivo: "INVENTARIO_CPNU_NO_VERIFICABLE" });
  });

  it("withholds PDF content if the downloaded document identifies another case", async () => {
    const { args } = setup([upstream], [descriptor], ["Radicado: 012345678901-2026-00999-00"]);
    expect(await readCpnuActPdf(args)).toEqual({ estado: "radicado_no_cotejado_en_pdf", documento_id: "67890" });
  });

  it("supports an older tool schema with both verified case identifiers, without changing inventory-only calls", async () => {
    const { args, fetchImpl } = setup();
    const sb = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: act }) }) }) }) };
    const resolveWorkItem = async () => ({ item: { id: act.work_item_id, radicado_digits: radicado }, error: null });
    const core = { sb, resolveWorkItem, fetchImpl, act_id: act.id, work_item_id: act.work_item_id,
      lectura: { cpnuRead: args.cpnuRead, readPdf: args.readPdf, request: {} } };
    expect(await getActAttachments(core)).toMatchObject({ ok: true });
    expect(await getActAttachments({ ...core, radicado, leer_pdf: false })).toMatchObject({ ok: true });
    expect(await getActAttachments({ ...core, radicado: radicado.slice(0, -2) + "01" })).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await getActAttachments({ ...core, radicado })).toMatchObject({
      ok: true, data: { lectura_pdf: { estado: "leido", documento_id: "67890" } },
    });
  });
});

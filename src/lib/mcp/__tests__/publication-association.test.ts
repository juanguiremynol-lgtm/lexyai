import { beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({
  results: {} as Record<string, { data: Record<string, unknown>[] | null; error: { message: string } | null }>,
  queries: {} as Record<string, Record<string, any>>,
  rpc: vi.fn(), radicado: "12345678901234567890101",
}));
vi.mock("@lovable.dev/mcp-js", () => ({ defineTool: (value: unknown) => value }));
vi.mock("../shared", () => ({
  requireAuth: () => null,
  resolveWorkItem: async () => ({ item: { id: "synthetic-matter", radicado: mock.radicado } }),
  sbForUser: () => ({ rpc: mock.rpc, from: (table: string) => {
    const q: Record<string, any> = {};
    for (const method of ["select", "eq", "or", "order", "limit", "range", "gte", "lt", "in", "is"]) q[method] = vi.fn(() => q);
    q.then = (resolve: (v: unknown) => unknown) => resolve(mock.results[table] ?? { data: [], error: null });
    mock.queries[table] = q;
    return q;
  } }),
  errorResult: (message: string) => ({ isError: true, message }),
  textResult: (text: string, data: unknown) => ({ text, structuredContent: data }),
  bogotaDayStartUTC: (day: string, plus = 0) => `${day}:${plus}`,
  bogotaToday: () => "2026-11-05",
}));
import list from "../tools/list-publicaciones";
import detail from "../tools/get-work-item";
import recent from "../tools/list-recent-estados";
import today from "../tools/get-estados-hoy";
import { publicationAssociation } from "../publication-association";
const ctx = {} as never;
const flag = { causa: "private third-party narrative", fuente: "official check", articulo: "123",
  sha256_original_providencia: "a".repeat(64), texto_auto: "private body" };
beforeEach(() => {
  vi.clearAllMocks(); mock.results = {}; mock.queries = {};
  mock.rpc.mockResolvedValue({ data: [], error: null });
});
describe("publication association through real MCP handlers", () => {
  it.each([["fila_planilla_pdf",3],["dato_proveedor",null]])("reports the current original and distinguishes %s", async (source,page) => {
    mock.results.work_item_publicaciones = {data:[{id:"a",fecha_providencia:"2024-03-01T12:00:00Z"}],error:null};
    mock.rpc.mockImplementation(async name => name === "pp_current_reviewed_order_dates" ? {data:[{
      publication_id:"a",article:"123",printed_order_date:"2024-03-01",compared_date:"2024-03-02",
      compared_source:source,sheet_page:page,sheet_sha256:page?"a".repeat(64):null,order_sha256:"b".repeat(64),reviewed_at:"2024-04-01",
    }],error:null} : {data:null,error:{message:"unavailable prefix"}});
    const result = await list.handler({id:"synthetic-matter"} as never,ctx) as any;
    expect(result.structuredContent.publicaciones[0]).toMatchObject({
      fecha_providencia:"2024-03-01T12:00:00Z",fecha_auto_encabezado:"2024-03-01",
      fecha_auto_encabezado_estado:"detectada",cotejo_fecha_documental_estado:"verificado",
      discrepancia_fecha_providencia:{fecha_estructurada:"2024-03-02",fecha_providencia_actual:"2024-03-01",
        fecha_encabezado:"2024-03-01",procedencia_estructurada:source,pagina_planilla:page,pagina_auto:1},
    });
  });
  it.each([list, detail, recent, today])("preserves the registered date and exposes only documentary readings of that publication", async tool => {
    const evidence = { publication_id:"a", original_sha256:"a".repeat(64), first_page:8, last_page:9,
      printed_fixation:"2026-10-22", recorded_fixation:"2026-10-21", observed_at:"2026-11-13T17:00:00Z", source_article:"1234",
      source_url:"https://storage.googleapis.com/andromeda-pp-documentos-2026/12345678901234567890123/raw/estados/list.pdf" };
    mock.results.work_item_publicaciones = { data:[
      { id:"a", fecha_fijacion:"2026-10-21", printed_observations:[evidence,{...evidence,publication_id:"other"}] },
      { id:"b", fecha_fijacion:"2026-10-05", printed_observations:[] }
    ],error:null };
    const result = await tool.handler({id:"synthetic-matter"} as never,ctx) as any;
    const data = result.structuredContent;
    const rows = data.publicaciones ?? data.recent_estados ?? data.estados;
    expect(rows[0].fecha_fijacion).toBe("2026-10-21");
    expect(rows[0].cotejos_documentales).toHaveLength(1);
    expect(rows[0].cotejos_documentales[0]).toMatchObject({fijacion_impresa:"2026-10-22",fijacion_registrada_al_cotejo:"2026-10-21",
      fuente:"estado_pdf_archivado", pagina_desde:8,pagina_hasta:9, modifica_terminos:false,consulta_nueva_al_portal:false});
    expect(rows[1].cotejos_documentales).toBeUndefined();
    expect(mock.queries.work_item_publicaciones.select.mock.calls[0][0]).toContain("publication_printed_date_observations(");
  });
  it("exposes a conflicting title date alongside the stored order date", async () => {
    mock.results.work_item_publicaciones = { data: [{ id: "a", title: "Providencia Auto.pdf — 09/10/2026", fecha_providencia: "2026-10-06T12:00:00Z" }], error: null };
    const result = await list.handler({ id: "synthetic-matter" } as never, ctx) as any;
    expect(result.structuredContent.publicaciones[0].discrepancia_fecha_titulo)
      .toEqual({ fecha_titulo: "2026-10-09", fecha_providencia: "2026-10-06" });
  });
  it.each([list, detail, recent, today])("exposes flagged history without promoting normal rows or leaking flag bodies", async (tool) => {
    mock.results.work_item_publicaciones = { data: [
      { id: "flagged", fecha_fijacion: "2026-10-15", association_flag: flag },
      { id: "normal", fecha_fijacion: "2026-10-14", association_flag: null },
    ], error: null };
    const result = await tool.handler({ id: "synthetic-matter" } as never, ctx) as any;
    const payload = result.structuredContent;
    const rows = payload.publicaciones ?? payload.recent_estados ?? payload.estados;
    expect(rows.map((r: any) => r.calidad_asociacion.acreditada)).toEqual([false, null]);
    expect(rows[0].calidad_asociacion.sha256_original_providencia).toBe("a".repeat(64));
    expect(payload.resumen_publicaciones).toMatchObject({ registros_crudos: 2, asociacion_no_acreditada: 1, ultimo_estado_acreditado: null });
    if (tool === detail) expect(payload.cobertura_historica.estado).toBe("NO_EVALUADA_EN_ESTA_CONSULTA");
    expect(JSON.stringify(payload)).not.toContain("private");
    const selection = mock.queries.work_item_publicaciones.select.mock.calls[0][0];
    expect(selection).toContain("association_flag:raw_data->asociacion_no_acreditada");
    expect(selection.split(",").map((s: string) => s.trim())).not.toContain("raw_data");
  });
  it("keeps legitimate 00/01 streams; suffix mismatch is not a quality flag", async () => {
    mock.results.work_item_publicaciones = { data: [
      { id: "stream00", association_flag: null, source: "publicaciones" },
      { id: "stream01", association_flag: null, source: "publicaciones" },
    ], error: null };
    const result = await list.handler({ id: "synthetic-matter" } as never, ctx) as any;
    expect(result.structuredContent.publicaciones.map((r: any) => r.id)).toEqual(["stream00", "stream01"]);
    expect(result.structuredContent.publicaciones.every((r: any) => !r.asociacion_no_acreditada)).toBe(true);
    expect(mock.queries.work_item_publicaciones.eq.mock.calls).toEqual([["work_item_id", "synthetic-matter"]]);
    for (const suffix of ["00", "01"]) expect(publicationAssociation({ association_flag: null }, mock.radicado.slice(0, 21) + suffix).calidad_asociacion.acreditada).toBeNull();
  });
  it("bounds page before header RPC, exposes continuation and never filters flagged rows after pagination", async () => {
    mock.results.work_item_publicaciones = { data: [
      { id: "a", association_flag: flag }, { id: "b", association_flag: null }, { id: "lookahead", association_flag: flag },
    ], error: null };
    const result = await list.handler({ id: "synthetic-matter", limit: 2, offset: 4 } as never, ctx) as any;
    expect(mock.queries.work_item_publicaciones.range).toHaveBeenCalledWith(4, 6);
    expect(result.structuredContent).toMatchObject({ has_more: true, next_offset: 6 });
    expect(result.structuredContent.publicaciones.map((r: any) => r.id)).toEqual(["a", "b"]);
    expect(mock.rpc).toHaveBeenCalledWith("publicacion_auto_text_prefix", { p_ids: ["a", "b"] });
  });
  it("marks the final page, including empty pages, without fabricating totals", async () => {
    const result = await list.handler({ id: "synthetic-matter", limit: 1, offset: 10 } as never, ctx) as any;
    expect(result.structuredContent).toMatchObject({ has_more: false, next_offset: null, resumen_publicaciones: { registros_crudos: 0, alcance: "pagina_devuelta" } });
    expect(mock.rpc).not.toHaveBeenCalled();
  });
  it.each([list, detail, recent, today])("returns publication read errors instead of empty/accredited history", async (tool) => {
    mock.results.work_item_publicaciones = { data: null, error: { message: "synthetic read failure" } };
    const result = await tool.handler({ id: "synthetic-matter" } as never, ctx) as any;
    expect(result.isError).toBe(true); expect(result.message).toContain("synthetic read failure");
    expect(result.structuredContent).toBeUndefined();
  });
  it.each([recent, today])("does not hide matter enrichment errors", async (tool) => {
    mock.results.work_item_publicaciones = { data: [{ id: "a", work_item_id: "synthetic-matter", association_flag: flag }], error: null };
    mock.results.work_items = { data: null, error: { message: "synthetic identity read error" } };
    const result = await tool.handler({} as never, ctx) as any;
    expect(result.isError).toBe(true); expect(result.message).toContain("synthetic identity read error");
  });
  it("preserves flag despite date-prefix failure and reports date not verifiable", async () => {
    mock.results.work_item_publicaciones = { data: [{ id: "a", association_flag: flag }], error: null };
    mock.rpc.mockResolvedValue({ data: null, error: { message: "synthetic prefix error" } });
    const result = await list.handler({ id: "synthetic-matter" } as never, ctx) as any;
    expect(result.structuredContent.publicaciones[0]).toMatchObject({ asociacion_no_acreditada: true, fecha_auto_encabezado_estado: "no_verificable" });
  });
});

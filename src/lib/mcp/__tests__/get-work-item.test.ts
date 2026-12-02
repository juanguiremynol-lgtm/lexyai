import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  item: { id: "synthetic-matter" } as Record<string, unknown>,
  acts: [] as Record<string, unknown>[],
  actError: null as { message: string } | null,
  enrollment: [] as {provider_key: string}[],
  enrollmentError: null as { message: string } | null,
  checks: [] as Record<string, unknown>[],
  order: vi.fn(),
}));

vi.mock("@lovable.dev/mcp-js", () => ({ defineTool: (value: unknown) => value }));
vi.mock("../shared", () => ({
  requireAuth: () => null,
  resolveWorkItem: async () => ({ item: mock.item }),
  sbForUser: () => ({
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: () => query,
        or: () => query,
        order: (column: string, options: unknown) => {
          if (table === "work_item_acts") mock.order(column, options);
          return query;
        },
        limit: () => Promise.resolve(table === "work_item_acts"
          ? { data: mock.acts, error: mock.actError }
          : table === "work_item_provider_enrollment"
            ? { data: mock.enrollment, error: mock.enrollmentError }
            : { data: table === "work_item_sync_timeline" ? mock.checks : [], error: null }),
      };
      return query;
    },
  }),
  errorResult: (message: string) => ({ isError: true, message }),
  textResult: (text: string, data: unknown) => ({ text, structuredContent: data }),
}));

import tool from "../tools/get-work-item";

const ctx = {} as never;

beforeEach(() => {
  mock.item = {
    id: "synthetic-matter",
    last_action_date: "2026-10-29T00:00:00Z",
    last_action_description: "Resumen anterior",
  };
  mock.acts = [];
  mock.actError = null;
  mock.enrollment = [];
  mock.enrollmentError = null;
  mock.checks = [];
  mock.order.mockClear();
});

describe("get_work_item latest stored actuación", () => {
  it("reports the stored November 17 action and retains the older matter summary separately", async () => {
    const memorial = { id: "memorial", act_date: "2026-11-17", description: "Memorial presentado", source: "samai" };
    mock.acts = [memorial, { id: "undated", act_date: null, description: "Sin fecha" }];

    const result = await tool.handler({ id: "synthetic-matter", verbose: true } as never, ctx);

    expect(result).toMatchObject({ structuredContent: {
      resumen: {
        ultima_actuacion: "2026-11-17",
        ultima_actuacion_descripcion: "Memorial presentado",
        ultima_actuacion_origen: "ACTUACION_ALMACENADA",
        ultima_actuacion_id: "memorial",
        ultima_actuacion_segun_ficha: { fecha: "2026-10-29T00:00:00Z", descripcion: "Resumen anterior" },
      },
      item: { last_action_date: "2026-10-29T00:00:00Z" },
      recent_acts: mock.acts,
    } });
    expect(mock.order.mock.calls).toEqual([["act_date", { ascending: false, nullsFirst: false }], ["id", { ascending: false }]]);
  });

  it("labels the existing matter summary as a fallback when there is no dated stored act", async () => {
    mock.acts = [{ id: "undated", act_date: null, description: "Actuación sin fecha" }];

    const result = await tool.handler({ id: "synthetic-matter" } as never, ctx);

    expect(result).toMatchObject({ structuredContent: { resumen: {
      ultima_actuacion: "2026-10-29T00:00:00Z",
      ultima_actuacion_descripcion: "Resumen anterior",
      ultima_actuacion_origen: "RESUMEN_FICHA",
      ultima_actuacion_id: null,
    } } });
  });

  it("reports an act read failure instead of falling back to the matter summary", async () => {
    mock.actError = { message: "No se encontró la página de actuaciones" };

    const result = await tool.handler({ id: "synthetic-matter" } as never, ctx);

    expect(result).toMatchObject({ isError: true, message: expect.stringContaining(mock.actError.message) });
  });

  it("keeps a registered matter visible and identifies partial surveillance with source evidence", async () => {
    mock.item = { id: "synthetic-matter", radicado: "05001400300120260012300", status: "ACTIVE",
      monitoring_enabled: true, scraping_enabled: true };
    mock.enrollment = [{provider_key:"cpnu"}, {provider_key:"publicaciones"}];
    const observedAt = new Date().toISOString();
    mock.checks = [
      {id:"deduplicated", provider:"cpnu", operation:"acts", status:"deduplicated"},
      {id:"verified-cpnu", provider:"cpnu", operation:"acts", status:"success",
        metadata:{source_complete:true,source_observed_at:observedAt}},
      {id:"failed-pp", provider:"publicaciones", operation:"publicaciones", status:"failed",
        error_code:"FUENTE_TEMPORAL"},
    ];
    const result = await tool.handler({ id: "synthetic-matter" } as never, ctx);
    expect(result).toMatchObject({ structuredContent: {
      item: {id:"synthetic-matter", monitoring_enabled:true},
      vigilancia_institucional: {estado:"PARCIAL", habilitada:true, fuentes_aplicables:["cpnu", "publicaciones"],
        por_fuente:[
          {proveedor:"cpnu",estado:"VERIFICADA",recibos:["verified-cpnu"],ultima_consulta:observedAt},
          {proveedor:"publicaciones",estado:"PENDIENTE",recibos:["failed-pp"],errores:["FUENTE_TEMPORAL"]}],
        proxima_consulta:null},
    } });
  });

  it("does not treat inability to read enrollment as evidence of configuration", async () => {
    mock.item = {id:"synthetic-matter", status:"ACTIVE", monitoring_enabled:true};
    mock.enrollmentError = {message:"No se pudo leer la configuración"};
    const result = await tool.handler({id:"synthetic-matter"} as never,ctx);
    expect(result).toMatchObject({structuredContent:{
      vigilancia_institucional:{estado:"CONFIGURACION_PENDIENTE",fuentes_aplicables:null},
    }});
  });
});

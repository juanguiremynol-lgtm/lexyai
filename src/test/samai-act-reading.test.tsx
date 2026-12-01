// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActuacionesTable } from "@/pages/WorkItemDetail/tabs/ActuacionesTable";
import { WorkItemActCard, type WorkItemAct } from "@/pages/WorkItemDetail/tabs/WorkItemActCard";
import { withSamaiReading } from "@/lib/mcp/samai-act-projection";

const action = "Recibe memorial";
const note = "Solicitud No. 11111: se aportan el informe completo y sus anexos.";
const brief = action + " - Solicitud No. 11111: se aportan...";
const raw = { actuacion: action, anotacion: note, estado: "CLASIFICADA", indice: "00012", origen_indice: "12", origen_solicitud: "11111" };
const project = (extra = {}) => withSamaiReading({ source: "samai", description: brief, act_type: "Título privado", fecha_registro_source: "2026-11-17",
  sa_title: action, sa_note: note, sa_index: "00012", sa_origin_index: "12", sa_state: "CLASIFICADA", sa_request: "11111", ...extra });
const row = (extra: Partial<WorkItemAct> = {}) => ({ id: "test", source: "samai", description: brief, raw_data: raw,
  act_date: "2026-11-16", fecha_registro_source: "2026-11-17", ...extra } as WorkItemAct);
afterEach(cleanup);

describe("SAMAI stored source reading", () => {
  it("projects corroborated complete text without modifying the immutable or user-authored fields", () => {
    expect(project()).toEqual({ source: "samai", description: brief, act_type: "Título privado", fecha_registro_source: "2026-11-17",
      samai: { actuacion: action, anotacion: note, indice: "12", estado: "CLASIFICADA" } });
    expect(project({ description: action, sa_origin_index: null })).toMatchObject({ description: action, samai: { anotacion: note, indice: "00012" } });
    expect(project({ description: "Mi título - Mi anotación" })).toMatchObject({ description: "Mi título - Mi anotación", samai: { anotacion: note } });
  });
  it("rejects a conflicting request, leaves unknown evidence unknown, and omits internal paths", () => {
    expect(project({ sa_note: "Solicitud No. 22222: otro expediente" })).not.toHaveProperty("samai");
    expect(project({ description: action, sa_request: null })).toMatchObject({ samai: { anotacion: null } });
    expect(project({ source: "cpnu" })).toEqual({ source: "cpnu", description: brief, act_type: "Título privado", fecha_registro_source: "2026-11-17" });
  });
  for (const [name, display] of [
    ["tabla", (act: WorkItemAct) => <ActuacionesTable acts={[act]} />],
    ["tarjeta", (act: WorkItemAct) => <WorkItemActCard act={act} />],
  ] as const) {
    it(`muestra en la ${name} la anotación íntegra y conserva las ediciones del usuario`, () => {
      const view = render(display(row()));
      expect(screen.getByText(note)).toBeTruthy();
      expect(screen.getByText(/Índice 12/)).toBeTruthy();
      view.rerender(display(row({ description: "Mi título - Mi anotación" })));
      expect(screen.getByText(/Mi título/)).toBeTruthy();
      expect(screen.getByText("Mi anotación")).toBeTruthy();
      expect(screen.getByText("Anotación de SAMAI")).toBeTruthy();
      expect(screen.getByText(note)).toBeTruthy();
    });
  }
});

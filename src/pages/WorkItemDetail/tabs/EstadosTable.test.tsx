import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EstadosTable } from "./EstadosTable";
import { ppPublicationDates } from "@/lib/pp-publication-dates";

describe("PP date-role rendering", () => {
  it("shows ruling and publication independently and leaves fixation unknown", () => {
    const dates = ppPublicationDates({fecha_fijacion:null,fecha_providencia:"2026-10-20",
      raw_data:{estado:{fecha_publicacion_portal:"2026-11-03"}}});
    const html = renderToStaticMarkup(React.createElement(EstadosTable, {rows:[{
      key:"synthetic-publication",fuente:"PP",title:"Estado de prueba",
      fechas:[{label:"Fijación",value:dates.fijacion},{label:"Providencia",value:dates.providencia},
        {label:"Publicación",value:dates.publicacion}],
    }]}));
    expect(html).toContain("Fijación:");
    expect(html).toContain("Fecha no informada");
    expect(html).toContain("Providencia:");
    expect(html).toContain("oct");
    expect(html).toContain("Publicación:");
    expect(html).toContain("nov");
    expect(html).not.toContain("Encontrado el");
  });
});

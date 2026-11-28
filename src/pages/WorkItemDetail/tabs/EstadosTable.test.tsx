import { describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { formatCivilDate } from "@/lib/civil-date";
import type { WorkItem } from "@/types/work-item";
import { PublicacionesPpTab } from "./PublicacionesPpTab";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

describe("PP date-role rendering", () => {
  it("shows Estado 154 with separate roles and orders it by publication when fixation is unknown", () => {
    const workItem = { id: "work-item", radicado: "05001310302120250021100" } as WorkItem;
    const queryClient = new QueryClient();
    queryClient.setQueryData(["work-item-publicaciones-local", "pp", workItem.id], [{
      id: "estado-153",
      title: "Estado 153",
      fecha_fijacion: "2026-11-25",
      published_at: "2026-11-23",
      date_source: "api_explicit",
    }, {
      id: "estado-154",
      title: "Estado 154",
      fecha_fijacion: null,
      fecha_providencia: "2026-10-14T12:00:00+00:00",
      published_at: "2026-11-24T12:00:00+00:00",
      date_source: "api_explicit",
      raw_data: {
        fecha_publicacion: "24-noviembre-2026",
        raw_data: { estado: { fecha_publicacion_portal: "2026-11-24" } },
      },
    }]);
    queryClient.setQueryData(["radicado-actuaciones", "PP", workItem.radicado], [{
      id: "api-estado-154",
      description: "Estado 154",
      act_date: "2026-11-24",
    }]);
    queryClient.setQueryData(["estado-document-recovery", workItem.id], []);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <PublicacionesPpTab workItem={workItem} />
      </QueryClientProvider>,
    );
    expect(html.match(/>Estado 154</g)).toHaveLength(1);
    expect(html).toContain(">Estado 153<");
    expect(html.indexOf(">Estado 154<")).toBeLessThan(html.indexOf(">Estado 153<"));
    expect(html).toContain("Fijación:</span> Fecha no informada");
    expect(html).toContain(`Providencia:</span> ${formatCivilDate("2026-10-14")}`);
    expect(html).toContain(`Publicación:</span> ${formatCivilDate("2026-11-24")}`);
    expect(html).not.toContain("Encontrado el");
  });
});

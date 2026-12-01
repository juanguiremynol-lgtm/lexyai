import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PrintedDateNotes } from "@/pages/WorkItemDetail/tabs/PrintedDateNotes";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const url = "https://storage.googleapis.com/andromeda-pp-documentos-2026/12345678901234567890123/raw/estados/file.pdf";
const sample = { publication_id:"pub", source_article:"12345", original_sha256:"a".repeat(64),
  first_page:8,last_page:9,recorded_fixation:"2026-10-21",printed_fixation:"2026-10-22",source_url:url,observed_at:"2026-11-13T18:00:00Z" };
const html = (data: unknown, orders: unknown[] = []) => {
  const client = new QueryClient();
  client.setQueryData(["documentary-order-date-reviews",["pub"]],orders);
  return renderToStaticMarkup(createElement(QueryClientProvider,{ client },
    createElement(PrintedDateNotes,{ publications:[{id:"pub", title:"Estado", printed_observations:data}] })));
};
describe("estado original archivado", () => {
  it("separates a schedule row from an unsupported provider date", () => {
    const order = { publication_id:"pub", article:"123", printed_order_date:"2024-03-01", compared_date:"2024-03-02",
      order_sha256:"b".repeat(64), reviewed_at:"2024-04-01T15:00:00Z" };
    expect(html([], [{...order,compared_source:"fila_planilla_pdf",sheet_page:3}])).toContain("Fila de la planilla, página 3");
    const result = html([], [{...order,compared_source:"dato_proveedor",sheet_page:null}]);
    expect(result).toContain("Fecha informada por el proveedor");
    expect(result).not.toContain("Fila de la planilla");
  });
  it("shows the archived pages and separates the printed and recorded date", () => {
    const result = html([sample]);
    for(const text of ["Estado del artículo 12345","Fijación impresa","Fecha registrada","páginas 8–9",url+"#page=8",sample.original_sha256]) expect(result).toContain(text);
  });
  it("ignores unrelated or malformed sources", () => {
    expect(html([{...sample,publication_id:"other"},{...sample,source_url:"https://example.invalid/estado.pdf"}])).toBe("");
    expect(html([])).toBe("");
  });
});

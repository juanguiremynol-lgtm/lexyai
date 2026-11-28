import { describe, expect, it } from "vitest";
import { ppPublicationDates } from "./pp-publication-dates";

describe("PP display dates preserve legal roles", () => {
  it("keeps an October ruling separate from a November fixation and portal publication", () => {
    expect(ppPublicationDates({ fecha_providencia: "2026-10-20", fecha_fijacion: "2026-11-03",
      raw_data: { estado: { fecha_publicacion_portal: "2026-11-02" } } })).toEqual({
        providencia: "2026-10-20", fijacion: "2026-11-03", publicacion: "2026-11-02",
      });
  });
  it("does not infer fixation from a ruling, generic provider date or detection", () => {
    expect(ppPublicationDates({ fecha_providencia: "2026-10-20",
      raw_data: { fecha: "2026-11-03", detected_at: "2026-11-04" } })).toEqual({
        providencia: "2026-10-20", fijacion: null, publicacion: null,
      });
  });
  it("rejects impossible dates and preserves independently valid roles", () => {
    expect(ppPublicationDates({ fecha_fijacion: "2026-02-31", fecha_providencia: "2026-02-20",
      raw_data: { estado: { fecha_publicacion_portal: "0131-10-01" } } })).toEqual({
        providencia: "2026-02-20", fijacion: null, publicacion: null,
      });
  });
  it("canonical null dates cannot be revived by older raw metadata", () => {
    expect(ppPublicationDates({fecha_fijacion:null,fecha_providencia:null,
      raw_data:{fecha_fijacion:"2026-11-03",fecha_providencia_iso:"2026-10-20"}})).toEqual({
        fijacion:null,providencia:null,publicacion:null,
      });
  });
});

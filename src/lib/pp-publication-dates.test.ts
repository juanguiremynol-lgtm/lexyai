import { describe, expect, it } from "vitest";
import { ppPublicationDates, ppPublicationOrderDate } from "./pp-publication-dates";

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

  it.each(["24-noviembre-2026", "2026-10-14"])("reads Estado 154's nested portal role when the wrapper date is %s", legacyDate => {
    const dates = ppPublicationDates({
      fecha_fijacion: null,
      fecha_providencia: "2026-10-14T12:00:00+00:00",
      raw_data: {
        fecha_publicacion: legacyDate,
        raw_data: { estado: { fecha_publicacion_portal: "2026-11-24" } },
      },
    });
    expect(dates).toEqual({ fijacion: null, providencia: "2026-10-14", publicacion: "2026-11-24" });
    expect(ppPublicationOrderDate(dates)).toBe("2026-11-24");
  });

  it("reads the stored publication date when the raw payload has no portal role", () => {
    const dates = ppPublicationDates({
      fecha_fijacion: "2026-11-25",
      fecha_providencia: "2026-10-14",
      published_at: "2026-11-24T12:00:00+00:00",
      date_source: "api_explicit",
      raw_data: { fecha_publicacion: "2026-10-14" },
    });
    expect(dates).toEqual({ fijacion: "2026-11-25", providencia: "2026-10-14", publicacion: "2026-11-24" });
    expect(ppPublicationOrderDate(dates)).toBe("2026-11-24");
    expect(ppPublicationOrderDate({ ...dates, publicacion: null })).toBe("2026-11-25");
    expect(ppPublicationOrderDate({ ...dates, publicacion: null, fijacion: null })).toBeNull();
  });

  it("leaves a declared unknown portal date empty unless there is usable canonical evidence", () => {
    expect(ppPublicationDates({
      fecha_fijacion: null,
      fecha_providencia: "2026-10-14",
      published_at: null,
      raw_data: {
        fecha_publicacion: "2026-10-14",
        published_at: "2026-10-14",
        raw_data: { estado: { fecha_publicacion_portal: null } },
      },
    })).toEqual({ fijacion: null, providencia: "2026-10-14", publicacion: null });
  });

  it.each(["parsed_title", "inferred_sync"])("does not promote a %s date to a portal date", date_source => {
    expect(ppPublicationDates({ published_at: "2026-10-14", date_source }).publicacion).toBeNull();
    expect(ppPublicationDates({ raw_data: { published_at: "2026-10-14", date_source } }).publicacion).toBeNull();
  });
});

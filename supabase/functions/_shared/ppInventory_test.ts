import { strict as assert } from "node:assert";
import { planPP } from "./ppInventory.ts";
const rad = "05001400300120250012300",
  ctx = {
    work_item_id: "synthetic",
    organization_id: "test",
    source_radicado: rad,
  };
const day = "2026-12-11", sha = "a".repeat(64);
const url = (path: string) =>
  "https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/" +
  btoa(rad + "/" + path).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
function raw(hash = sha, id = "123"): any {
  const root = "https://storage.googleapis.com/andromeda-pp-documentos-2026/" +
    rad + "/";
  const sheet = "raw/estados/" + id + ".pdf", auto = "autos/" + hash + ".pdf";
  return {
    estado: {
      article_id: id,
      numero: "009",
      fecha_publicacion_portal: "2026-12-01",
      fecha_publicacion: "2026-11-30",
    },
    documento_atribucion: { radicado: rad, paginas_fuente: [1] },
    sha256_auto: hash,
    gcs_url_auto: root + auto,
    gcs_url_pdf_estado: root + sheet,
    documentos_pdf: [
      { tipo: "auto", titulo: "Auto", pdf_url: url(auto), fecha: "2026-11-30" },
      {
        tipo: "estado",
        titulo: "Estado 9",
        pdf_url: url(sheet),
        fecha: "2026-11-30",
      },
    ],
  };
}
const run = (x: any[], old: any[] = []) => planPP(x, old, ctx, day);
function individual() {
  const x = raw(), a = x.documento_atribucion;
  const original =
    "https://storage.googleapis.com/andromeda-pp-documentos-2026/" + rad +
    "/raw/actuaciones/123/" + "b".repeat(64) + ".pdf";
  x.fuente = "pdf_individual";
  x.pdf_referencia_url = "https://example.invalid/auto.pdf";
  x.estado.categoria = "Notificaciones por Estados";
  x.estado.pdf_url_declarada = x.pdf_referencia_url;
  x.estado.pdf_url = x.gcs_url_pdf_estado = x.gcs_url_tabla = "";
  x.gcs_url_pdf_actuacion = original;
  x.documentos_pdf.pop();
  Object.assign(x.documentos_pdf[0], {
    hash_documento: sha,
    copia_derivada: true,
    url_original: original,
    paginas_fuente: [3, 4, 5],
  });
  Object.assign(a, {
    tipo: "copia_derivada",
    criterio: "identidad_y_limites_documentales",
    paginas_fuente: [3, 4, 5],
    paquete: {
      radicado: rad,
      paginas_caso: [[3, 5]],
      url_original: original,
      tipo_original: "providencia",
    },
    originales: [{
      tipo: "providencia",
      lectura_comprobada: true,
      paginas_renderizadas: 7,
      url_original: original,
    }],
    derivadas: [{
      tipo: "autos",
      lectura_comprobada: true,
      paginas_renderizadas: 3,
      url_original: original,
      url_copia: x.gcs_url_auto,
      sha256_copia: sha,
      copia_derivada: true,
      paginas_fuente: [3, 4, 5],
    }],
  });
  x.paquete = a.paquete;
  return x;
}
Deno.test("announced state without a planilla and case-only order survive replay without inferred dates", () => {
  const x = individual(), result = run([x]);
  assert.equal(result.insert.length, 2);
  const [state, order] = result.insert;
  assert.equal(state.tipo_publicacion, "Estado Electrónico");
  assert.equal(state.pdf_url, null);
  assert.equal(state.entry_url, null);
  assert.equal((state.raw_data as any).planilla_sin_documento, true);
  assert.equal(order.tipo_publicacion, "Providencia");
  assert.equal(order.pdf_url, x.documentos_pdf[0].pdf_url);
  for (const r of result.insert) {
    assert.equal(r.published_at?.slice(0, 10), "2026-12-01");
    assert.equal(r.fecha_fijacion, null);
    assert.equal(r.fecha_providencia, null);
    assert.equal(r.pdf_available, false);
  }
  const old = result.insert.map((r) => ({ ...r, is_archived: false }));
  assert.deepEqual(run([x], old), { insert: [], known: 1, withheld: 0 });
});
Deno.test("nombre_pdf requires the complete case in the text plus proof of the source pages", () => {
  const x = individual();
  x.fuente = "nombre_pdf";
  x.estado.categoria = "Notificaciones por Estados (8)";
  x.documento_atribucion.fecha_publicacion_portal = x.estado.fecha_publicacion_portal;
  for (const t of ["", rad.slice(-11), rad + "1", rad + "\n" + rad.slice(0,-1) + "9"]) {
    x.texto_auto = t;
    assert.equal(run([x]).withheld, 1);
  }
  x.texto_auto = "Radicado " + rad + "\n";
  assert.equal(run([x]).insert.length, 2);
  x.documento_atribucion.derivadas[0].lectura_comprobada = false;
  assert.equal(run([x]).withheld, 1);
});
Deno.test("missing planilla requires an attributed order with exact case pages and native proof", () => {
  for (
    const change of [
      (x: any) => x.estado.categoria = "Otro",
      (x: any) => x.estado.pdf_url = x.pdf_referencia_url,
      (x: any) => x.documento_atribucion.criterio = "",
      (x: any) =>
        x.documento_atribucion.originales[0].lectura_comprobada = false,
      (x: any) => x.documento_atribucion.originales[0].paginas_renderizadas = 4,
      (x: any) =>
        x.documento_atribucion.derivadas[0].sha256_copia = "b".repeat(64),
      (x: any) => x.documento_atribucion.paginas_fuente = [1, 2, 3],
      (x: any) => x.paquete.paginas_caso = [[3, 4], [4, 4]],
      (x: any) =>
        x.documentos_pdf[0].pdf_url = url(
          "raw/actuaciones/123/" + sha + ".pdf",
        ),
      (x: any) => x.documentos_pdf[0].hash_documento = null,
    ]
  ) {
    const x = individual();
    change(x);
    assert.equal(run([x]).withheld, 1);
  }
});
Deno.test("positive yields two distinct roles with historical provenance and no invented dates", () => {
  const result = run([raw()]);
  assert.equal(result.insert.length, 2);
  for (const r of result.insert) {
    assert.equal(r.published_at?.slice(0, 10), "2026-12-01");
    assert.equal(r.fecha_fijacion, null);
    assert.equal(r.fecha_providencia, null);
    assert.equal((r.raw_data as any).run_type, "historical");
  }
  const previous = result.insert.map((r) => ({ ...r, is_archived: false }));
  assert.deepEqual(run([raw()], previous), {
    insert: [],
    known: 1,
    withheld: 0,
  });
  assert.equal(run([raw()], previous.slice(0, 1)).insert.length, 1);
});
Deno.test("reject mismatched source, year, hash, page, article, transfer, archive and foreign proxy", () => {
  const x = raw();
  for (
    const r of [
      null,
      { ...x, sha256_auto: "b".repeat(64) },
      { ...x, fuente: "traslado" },
      { ...x, estado: { ...x.estado, fecha_publicacion_portal: "2024-01-01" } },
      { ...x, estado: { ...x.estado, fecha_publicacion_portal: "2026-12-12" } },
      { ...x, documento_atribucion: { radicado: rad, paginas_fuente: [0] } },
      {
        ...x,
        documento_atribucion: {
          radicado: rad.slice(0, -1) + "1",
          paginas_fuente: [3],
        },
      },
      {
        ...x,
        documento_atribucion: { ...x.documento_atribucion, article_id: "4" },
      },
      {
        ...x,
        estado: {
          ...x.estado,
          identidad_planilla: { seleccion: "ROLLING_ARCHIVE_CASE_PACKET" },
        },
      },
      {
        ...x,
        documentos_pdf: [
          { ...x.documentos_pdf[0], pdf_url: "https://example.invalid/pdf/a" },
          x.documentos_pdf[1],
        ],
      },
    ]
  ) {
    assert.equal(run([r]).withheld, 1);
  }
});
Deno.test("collisions withheld on both sides and old unidentifiable content blocks only on same date", () => {
  assert.equal(run([raw(), raw()]).withheld, 2);
  assert.equal(run([raw(), raw("b".repeat(64), "124")]).withheld, 2);
  assert.equal(run([raw()], [{ published_at: "2026-12-01" }]).withheld, 1);
  assert.equal(run([raw()], [{}]).withheld, 1);
  assert.equal(run([raw()], [{ published_at: "2026-09-01" }]).insert.length, 2);
  const r = run([raw()]).insert[0];
  assert.equal(run([raw()], [{ ...r, is_archived: true }]).withheld, 1);
  assert.equal(
    run([raw()], [{ ...r, raw_data: { article_id: "124" } }]).withheld,
    1,
  );
});
Deno.test("distinct days remain independent, with all three explicit dates preserved", () => {
  const x = raw("c".repeat(64), "555");
  x.estado.fecha_publicacion_portal = "2026-12-03";
  x.estado.fecha_fijacion_impresa = "2026-12-04";
  x.fecha_providencia_impresa = "2026-12-02";
  const result = run([raw(), x]);
  assert.equal(result.insert.length, 4);
  assert.equal(result.insert[2].published_at?.slice(0, 10), "2026-12-03");
  assert.equal(result.insert[2].fecha_fijacion?.slice(0, 10), "2026-12-04");
  assert.equal(result.insert[2].fecha_providencia?.slice(0, 10), "2026-12-02");
});

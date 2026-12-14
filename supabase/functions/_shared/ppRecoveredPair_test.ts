import { strict as assert } from "node:assert";
import { scopedRecoveredRows, verifiedRecoveredPair } from "./ppRecoveredPair.ts";
import { planPP } from "./ppInventory.ts";
import { deliverPPDelta } from "./ppDeltaDelivery.ts";

const rad = "05001400300120260012300",
  ctx = { work_item_id: "work", organization_id: "org", source_radicado: rad };
const day = "2026-12-14", pub = "2026-12-01", fix = "2026-12-02", id = "123";
Deno.test("a merged placeholder with no date belongs only to its own article", () => {
  const { group, local } = make();
  const old = {
    ...ctx,
    source: "publicaciones",
    is_archived: true,
    archived_reason: "NULL_DATE_ORPHAN_MERGED_ON_INSERT",
    published_at: null,
    fecha_fijacion: null,
    pdf_available: false,
    tipo_publicacion: "Estado Electrónico",
    hash_fingerprint: "other",
    raw_data: {
      article_id: "901",
      key: "estado:901:90:",
      raw_data: {
        estado: { article_id: "901" },
        documento_atribucion: { radicado: rad },
      },
    },
  };
  const rows = (x: any) => scopedRecoveredRows(group, [x, ...local], ctx);
  assert.deepEqual(rows(old), local);
  for (
    const bad of [
      { ...old, is_archived: false },
      { ...old, archived_reason: "other" },
      { ...old, pdf_available: true },
      { ...old, raw_data: null },
      { ...old, raw_data: { ...old.raw_data, article_id: id } },
      { ...old, hash_fingerprint: local[0].hash_fingerprint },
      { ...old, pdf_url: local[1].pdf_url },
      { ...old, raw_data: { ...old.raw_data, sha256_auto: sha } },
      { ...old, organization_id: "other" },
    ]
  ) {
    assert.equal(rows(bad).length, 3);
  }
});
const sha = "a".repeat(64), sheetSha = "b".repeat(64), rawSha = "c".repeat(64), crop = "d".repeat(64);
const bucket = "https://storage.googleapis.com/andromeda-pp-documentos-2026/" + rad + "/";
const proxy = (key: string) =>
  "https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/" +
  btoa(rad + "/" + key).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const order = "autos/" + sha + ".pdf",
  sheet = "raw/estados/" + sheetSha + ".pdf",
  raw = "raw/actuaciones/" + id + "/" + rawSha + ".pdf",
  table = "tabla_estados/" + crop + ".pdf";
function make() {
  const single: any = {
    ref: "10",
    fuente: "pdf_individual",
    estado: {
      article_id: id,
      numero: "012",
      fecha_publicacion_portal: pub,
      despacho_consultado: rad.slice(0, 12),
      categoria: "Notificaciones por Estados",
    },
    sha256_auto: sha,
    gcs_url_auto: bucket + order,
    gcs_url_pdf_actuacion: bucket + raw,
    gcs_url_pdf_estado: bucket + sheet,
    documento_atribucion: {
      fecha_publicacion_portal: pub,
      radicado: rad,
      paginas_fuente: [1, 2],
      paquete: { radicado: rad, paginas_caso: [[1, 2]] },
      originales: [{
        tipo: "providencia",
        url_original: bucket + raw,
        paginas_renderizadas: 2,
        lectura_comprobada: true,
      }],
      derivadas: [{
        url_copia: bucket + order,
        sha256_copia: sha,
        lectura_comprobada: true,
        copia_derivada: true,
        paginas_renderizadas: 2,
      }],
    },
    documentos_pdf: [{ tipo: "auto", pdf_url: proxy(order), titulo: "Auto" }, {
      tipo: "estado",
      pdf_url: proxy(sheet),
      titulo: "Estado 12",
    }],
  };
  const paired = structuredClone(single);
  Object.assign(paired, {
    ref: "11",
    fuente: "tabla_estado",
    sha256_tabla: crop,
    gcs_url_tabla: bucket + table,
  });
  paired.estado.fecha_fijacion_impresa = fix;
  paired.documentos_pdf[1].pdf_url = proxy(table);
  paired.documento_atribucion.derivadas.push({
    url_copia: bucket + table,
    sha256_copia: crop,
    lectura_comprobada: true,
    copia_derivada: true,
    paginas_renderizadas: 5,
  });
  paired.documento_atribucion.originales.push({
    tipo: "estado",
    url_original: bucket + sheet,
    lectura_comprobada: true,
    paginas_renderizadas: 5,
  });
  paired.documento_atribucion.identidad_planilla = {
    causa: "PLANILLA_IDENTIDAD_IMPRESA_VERIFICADA",
    article_id: id,
    fecha_documento: fix,
    numero_documento: "12",
  };
  const group = [single, paired];
  const proof = {
    article_id: id,
    radicado: rad,
    original: bucket + sheet,
    sha256: sheetSha,
    bytes: 500,
    paginas: 5,
    paginas_caso: [4],
    fecha_publicacion_portal: pub,
    fecha_fijacion_impresa: fix,
  };
  const local: any[] = ["Estado Electrónico", "Providencia"].map((tipo_publicacion, i) => ({
    ...ctx,
    id: "publication" + i,
    source: "publicaciones",
    tipo_publicacion,
    is_archived: false,
    is_canonical: true,
    hash_fingerprint: "hash" + i,
    instancia_grado: "PRIMERA",
    recurso_consecutivo: "00",
    published_at: pub,
    fecha_fijacion: fix,
    fecha_providencia: null,
    pdf_available: true,
    pdf_storage_path: "doc" + i,
    pdf_url: proxy(i ? raw : sheet),
    provenance: i ? null : { pp_original_sheet_recovery: proof },
    raw_data: { article_id: id, planilla_sin_documento: false, raw_data: structuredClone(single) },
  }));
  local[0].raw_data.raw_data.estado.fecha_fijacion_impresa = fix;
  const receipts: any[] = local.map((p, i) => ({
    ...ctx,
    id: "q" + i,
    publicacion_id: p.id,
    status: "downloaded",
    remote_url: p.pdf_url,
    storage_path: p.pdf_storage_path,
    validation_evidence: {
      publicacion_id: p.id,
      queue_id: "q" + i,
      source_url: p.pdf_url,
      state: "verified",
      reading: { sha256: i ? rawSha : sheetSha, pages: i ? 2 : 5, pagesRead: i ? 2 : 5, bytes: 500 },
    },
  }));
  return { group, local, receipts };
}
const verify = (v: ReturnType<typeof make>) => verifiedRecoveredPair(v.group, v.local, v.receipts, ctx, day);
Deno.test("two native references acknowledge only the existing reviewed pair and cannot produce new rows", () => {
  const x = make(), before = structuredClone(x);
  assert.equal(planPP(x.group, [], ctx, day).withheld, 2);
  assert.equal(verify(x), true);
  assert.deepEqual(x, before);
  assert.equal(verify({ ...x, group: [x.group[1]] }), true);
  assert.equal(verify({ ...x, group: [x.group[0]] }), true);
  x.local[1].pdf_url = x.receipts[1].remote_url = x.receipts[1].validation_evidence.source_url = proxy(order);
  x.receipts[1].validation_evidence.reading.sha256 = sha;
  assert.equal(verify(x), true);
});
const cases: Record<string, (x: ReturnType<typeof make>) => unknown> = {
  "foreign case": (x) => x.group[1].documento_atribucion.radicado = rad.slice(0, -1) + "1",
  "raw original changed": (x) => x.group[1].gcs_url_pdf_actuacion = bucket + order,
  "different order": (x) => x.group[0].sha256_auto = crop,
  "different sheet": (x) => x.group[0].gcs_url_pdf_estado = bucket + table,
  "different court": (x) => x.group[1].estado.despacho_consultado = "x",
  "mismatched number": (x) => x.group[0].estado.numero = "13",
  "different dates": (x) => x.local[1].fecha_providencia = fix,
  "changed printed date": (x) => x.group[0].estado.fecha_fijacion_impresa = pub,
  "independent table row": (x) => x.group[1].documento_atribucion.fila_estado = { pagina: 5 },
  "uncertain attribution": (x) => x.group[0].documento_atribucion.asociacion_no_acreditada = true,
  "missing file": (x) => x.local[0].pdf_available = false,
  "hidden original": (x) => x.local[1].is_archived = true,
  "missing proof": (x) => x.local[0].provenance = null,
  "wrong party": (x) => x.receipts[1].organization_id = "foreign",
  "missing receipt": (x) => x.receipts.pop(),
  "duplicate receipt": (x) => x.receipts.push(x.receipts[1]),
  "unread pages": (x) => x.receipts[0].validation_evidence.reading.pagesRead = 4,
  "wrong digest": (x) => x.receipts[0].validation_evidence.reading.sha256 = crop,
  "different instance": (x) => x.local[0].recurso_consecutivo = "01",
  "wrong pages": (x) => x.group[0].documento_atribucion.paginas_fuente = [2, 3],
  "duplicate id": (x) => x.group[1].ref = x.group[0].ref,
  "duplicate publication": (x) => x.local.push(x.local[0]),
  "duplicate role": (x) => x.local[1].tipo_publicacion = x.local[0].tipo_publicacion,
  "transfer": (x) => x.group[1].fuente = "traslado",
  "changed article": (x) => x.group[0].estado.article_id = "124",
  "altered table": (x) => x.group[1].documento_atribucion.derivadas[1].sha256_copia = sha,
  "empty size": (x) => x.local[0].provenance.pp_original_sheet_recovery.bytes = false,
};
for (const [test, change] of Object.entries(cases)) {
  Deno.test("hold " + test, () => {
    const x = make();
    change(x);
    assert.equal(verify(x), false);
  });
}

Deno.test("article replay never writes or acknowledges a cursor, even after exact paired readback", async () => {
  const { group, local, receipts } = make();
  const oldFetch = globalThis.fetch, oldKey = Deno.env.get("ANDROMEDA_API_KEY");
  const db = {
    from: (table: string) => {
      const query: any = {
        select: () => query,
        eq: () => query,
        in: () => query,
        or: () => query,
        maybeSingle: () => ({ data: null }),
        limit: () => ({ data: table === "work_item_publicaciones" ? local : receipts }),
      };
      return query;
    },
  };
  try {
    Deno.env.set("ANDROMEDA_API_KEY", "test-key");
    globalThis.fetch = async () =>
      Response.json({
        ok: true,
        source: "publicaciones",
        radicado: rad,
        head: "9",
        next: "9",
        after: null,
        records: group,
        changes: [],
      });
    const w = { id: ctx.work_item_id, organization_id: ctx.organization_id, radicado: rad };
    for (const bad of [false, true]) {
      if (bad) receipts[0].validation_evidence.reading.pagesRead = 1;
      const r = await deliverPPDelta(db, w, day, [id]);
      assert.equal(r.inserted_count, 0);
      assert.equal(r.queued_count, 0);
      assert.equal(r.source_complete, false);
      assert.equal(r.source_query_attempted, false);
      assert.equal(r.acknowledged_revision, null);
      assert.equal(r.known_count, bad ? 0 : 1);
      assert.equal(r.withheld_count, bad ? 2 : 0);
      assert.equal(r.recovered_pairs, bad ? 0 : 1);
    }
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) Deno.env.delete("ANDROMEDA_API_KEY");
    else Deno.env.set("ANDROMEDA_API_KEY", oldKey);
  }
});

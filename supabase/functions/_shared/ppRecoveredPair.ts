import { planPP } from "./ppInventory.ts";
import { plausibleCivilDate } from "./canonicalPublicacionMapper.ts";

// Only recognizes already persisted pairs. Never inserts, changes dates, or
// makes a determination about the completeness of a portal consultation.
type Context = { work_item_id: string; organization_id: string; source_radicado: string };
const hash = /^[a-f0-9]{64}$/;
const bucket = "https://storage.googleapis.com/andromeda-pp-documentos-2026/";
const proxy = "https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/";
const url = (key: string) => proxy + btoa(key).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const civil = (x: unknown) => typeof x === "string" ? x.slice(0, 10) : null;
const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
const number = (n: unknown) => /^0*[1-9]\d*$/.test(String(n)) ? String(n).replace(/^0+/, "") : "";

function receipt(row: any, queue: any[], sha: string, count: number, ctx: Context) {
  const matches = queue.filter((q) => q.publicacion_id === row.id && q.remote_url === row.pdf_url);
  if (matches.length !== 1) return false;
  const q = matches[0], v = q.validation_evidence, r = v?.reading;
  return q.work_item_id === ctx.work_item_id && q.organization_id === ctx.organization_id &&
      q.status === "downloaded" && q.storage_path === row.pdf_storage_path &&
      v?.state === "verified" && v.publicacion_id === row.id && v.queue_id === q.id &&
      v.source_url === row.pdf_url && r?.sha256 === sha && r.pages === count && r.pagesRead === count &&
      Number.isSafeInteger(r.bytes) && r.bytes > 0
    ? r.bytes
    : false;
}

// A null publication date expands the collision lookup across the matter.
// Discard only a retired placeholder explicitly merged under a DIFFERENT
// native article. Unidentified, active and same-article candidates still veto.
export function scopedRecoveredRows(group: any[], candidates: any[], ctx: Context) {
  const current = group[0]?.estado?.article_id;
  const pair = candidates.filter((p) => p.raw_data?.article_id === current);
  if (pair.length !== 2) return candidates;
  return candidates.filter((p) => {
    const id = p.raw_data?.article_id, native = p.raw_data?.raw_data;
    if (
      p.is_archived !== true || p.archived_reason !== "NULL_DATE_ORPHAN_MERGED_ON_INSERT" ||
      p.published_at !== null || p.fecha_fijacion !== null || p.pdf_available !== false ||
      p.source !== "publicaciones" || p.work_item_id !== ctx.work_item_id ||
      p.organization_id !== ctx.organization_id || p.source_radicado !== ctx.source_radicado ||
      p.tipo_publicacion !== "Estado Electrónico" || !p.hash_fingerprint ||
      typeof id !== "string" || !/^[1-9]\d{0,17}$/.test(id) || id === current ||
      native?.estado?.article_id !== id || native.documento_atribucion?.radicado !== ctx.source_radicado ||
      !p.raw_data?.key?.startsWith?.("estado:" + id + ":") ||
      (p.raw_data?.estado?.article_id != null && p.raw_data.estado.article_id !== id)
    ) return true;
    return pair.some((x) =>
      x.hash_fingerprint === p.hash_fingerprint || (p.pdf_url && p.pdf_url === x.pdf_url) ||
      (p.pdf_storage_path && p.pdf_storage_path === x.pdf_storage_path)
    ) ||
      group.some((x) =>
        x.sha256_auto === native.sha256_auto || x.sha256_auto === p.raw_data.sha256_auto ||
        (x.gcs_url_pdf_estado && x.gcs_url_pdf_estado === native.gcs_url_pdf_estado) ||
        (x.gcs_url_pdf_actuacion && x.gcs_url_pdf_actuacion === native.gcs_url_pdf_actuacion) ||
        x.documentos_pdf?.some?.((d: any) => d.pdf_url && d.pdf_url === p.pdf_url)
      );
  });
}

export function verifiedRecoveredPair(group: any[], local: any[], queue: any[], ctx: Context, day: string) {
  try {
    const rad = ctx.source_radicado, first = group[0], id = first.estado.article_id;
    const sheet = local.find((p) => p.tipo_publicacion === "Estado Electrónico");
    const order = local.find((p) => p.tipo_publicacion === "Providencia");
    const proof = sheet?.provenance?.pp_original_sheet_recovery;
    if (
      !group.length || group.length > 2 || local.length !== 2 || !sheet?.id || !order?.id ||
      sheet.id === order.id ||
      !/^\d{21}00$/.test(rad) || !/^[1-9]\d{0,17}$/.test(id) || !proof || proof.article_id !== id ||
      proof.radicado !== rad || !hash.test(proof.sha256) || !hash.test(first.sha256_auto) ||
      !Number.isSafeInteger(proof.bytes) || proof.bytes <= 0 ||
      !Number.isSafeInteger(proof.paginas) || proof.paginas < 1 || proof.paginas > 1000 ||
      !Array.isArray(proof.paginas_caso) || !proof.paginas_caso.length ||
      !proof.paginas_caso.every((p: number, i: number) =>
        Number.isInteger(p) && p > 0 &&
        p <= proof.paginas && (!i || p > proof.paginas_caso[i - 1])
      )
    ) return false;
    const pub = proof.fecha_publicacion_portal, fix = proof.fecha_fijacion_impresa;
    const k = rad + "/raw/estados/" + proof.sha256 + ".pdf";
    if (
      !pub || !fix || plausibleCivilDate(day) !== day || plausibleCivilDate(pub) !== pub ||
      plausibleCivilDate(fix) !== fix ||
      pub > day || fix > day || proof.original !== bucket + k || sheet.pdf_url !== url(k) ||
      sheet.raw_data?.planilla_sin_documento !== false ||
      sheet.raw_data.raw_data?.estado?.fecha_fijacion_impresa !== fix ||
      receipt(sheet, queue, proof.sha256, proof.paginas, ctx) !== proof.bytes
    ) return false;
    const n = number(first.estado.numero), sha = first.sha256_auto;
    const raw = first.gcs_url_pdf_actuacion, rawKey = raw.slice(bucket.length);
    const originalSha = rawKey.split("/").at(-1)?.slice(0, -4);
    const pages = first.documento_atribucion.paginas_fuente;
    // The entire original must belong to this instance. No mixed-case bundles.
    if (
      !n || !hash.test(originalSha) ||
      ![
        rad + "/raw/actuaciones/" + id + "/" + originalSha + ".pdf",
        rad + "/raw/actuaciones/" + originalSha + ".pdf",
      ].includes(rawKey) || raw !== bucket + rawKey ||
      !Array.isArray(pages) || !pages.length || pages.length > 1000 ||
      !pages.every((p: number, i: number) => p === i + 1)
    ) return false;
    const copyKey = rad + "/autos/" + sha + ".pdf";
    const expected = order.pdf_url === url(copyKey) ? sha : order.pdf_url === url(rawKey) ? originalSha : "";
    if (!expected || !receipt(order, queue, expected, pages.length, ctx)) return false;
    for (const p of local) {
      const a = p.raw_data?.raw_data;
      if (
        p.work_item_id !== ctx.work_item_id || p.organization_id !== ctx.organization_id ||
        p.source !== "publicaciones" || p.source_radicado !== rad || p.recurso_consecutivo !== "00" ||
        p.instancia_grado !== "PRIMERA" || p.is_archived !== false || p.is_canonical !== true ||
        !p.hash_fingerprint || p.pdf_available !== true || !p.pdf_storage_path ||
        p.raw_data?.article_id !== id || a?.estado?.article_id !== id || number(a.estado.numero) !== n ||
        a.estado.despacho_consultado !== rad.slice(0, 12) || a.estado.fecha_publicacion_portal !== pub ||
        civil(p.published_at) !== pub || (p.fecha_fijacion != null && civil(p.fecha_fijacion) !== fix) ||
        a.sha256_auto !== sha || a.gcs_url_pdf_actuacion !== raw || a.gcs_url_auto !== bucket + copyKey ||
        a.asociacion_no_acreditada || a.documento_atribucion?.paquete?.radicado !== rad ||
        (a.estado.fecha_fijacion_impresa != null && a.estado.fecha_fijacion_impresa !== fix) ||
        (a.fecha_providencia_impresa != null && a.fecha_providencia_impresa !== civil(p.fecha_providencia)) ||
        a.documento_atribucion?.asociacion_no_acreditada || a.documento_atribucion?.radicado !== rad ||
        !same(a.documento_atribucion.paginas_fuente, pages)
      ) return false;
    }
    if (civil(sheet.fecha_providencia) !== civil(order.fecha_providencia)) return false;
    const refs = new Set<string>();
    for (const x of group) {
      const s = x.estado, a = x.documento_atribucion;
      if (
        !/^[1-9]\d*$/.test(x.ref) || refs.has(x.ref) ||
        !["pdf_individual", "nombre_pdf", "tabla_estado"].includes(x.fuente) ||
        x.sha256_auto !== sha || x.gcs_url_auto !== bucket + copyKey || x.gcs_url_pdf_actuacion !== raw ||
        x.gcs_url_pdf_estado !== proof.original || s.article_id !== id || number(s.numero) !== n ||
        s.despacho_consultado !== rad.slice(0, 12) || s.fecha_publicacion_portal !== pub ||
        a.fecha_publicacion_portal !== pub || a.paquete?.radicado !== rad ||
        !same(a.paginas_fuente, pages) || !same(a.paquete.paginas_caso, [[1, pages.length]]) ||
        a.fila_estado || a.traslado || a.asociacion_no_acreditada ||
        [s.fecha_fijacion_impresa, a.fecha_fijacion_impresa].some((d) => d != null && d !== fix) ||
        [x.fecha_providencia_impresa, a.fecha_providencia_impresa].some((d) =>
          d != null && d !== civil(order.fecha_providencia)
        ) ||
        !a.originales?.some((o: any) =>
          o.tipo === "providencia" && o.url_original === raw &&
          o.lectura_comprobada === true && o.paginas_renderizadas === pages.length
        ) ||
        !a.derivadas?.some((d: any) =>
          d.url_copia === x.gcs_url_auto && d.sha256_copia === sha &&
          (!d.url_original || d.url_original === raw) && d.lectura_comprobada === true &&
          d.copia_derivada === true && d.paginas_renderizadas === pages.length
        ) ||
        planPP([x], [], ctx, day).insert.length !== 2
      ) return false;
      refs.add(x.ref);
      const doc = x.documentos_pdf.find((d: any) => d.tipo === "estado");
      if (
        !doc ||
        (doc.hash_documento && doc.hash_documento !== (x.gcs_url_tabla ? x.sha256_tabla : proof.sha256))
      ) return false;
      if (x.gcs_url_tabla) {
        const key = rad + "/tabla_estados/" + x.sha256_tabla + ".pdf";
        if (
          !hash.test(x.sha256_tabla) || x.gcs_url_tabla !== bucket + key || doc.pdf_url !== url(key) ||
          a.identidad_planilla?.causa !== "PLANILLA_IDENTIDAD_IMPRESA_VERIFICADA" ||
          a.identidad_planilla.article_id !== id || a.identidad_planilla.fecha_documento !== fix ||
          number(a.identidad_planilla.numero_documento) !== n ||
          !a.derivadas.some((d: any) =>
            d.url_copia === x.gcs_url_tabla && d.sha256_copia === x.sha256_tabla &&
            d.lectura_comprobada === true && d.copia_derivada === true &&
            d.paginas_renderizadas === proof.paginas
          ) ||
          !a.originales.some((o: any) =>
            o.tipo === "estado" && o.url_original === proof.original && o.lectura_comprobada === true &&
            o.paginas_renderizadas === proof.paginas
          )
        ) return false;
      } else if (doc.pdf_url !== sheet.pdf_url || x.sha256_tabla) return false;
    }
    return true;
  } catch {
    return false;
  }
}

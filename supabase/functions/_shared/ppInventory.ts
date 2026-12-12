import {
  type CanonicalPubRow,
  explodeProviderPublicaciones,
  parseDate,
  plausibleCivilDate,
  pubArticleIdFromRow,
} from "./canonicalPublicacionMapper.ts";
import {
  ppExplicitPublicationDates,
  ppPublicationAttributionConflict,
} from "./ppExplicitPublicationDates.ts";
import { isPPArchivePacket } from "./ppArchivePacket.ts";

type Context = {
  work_item_id: string;
  organization_id: string;
  source_radicado: string;
};
const proxy =
  "https://publicaciones-procesales-api-11974381924.us-central1.run.app/pdf/";
const bucket = "https://storage.googleapis.com/andromeda-pp-documentos-2026/";
const clean = (v: unknown) =>
  String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "");
const num = (v: unknown) => String(v ?? "").trim().replace(/^0+/, "");
const date = (v: unknown) =>
  typeof v === "string" ? plausibleCivilDate(parseDate(v)) : null;
const pages = (xs: any) =>
  Array.isArray(xs) && xs.length > 0 && xs.length <= 1000 &&
  xs.every((x) =>
    Array.isArray(x)
      ? x.length === 2 && x.every((n) =>
        Number.isSafeInteger(n) && n > 0 && n <= 1000
      ) && x[1] >= x[0]
      : Number.isSafeInteger(x) && x > 0 && x <= 1000
  );
function object(url: unknown) {
  if (typeof url !== "string" || !url.startsWith(proxy)) return null;
  const token = url.slice(proxy.length);
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const path = atob(token.replace(/-/g, "+").replace(/_/g, "/"));
  if (
    !/^[A-Za-z0-9_./-]+$/.test(path) ||
    path.split("/").some((x) => !x || x === "." || x === "..")
  ) {
    return null;
  }
  return bucket + path;
}
// A per-case extract of a grouped PDF establishes the order alone. A missing
// planilla needs the explicit announcement and the complete native page proof.
function individualWithoutSheet(raw: any, auto: any, root: string, id: string) {
  const a = raw.documento_atribucion,
    p = a.paquete,
    state = raw.estado,
    original = raw.gcs_url_pdf_actuacion;
  // A filename alone never binds an order. Some named single PDFs also have
  // a full, independently located native case number and verified page map.
  const named = raw.fuente === "nombre_pdf";
  if (named) {
    const mentions = typeof raw.texto_auto === "string"
      ? raw.texto_auto.match(/(?<![0-9])(?:[0-9][ .\t-]*){22}[0-9](?![0-9])/g) ?? []
      : [];
    if (!mentions.length || mentions.some((x: string) => x.replace(/\D/g, "") !== a.radicado)
      || a.fecha_publicacion_portal !== state.fecha_publicacion_portal
      || !original?.startsWith(root + "raw/actuaciones/" + id + "/")) return false;
  }
  if (
    (!named && raw.fuente !== "pdf_individual") ||
    !/^notificacionesporestados(?:[0-9]+)?$/.test(clean(state.categoria)) ||
    raw.gcs_url_tabla || raw.gcs_url_pdf_estado || state.pdf_url ||
    a.tipo !== "copia_derivada" ||
    a.criterio !== "identidad_y_limites_documentales" ||
    !pages(a.paginas_fuente) || !a.paginas_fuente.every(Number.isSafeInteger) ||
    !pages(p?.paginas_caso) || !p.paginas_caso.every(Array.isArray) ||
    p.url_original !== original || auto.url_original !== original ||
    (p.tipo_original && p.tipo_original !== "providencia") ||
    !Array.isArray(a.originales) || !Array.isArray(a.derivadas) ||
    auto.hash_documento !== raw.sha256_auto || auto.copia_derivada !== true ||
    typeof original !== "string" ||
    !original.startsWith(root + "raw/actuaciones/") ||
    !new RegExp("^(?:" + id + "/)?[a-f0-9]{64}\\.pdf$").test(
      original.slice((root + "raw/actuaciones/").length),
    )
  ) return false;
  const sources = a.originales.filter((d: any) =>
    d?.tipo === "providencia" && d.url_original === original &&
    d.lectura_comprobada === true
  );
  const copies = a.derivadas.filter((d: any) =>
    d?.url_copia === raw.gcs_url_auto &&
    d.sha256_copia === raw.sha256_auto && d.copia_derivada === true &&
    d.lectura_comprobada === true &&
    (!d.url_original || d.url_original === original)
  );
  if (
    sources.length !== 1 || copies.length !== 1 ||
    !Number.isSafeInteger(sources[0].paginas_renderizadas)
  ) {
    return false;
  }
  const pg = a.paginas_fuente;
  if (
    copies[0].paginas_renderizadas !== pg.length ||
    JSON.stringify(auto.paginas_fuente) !== JSON.stringify(pg) ||
    (copies[0].paginas_fuente &&
      JSON.stringify(copies[0].paginas_fuente) !== JSON.stringify(pg))
  ) return false;
  let i = 0, last = 0;
  for (const [start, end] of p.paginas_caso) {
    if (start <= last || end > sources[0].paginas_renderizadas) return false;
    for (let n = start; n <= end; n++) if (pg[i++] !== n) return false;
    last = end;
  }
  return i === pg.length;
}
function planRow(raw: any, ctx: Context, day: string) {
  const rad = ctx.source_radicado,
    a = raw?.documento_atribucion,
    s = raw?.estado,
    id = s?.article_id;
  const portal = date(s?.fecha_publicacion_portal), sha = raw?.sha256_auto;
  if (
    !/^\d{23}$/.test(rad) || !ctx.organization_id || !ctx.work_item_id ||
    a?.radicado !== rad ||
    typeof id !== "string" || !/^\d+$/.test(num(id)) || id.trim() !== id ||
    !/^\d+$/.test(num(s.numero)) ||
    !portal || plausibleCivilDate(day) !== day || portal > day ||
    portal.slice(0, 4) < rad.slice(12, 16) ||
    raw.asociacion_no_acreditada || a.asociacion_no_acreditada || a.traslado ||
    isPPArchivePacket(raw) ||
    /traslado|archivo/.test(
      clean([raw.fuente, s.tipo_publicacion, s.categoria]),
    ) ||
    !/^[a-f0-9]{64}$/.test(sha) || typeof sha !== "string"
  ) return null;
  for (const pack of [raw.paquete, a.paquete]) {
    if (
      pack != null && (pack.radicado !== rad ||
        (pack.paginas_caso != null && !pages(pack.paginas_caso)))
    ) return null;
  }
  if (
    !pages(
      a.paginas_fuente ?? a.paquete?.paginas_caso ?? raw.paquete?.paginas_caso,
    )
  ) return null;
  if (
    [raw.radicado, s.radicado].some((v) => v != null && v !== rad) ||
    [a.article_id, a.fila_estado?.article_id, raw.article_id].some((v) =>
      v != null && String(v) !== id
    )
  ) return null;
  for (const v of [s.fecha_fijacion_impresa, raw.fecha_providencia_impresa]) {
    const d = date(v);
    if (v && (!d || d > day || d.slice(0, 4) < rad.slice(12, 16))) return null;
  }
  const docs = raw.documentos_pdf;
  if (
    !Array.isArray(docs) || ![1, 2].includes(docs.length) ||
    docs.some((d) => !["auto", "estado"].includes(d?.tipo))
  ) {
    return null;
  }
  const auto = docs.find((d) => d.tipo === "auto"),
    state = docs.find((d) => d.tipo === "estado");
  if (
    !auto || docs.length !== (state ? 2 : 1) || auto.pdf_url === state?.pdf_url
  ) return null;
  const root = bucket + rad + "/", file = object(auto.pdf_url);
  if (
    file !== root + "autos/" + sha + ".pdf" || raw.gcs_url_auto !== file ||
    (auto.hash_documento && auto.hash_documento !== sha)
  ) return null;
  if (state) {
    const sheet = object(state.pdf_url);
    if (
      !sheet?.startsWith(root) ||
      ![raw.gcs_url_pdf_estado, raw.gcs_url_tabla].includes(sheet) ||
      !/^(raw\/estados|tabla_estados)\/[^/]+\.pdf$/.test(
        sheet.slice(root.length),
      )
    ) return null;
  } else if (!individualWithoutSheet(raw, auto, root, id)) return null;
  const units = explodeProviderPublicaciones([raw]);
  if (
    units.length !== 2 ||
    units.some((u) => ppPublicationAttributionConflict(u, rad))
  ) return null;
  if (!state) {
    const notice = units.find((u) => u.tipo === "Estado Electrónico");
    if (notice?.planilla_sin_documento !== true || notice.pdf_url) return null;
    // A row-level reference may lead to the individual auto, never to the sheet.
    delete notice.url;
  }
  const records = units.map((u) =>
    ppExplicitPublicationDates(u, { ...ctx, source: "publicaciones" })
  );
  if (
    records.some((r) =>
      r.published_at?.slice(0, 10) !== portal ||
      pubArticleIdFromRow(r) !== id ||
      r.source_radicado !== rad ||
      r.pdf_url !== (r.tipo_publicacion === "Providencia"
          ? auto.pdf_url
          : state?.pdf_url ?? null)
    )
  ) return null;
  for (const r of records) {
    r.raw_data = {
      ...(r.raw_data as object),
      run_type: "historical",
      historical_replay: true,
    };
  }
  return { id, sha, portal, number: num(s.numero), records };
}

type Planned = NonNullable<ReturnType<typeof planRow>>;
const dates = (x: any) =>
  [x.published_at, x.fecha_fijacion, x.fecha_providencia].map((v) =>
    v?.slice(0, 10) ?? ""
  );
function conflicts(x: Planned, old: any) {
  const article = pubArticleIdFromRow(old),
    raw = old.raw_data?.raw_data ?? old.raw_data;
  const sha = raw?.sha256_auto,
    number = num(old.raw_data?.estado_numero ?? raw?.estado?.numero);
  const priorDay = dates(old).find(Boolean);
  const sameDay = priorDay === x.portal;
  const candidate = x.records.find((r) =>
    r.tipo_publicacion === old.tipo_publicacion
  );
  const duplicate = x.records.some((r) =>
    old.hash_fingerprint === r.hash_fingerprint ||
    (old.pdf_url && old.pdf_url === r.pdf_url) ||
    (sameDay && clean(r.title) === clean(old.title))
  );
  if (article !== x.id) {
    return duplicate || sha === x.sha || (!priorDay && !article) ||
      (sameDay && (!article || !number || number === x.number));
  }
  return !candidate || old.is_archived !== false ||
    old.source !== "publicaciones" ||
    old.source_radicado !== candidate.source_radicado ||
    old.hash_fingerprint !== candidate.hash_fingerprint ||
    sha !== x.sha || old.pdf_url !== candidate.pdf_url ||
    dates(old).join("/") !== dates(candidate).join("/");
}

/** Stored positives only. All ambiguity is retained for review. No coverage inference. */
export function planPP(
  rows: any[],
  existing: any[],
  ctx: Context,
  day: string,
): { insert: CanonicalPubRow[]; known: number; withheld: number } {
  const insert: CanonicalPubRow[] = [];
  let known = 0, withheld = 0;
  const batch = rows.map((r) => {
    try {
      return planRow(r, ctx, day);
    } catch {
      return null;
    }
  });
  for (const [i, x] of batch.entries()) {
    if (!x) {
      withheld++;
      continue;
    }
    try {
      const collision = batch.some((other, j) =>
        i !== j && (rows[j]?.estado?.article_id === x.id ||
          rows[j]?.sha256_auto === x.sha || other?.records.some((r) =>
            conflicts(x, { ...r, is_archived: false })
          ))
      );
      if (collision || existing.some((r) => conflicts(x, r))) {
        withheld++;
        continue;
      }
      const prior = existing.filter((r) => pubArticleIdFromRow(r) === x.id);
      if (new Set(prior.map((r) => r.tipo_publicacion)).size !== prior.length) {
        withheld++;
        continue;
      }
      const fresh = x.records.filter((r) =>
        !prior.some((old) => old.tipo_publicacion === r.tipo_publicacion)
      );
      if (!fresh.length) known++;
      else insert.push(...fresh);
    } catch {
      withheld++;
    }
  }
  return { insert, known, withheld };
}

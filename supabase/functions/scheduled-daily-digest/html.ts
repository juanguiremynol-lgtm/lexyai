import { digestLogoUrl } from "../_shared/digestBrand.ts";
import { inJudicialRecess } from "../_shared/judicialRecess.ts";
import { sourceGaps } from "../_shared/sourceRunQuality.ts";
import { digestCoverageIncomplete } from "./content.ts";
import {
  actuacionSourceLabel,
  estadoSourceLabel,
  type DeadlineRow,
  type DigestDocument,
  type DigestPayload,
  type DocumentAvailability,
  type HearingRow,
  type ProvidenciaCrossRef,
} from "./types.ts";

export const DIGEST_RENDERER_REVISION = "20261219-vacancia-v7";

const colors = { ink: "#0b243f", muted: "#4b6075", line: "#dce5ee", blue: "#075b82" };
const timeZone = "America/Bogota";
const civilFormat = new Intl.DateTimeFormat("es-CO", { day: "numeric", month: "short", year: "numeric", timeZone });
const timeFormat = new Intl.DateTimeFormat("es-CO", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone,
});

function esc(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function clipped(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + "…";
}

function civil(value: string | null | undefined): string {
  const day = value?.match(/^\d{4}-\d{2}-\d{2}(?=$|T| )/)?.[0];
  if (!day) return "Fecha sin registrar";
  const date = new Date(day + "T12:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
    ? civilFormat.format(date) : "Fecha sin registrar";
}

function moment(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? timeFormat.format(date).replace(/ de /g, " ") : "Fecha u hora sin registrar";
}

const table = 'role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"';
const serif = "Georgia,'Times New Roman',serif";

function safeLink(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const dest = new URL(url);
    return dest.protocol === "https:" || dest.protocol === "http:";
  } catch { return false; }
}

function link(url: string | undefined, label: string): string {
  return safeLink(url)
    ? `<a href="${esc(url)}" style="color:${colors.blue};text-decoration:underline;">${esc(label)}</a>`
    : esc(label);
}

function line(content: string): string {
  return content ? `<p style="margin:4px 0 0;font-size:13px;line-height:19px;color:${colors.muted};">${content}</p>` : "";
}

function section(title: string, content: string): string {
  if (!content) return "";
  return `<h2 style="margin:26px 0 12px;font:700 22px/27px ${serif};color:${colors.ink};">${esc(title)}</h2>${content}`;
}

function row(heading: string, details = ""): string {
  return `<div style="padding:10px 0;border-bottom:1px solid ${colors.line};"><strong>${heading}</strong>${details}</div>`;
}

function workItem(p: DigestPayload, id: string, showTitle = false): string {
  const item = p.workItems.get(id);
  const url = `${p.appBaseUrl}/app/work-items/${encodeURIComponent(id)}`;
  const label = showTitle ? (item?.title || item?.radicado) : (item?.radicado || item?.title);
  return link(url, clipped(label || "Ver expediente", 145));
}

function calendar(p: DigestPayload, key: string): string[] {
  const urls = p.calendarLinks?.get(key);
  return urls ? [link(urls.ics, "Añadir al calendario (.ics)"), link(urls.google, "Google"), link(urls.outlook, "Outlook")] : [];
}

const noAttachment: Record<DocumentAvailability, string> = {
  DISPONIBLE: "Enlace al documento no disponible en el correo",
  CONSTANCIA_SIN_DOCUMENTO: "Fijación registrada sin planilla adjunta",
  RETENCION_VENCIDA_EN_ORIGEN: "El proveedor ya no conserva la copia",
  SIN_DOCUMENTO: "Sin documento adjunto",
  ANUNCIADO_SIN_ENLACE: "Anexo anunciado sin enlace disponible",
  INVENTARIO_PENDIENTE: "Inventario de anexos por verificar",
  NO_CONSULTADO: "Documento pendiente de consulta",
};

function documents(rows: DigestDocument[], availability: DocumentAvailability, viaCounterpart: string | null): string {
  if (!rows.length) {
    const color = ["NO_CONSULTADO", "INVENTARIO_PENDIENTE", "ANUNCIADO_SIN_ENLACE",
      "RETENCION_VENCIDA_EN_ORIGEN"].includes(availability) ? "#8c550e" : colors.muted;
    return `<div style="margin-top:5px;font-size:12px;line-height:18px;color:${color};">${esc(noAttachment[availability])}</div>`;
  }
  const origin = viaCounterpart ? line(`Documento de ${viaCounterpart}`) : "";
  return origin + rows.map((doc, i) => {
    const label = doc.label?.trim() || "Documento";
    const isState = /^Descargar PDF( \(publicado en el estado\))?$/i.test(label);
    const kind = isState || /\.pdf$/i.test(label) ? "PDF" : "Archivo";
    const name = isState ? "Documento del estado" : clipped(label, 95);
    const title = `${rows.length > 1 ? `${i + 1}. ` : ""}${name}`;
    if (!safeLink(doc.url)) return line(`${esc(title)} · Enlace no disponible`);
    return `<table ${table} style="table-layout:fixed;margin-top:8px;border-collapse:separate;background:#edf6f8;border-radius:6px;"><tr>
<td style="padding:9px 4px 9px 11px;word-break:break-word;overflow-wrap:anywhere;font-size:13px;line-height:18px;color:#173853;"><b style="font-size:11px;letter-spacing:0.6px;color:#00687b;">${kind}</b> &nbsp;${esc(title)}</td>
<td width="102" align="right" style="padding:6px 8px 6px 0;"><a href="${esc(doc.url)}" aria-label="${esc(`Abrir ${title}`)}" style="background:#05617a;border:1px solid #05617a;border-radius:5px;color:#ffffff;display:inline-block;font-size:13px;font-weight:bold;text-align:center;text-decoration:none;line-height:38px;width:94px;mso-line-height-rule:exactly;">Abrir${kind === "PDF" ? " PDF" : ""} &#8599;</a></td>
</tr></table>`;
  }).join("");
}

function crossReference(ref: ProvidenciaCrossRef | null | undefined, kind: "estado" | "actuación"): string {
  if (!ref) return "";
  if (ref.confidence !== "ALTA") return line(`Vínculo con ${kind} por confirmar`);
  const date = kind === "estado" ? ref.fecha_fijacion : ref.act_date;
  return line(esc(`Providencia vinculada a ${kind}` + (date ? ` · ${civil(date)}` : "")));
}

function coverage(p: DigestPayload): string {
  const complete = !p.coverageIncomplete && !digestCoverageIncomplete(p.sourceQuality);
  const affected = new Set(p.coverageExceptions.map((r) => r.work_item_id).filter(Boolean)).size;
  const scope = affected ? line(affected === 1 ? "1 expediente con incidencias registradas" : `${affected} expedientes con incidencias registradas`) : "";
  const period = p.coverageWindowFrom !== p.windowFrom || p.coverageWindowTo !== p.windowTo
    ? line(esc(`Control de fuentes · ${moment(p.coverageWindowFrom)} – ${moment(p.coverageWindowTo)}`)) : "";
  const head = "padding:9px 8px;background:#f1f5f9;font-size:12px;line-height:16px;color:#3c536b;";
  const cell = `padding:10px 8px;border-bottom:1px solid ${colors.line};`;
  const sources = p.sourceQuality.map((s) => {
    const valid = !s.check_failed && Number.isSafeInteger(s.expected_count) && s.expected_count > 0 &&
      Number.isSafeInteger(s.usable_confirmed_count) && s.usable_confirmed_count >= 0 && s.usable_confirmed_count <= s.expected_count;
    const gaps = sourceGaps(s);
    const counts = `${gaps.usable}/${gaps.expected} lecturas confirmadas`;
    const excluded = s.excluded_by_profile ? `${s.excluded_by_profile} fuera del alcance de esta fuente` : "";
    const noCases = !s.check_failed && s.expected_count === 0 && s.usable_confirmed_count === 0 && s.authoritative;
    const disabled = s.extraction_disabled_count;
    const individual = s.enrollment_missing_count !== undefined;
    const notes = [
      disabled ? `${disabled} con extracción deshabilitada, fuera del total` : "",
      valid && s.tutela_count ? (s.tutela_count === 1 ? "1 tutela incluida" : `${s.tutela_count} tutelas incluidas`) : "",
      s.disabled_enrollment_count ? `${s.disabled_enrollment_count} con inscripción deshabilitada, fuera del total` : "",
      s.enrollment_missing_count ? `${s.enrollment_missing_count} sin inscripción verificable` : "",
      valid && individual && s.pending_upstream_count ? `${s.pending_upstream_count} con recibo incompleto` : "",
      valid && s.unverified_plan_count ? `${s.unverified_plan_count} de estos con resultado vacío y plan diario sin verificar` : "",
      valid && individual && s.attempted_count + (s.enrollment_missing_count ?? 0) < gaps.expected
        ? `${gaps.expected - s.attempted_count - (s.enrollment_missing_count ?? 0)} sin recibo individual` : "",
      valid && !individual && gaps.sinRespuesta > 0 ? `${gaps.sinRespuesta} sin respuesta` : "",
      valid && s.restricted_count > 0 ? `${s.restricted_count} con acceso restringido` : "",
      valid && s.success_empty_count > 0 ? `${s.success_empty_count} sin novedades en lecturas confirmadas` : "",
      !s.authoritative && valid && !gaps.sinLecturaConfirmada ? "Verificación parcial" : "",
      excluded,
    ].filter(Boolean);
    const detail = notes.length ? `<div style="font-weight:400;font-size:12px;line-height:17px;color:${colors.muted};margin-top:2px;">${esc(notes.join(" · "))}</div>` : "";
    const name = s.source === "samai_estados" && s.chain?.length === 1 && s.chain[0] === "CPACA"
      ? "SAMAI Estados (CPACA)" : s.label;
    const label = `<th scope="row" align="left" style="${cell}font-size:14px;line-height:18px;">${esc(name)}${detail}</th>`;
    if (!valid) return `<tr>${label}<td colspan="2" align="center" style="${cell}font-size:13px;">${noCases ? "Sin asuntos aplicables" : "Verificación no disponible"}</td></tr>`;
    const pct = Math.min(100, Math.floor(100 * gaps.usable / gaps.expected));
    const gauge = `<table ${table} aria-hidden="true" style="margin-top:5px;"><tr>
${pct ? `<td height="4" width="${pct}%" bgcolor="#00869a" style="font-size:1px;line-height:4px;">&nbsp;</td>` : ""}
${pct < 100 ? `<td height="4" width="${100-pct}%" bgcolor="#dce7ec" style="font-size:1px;line-height:4px;">&nbsp;</td>` : ""}
</tr></table>`;
    return `<tr>${label}<td align="center" aria-label="${esc(counts)}" style="${cell}font-size:14px;"><b>${gaps.usable} / ${gaps.expected}</b>${gauge}</td>
<td align="center" aria-label="${gaps.sinLecturaConfirmada} sin lectura confirmada" style="${cell}font-size:16px;color:${gaps.sinLecturaConfirmada ? "#8b5009" : colors.muted};"><b>${gaps.sinLecturaConfirmada}</b></td></tr>`;
  }).join("");
  const grid = sources ? `<table width="100%" cellspacing="0" cellpadding="0" aria-label="Lecturas por fuente" style="border-collapse:collapse;table-layout:fixed;">
<thead><tr><th scope="col" align="left" style="${head}">Fuente judicial</th><th scope="col" width="26%" style="${head}">Confirmadas</th><th scope="col" width="24%" style="${head}">Sin confirmar</th></tr></thead>
<tbody>${sources}</tbody></table>` : "";
  const notice = complete ? `<h2 style="margin:20px 0 10px;font:700 21px/26px ${serif};">Cobertura por fuente</h2>`
    : `<table ${table} style="background:#fff6e2;border-left:4px solid #edae2f;"><tr><td style="padding:11px 14px;color:#754107;">
<strong style="font-size:15px;">Cobertura por verificar</strong><div style="font-size:13px;line-height:19px;">La vigilancia quedó incompleta. Aún pueden existir novedades pendientes.</div>
</td></tr></table>`;
  const notes = sources ? [
    line("Las novedades cuentan incorporaciones en el período. La cobertura exige observación y persistencia confirmadas. Publicaciones Procesales exige también el plan diario completo."),
    line("Cada fila cuenta tus asuntos con vigilancia habilitada para esa fuente. Una tutela puede requerir las cuatro consultas."),
  ].join("") : "";
  const c = p.portfolioCoverage;
  const summary = c && c.total > 0 ? [
    line(esc(`Expedientes con vigilancia habilitada · ${c.total}`)),
    line(esc(`Con todas las fuentes confirmadas · ${c.complete}` +
      (c.feedComplete ? ` (${c.quiet} sin novedades y ${c.completeWithNews} con novedades en el período)` : ""))),
    line(esc(`Con algunas fuentes confirmadas · ${c.partial} · Sin ninguna confirmada · ${c.unconfirmed}`)),
    c.incompleteWithNews ? line(esc(`Con novedades y cobertura incompleta · ${c.incompleteWithNews}`)) : "",
  ].join("") : "";
  return `${notice}${summary}${grid}${notes}${scope}${period}`;
}

function movementRow(kind: "Estado" | "Actuación", title: string, meta: string, detail: string): string {
  const accent = kind === "Estado" ? "#016d72" : "#255392";
  return `<tr>
<th class="kind" scope="row" valign="top" align="left" width="104" style="padding:14px 0 13px 12px;border-bottom:1px solid ${colors.line};font-size:13px;line-height:20px;color:${accent};">${kind}</th>
<td class="entry" valign="top" style="padding:14px 12px;border-bottom:1px solid ${colors.line};overflow-wrap:anywhere;word-break:break-word;font-size:15px;line-height:21px;">
<strong>${esc(clipped(title, 170))}</strong>${line(esc(meta))}${detail}</td></tr>`;
}

function caseUpdates(p: DigestPayload): string {
  const ids = new Set([...p.estados.map((r) => r.work_item_id), ...p.actuaciones.map((r) => r.work_item_id)]);
  const groups = new Map([...ids].map((id) => [id, { estados: [] as typeof p.estados, actuaciones: [] as typeof p.actuaciones }]));
  for (const record of p.estados) groups.get(record.work_item_id)!.estados.push(record);
  for (const record of p.actuaciones) groups.get(record.work_item_id)!.actuaciones.push(record);
  return [...groups].map(([id, group], i) => {
    const item = p.workItems.get(id);
    const title = `<h3 style="margin:0;font-size:16px;line-height:21px;">${workItem(p, id, true)}</h3>`;
    const radicado = item?.radicado && item?.title && item.title !== item.radicado
      ? `<div style="margin-top:4px;font-size:13px;line-height:18px;color:${colors.muted};">Rad. <span style="word-break:break-all;">${esc(item.radicado)}</span></div>` : "";
    const states = group.estados.map((state) => movementRow("Estado", state.title || "Publicación judicial",
      `${estadoSourceLabel(state.source)} · Fijación ${state.fecha_fijacion ? civil(state.fecha_fijacion) : "sin confirmar"}` +
        (state.fecha_publicacion_portal ? ` · Publicación ${civil(state.fecha_publicacion_portal)}` : "") +
        (state.fecha_providencia ? ` · Providencia ${civil(state.fecha_providencia)}` : "") +
        (state.fecha_actuacion ? ` · Actuación ${civil(state.fecha_actuacion)}` : ""),
      (state.observacion && state.observacion !== state.title ? line(esc(clipped(state.observacion, 155))) : "") +
      crossReference(state.crossRef, "actuación") +
      documents(state.documents, state.document_availability, state.crossRef?.documents_borrowed ? "la actuación" : null))).join("");
    const acts = group.actuaciones.map((act) => movementRow("Actuación", act.description || act.act_type || "Actuación judicial",
      `${actuacionSourceLabel(act.source)} · ${civil(act.act_date)}` +
        (act.fecha_registro_source ? ` · Registro ${civil(act.fecha_registro_source)}` : ""),
      (act.annotation && act.annotation !== act.description ? line(esc(clipped(act.annotation, 155))) : "") +
      crossReference(act.crossRef, "estado") +
      documents(act.documents, act.document_availability, act.crossRef?.documents_borrowed ? "la publicación en estado" : null))).join("");
    return `<table ${table} style="margin-top:16px;background:#edf3f9;border-left:3px solid #176686;"><tr>
<td width="36" align="center" style="padding:10px 0 10px 4px;color:#4b6983;font-size:14px;"><b>${String(i+1).padStart(2,"0")}</b></td>
<td style="padding:12px 12px 12px 6px;overflow-wrap:anywhere;word-break:break-word;">${title}${radicado}</td></tr></table>
<table width="100%" cellspacing="0" cellpadding="0" aria-label="${esc(item?.radicado || `Expediente ${i+1}`)}" style="border-collapse:collapse;table-layout:fixed;">${states}${acts}</table>`;
  }).join("");
}

function hearing(p: DigestPayload, h: HearingRow): string {
  return row(esc(clipped(h.title || "Audiencia", 120)),
    line(esc(moment(h.scheduled_at)) + " · " + workItem(p, h.work_item_id)) +
    line((h.is_virtual && h.virtual_link ? [link(h.virtual_link, "Entrar a la audiencia")] :
      h.location ? [esc(clipped(h.location, 120))] : []).concat(calendar(p, `H:${h.id}`)).join(" · ")));
}

function deadline(p: DigestPayload, d: DeadlineRow, own: boolean): string {
  const urgency = d.overdue ? "Vencido" : d.days_left === 0 ? "Vence hoy" : "Vence";
  const date = own ? `${urgency} · ${civil(d.deadline_date)}` : `Fecha ${civil(d.deadline_date)}`;
  return row(esc(clipped(d.label || d.deadline_type || "Término", 150)),
    line(esc(date) + " · " + workItem(p, d.work_item_id) +
      (d.declared ? " · Fecha indicada por el despacho" : "")) +
    (own && !d.overdue && d.status === "PENDING" ? line(calendar(p, `T:${d.id}`).join(" · ")) : ""));
}

function manualReview(p: DigestPayload): string {
  const rows = p.manualReviewTerms ?? [];
  const total = Math.max(p.manualReviewTotal ?? 0, rows.length);
  const changed = Math.max(p.manualReviewChangedTotal ?? 0, rows.length);
  if (!total) return "";
  const rest = Math.max(0, changed - rows.length);
  const title = p.manualReviewTotal === null ? "Términos en revisión" : `Términos en revisión (${total})`;
  return section(title, line("Pendientes de validar la clasificación o la fecha.") +
    rows.map((r) => row(esc(clipped(r.label || r.deadline_type || "Término", 165)),
      line(workItem(p, r.work_item_id) + " · Sin fecha validada"))).join("") +
    line((rest ? `${rest} cambios más · ` : "") + link(p.appBaseUrl + "/app/hearings", "Ver todas las revisiones")));
}

function operationalAlerts(p: DigestPayload): string {
  const connections = p.connectionIssues.map((c) => row(esc(c.headline || "Conexión de correo"),
    line(esc([c.mailbox, c.detail ? clipped(c.detail, 165) : null].filter(Boolean).join(" · "))) +
    line(link(p.appBaseUrl + "/app/settings/connections", "Revisar conexión")))).join("");
  const dates = p.fechasPorPerder ?? [];
  const atRisk = dates.map((r) => row(esc("SAMAI Estados · Despacho " + r.despacho),
    line(esc(r.motivo === "DESPLEGABLE_SIN_LEER" ? "Listado de fijaciones pendiente de lectura" :
      `Fijación pendiente de lectura · ${civil(r.fecha)}` +
      (r.fechas_para_salir == null ? "" : ` · ${r.fechas_para_salir} publicaciones para salir del listado`))))).join("");
  const unavailable = p.unavailableChecks?.length
    ? line(esc("No se pudieron consultar " + p.unavailableChecks.join(", ") + "."))
    : "";
  return connections + atRisk + unavailable +
    (p.fechasPorPerderUnavailable ? line("No se pudo comprobar qué fijaciones de SAMAI están en riesgo.") : "");
}

function additionalItems(p: DigestPayload): string {
  const reconciled = (p.reconciliations ?? []).map((r) => row(esc(r.headline),
    line(esc(r.detail)) + (r.work_item_id ? line(workItem(p, r.work_item_id)) : ""))).join("");
  const imported = p.importedHistory.length
    ? line(esc(`Historial incorporado · ${p.importedHistory.reduce((n, r) => n + r.rows, 0)} registros previos en ${p.importedHistory.length} expedientes`)) : "";
  const paused = p.autoPaused.map((item) => row(link(`${p.appBaseUrl}/app/work-items/${encodeURIComponent(item.id)}`,
    item.radicado || item.title || "Ver expediente"),
    line((item.re_paused ? "Vigilancia suspendida de nuevo por el sistema" : "Vigilancia suspendida por el sistema") +
      (item.paused_at ? " · " + esc(moment(item.paused_at)) : "")))).join("");
  const unverified = p.unverifiedTerms.filter((r) => !r.decided);
  const pendingTermClosures = unverified.length ? line(esc(`${unverified.length} cierres de términos pendientes de verificar`) +
    " · " + link(p.appBaseUrl + "/app/hearings", "Revisar cierres")) : "";
  const unread = p.neverRead.filter((r) => r.classification === "READ_FAILURE").length;
  const onlyPub = p.neverRead.filter((r) => r.classification === "CHANNEL_PARTIAL").length;
  const privateReview = p.neverRead.filter((r) => r.classification === "MANUAL_PRIVATE").length;
  const pastCoverage = (unread ? line(esc(`${unread} expedientes sin lectura completa registrada`)) : "") +
    (onlyPub ? line(esc(`${onlyPub} expedientes con estados y sin lectura confirmada de actuaciones`)) : "") +
    (privateReview ? line(esc(`${privateReview} expedientes con acceso restringido verificado manualmente`)) : "");
  const gaps = p.coveragePersistence ?? [];
  const joined = gaps.filter((r) => r.status === "JOINED_TODAY").length;
  const recovered = gaps.filter((r) => r.status === "RECOVERED_TODAY").length;
  const chronic = gaps.filter((r) => r.status === "CHRONIC").length;
  const uncertain = gaps.filter((r) => r.status === "NO_BASELINE").length;
  const movement = [joined ? `${joined} nuevas` : "", recovered ? `${recovered} resueltas` : "",
    chronic ? `${chronic} en ambos cortes` : "", uncertain ? `${uncertain} sin comparación` : ""].filter(Boolean);
  const changed = movement.length ? line(esc(`Incidencias por expediente y fuente frente al corte de ayer · ${movement.join(" · ")}`)) : "";
  const reasons: Record<string, string> = { NO_RECEIPT: "Sin recibo individual", NO_ENROLLMENT: "Inscripción por verificar",
    UNVERIFIED_EMPTY: "Lectura vacía por verificar", INCOMPLETE: "Lectura incompleta", RESTRICTED: "Acceso restringido", READ_FAILED: "Error de lectura", PENDING_UPSTREAM: "Pendiente del proveedor" };
  // Keep every gap in the totals. Use the limited case-level detail for
  // new, changed and uncertain incidents before unchanged repeat warnings.
  const detailed = p.coverageExceptions.filter((r) => !r.recurringUnchanged)
    .sort((a, b) => (b.last_attempt_at || "").localeCompare(a.last_attempt_at || ""));
  const latest = detailed.slice(0, 3).map((r) => {
    const gap = gaps.find((g) => g.source === r.source && g.work_item_id === r.work_item_id);
    const provider = r.label || p.sourceQuality.find((s) => s.source === r.source)?.label || r.source;
    const details = [provider, reasons[r.kind] || "Lectura pendiente", gap?.instancia === "SEGUNDA" ? "Segunda instancia" : "",
      gap?.gap_class === "NEVER_ANSWERED" ? "Sin respuesta desde la inscripción" : "",
      gap?.last_row_at ? "Último registro " + civil(gap.last_row_at) : "",
      gap && gap.consecutive_days > 1 ? `Al menos ${gap.consecutive_days} días con la incidencia` : ""].filter(Boolean);
    return line(workItem(p,r.work_item_id) + " · " + esc(details.join(" · ")));
  }).join("");
  const rest = detailed.length > 3 ? line(esc(`${detailed.length - 3} incidencias más en la cartera`)) : "";
  return section("Seguimiento", reconciled + imported + paused + pendingTermClosures + pastCoverage + changed + latest + rest);
}

function masthead(p: DigestPayload): string {
  const date = new Date(p.windowTo);
  const issue = Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("es-CO", { day:"numeric", month:"long", year:"numeric", timeZone }).format(date) : "";
  return `<tr><td class="mast" style="padding:22px 30px;background:#071d35;color:white;">
<table ${table}><tr><td class="mark" width="97"><img src="${digestLogoUrl}" width="84" height="44" alt="" style="display:block;border:0;"></td>
<td><div class="brand" style="white-space:nowrap;font:700 30px/33px ${serif};letter-spacing:-0.8px;color:#fff;">Andromeda</div>
<div class="tag" style="white-space:nowrap;font-size:10px;line-height:18px;color:#ffcb55;font-weight:700;letter-spacing:2.2px;">SU UNIVERSO LEGAL</div></td>
<td align="right" class="issue" style="color:#dce8f4;font-size:14px;line-height:21px;"><div style="font-size:11px;font-weight:700;letter-spacing:1.7px;color:#7fe3f2;">RESUMEN DIARIO</div>${esc(issue)}</td>
</tr></table></td></tr>
<tr><td><table ${table} aria-hidden="true"><tr><td width="72%" bgcolor="#1bcce0" style="font-size:1px;line-height:3px;" height="3">&nbsp;</td><td bgcolor="#ffc54b" style="font-size:1px;line-height:3px;" height="3">&nbsp;</td></tr></table></td></tr>`;
}

function summary(p: DigestPayload): string {
  const records = [...p.actuaciones, ...p.estados];
  const matters = new Set(records.map((r) => r.work_item_id)).size;
  const downloads = new Set(records.flatMap((r) => r.documents.map((d) => d.url)).filter(safeLink)).size;
  const stats = [
    [p.actuaciones.length, "Actuaciones"], [p.estados.length, "Estados"],
    [matters, "Expedientes"], [downloads, "Enlaces a documentos"],
  ];
  const items = stats.map(([value,label],i) =>
    `<td class="stat" valign="top" width="25%" style="padding:12px 0 13px;${i ? "border-left:1px solid #d9e5ee;" : ""}" align="center">
    <div style="font-size:26px;line-height:30px;font-weight:bold;color:#073855;">${value}</div>
    <div style="padding:3px 3px 0;color:#425973;font-size:13px;line-height:17px;">${label}</div></td>`).join("");
  return `<table ${table} style="background:#f0f6fa;margin:16px 0 20px;table-layout:fixed;border-radius:6px;"><tr>${items}</tr></table>`;
}

// Outlook desktop uses the fixed-width conditional wrapper. Tables and inline
// styles stay readable when clients ignore the optional mobile refinements.
const responsive = `<style>
body,table,td,th{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
table{border-spacing:0;mso-table-lspace:0;mso-table-rspace:0}
td,th{font-family:Arial,'Segoe UI',sans-serif;overflow-wrap:anywhere}
@media screen and (max-width:560px){
.wrap{padding:0!important}.paper{border:0!important}.inside{padding:20px 16px!important}
.mast{padding:16px 14px!important}.mark{width:60px!important}.mark img{width:52px!important;height:auto!important}
.brand{font-size:22px!important;line-height:25px!important}.tag{font-size:8px!important;line-height:14px!important;letter-spacing:1.4px!important}
.issue{font-size:11px!important;line-height:16px!important;width:36%}.issue div{font-size:9px!important;letter-spacing:1px!important}
h1{font-size:25px!important;line-height:31px!important}
.stat{display:inline-block!important;width:49%!important;border:none!important;padding:9px 0!important;vertical-align:top}
.stat div{font-size:12px!important}.stat div:first-child{font-size:22px!important;line-height:25px!important}
.kind,.entry{display:block!important;width:auto!important;padding:10px 3px 0!important}
.kind{border:0!important}.entry{padding:2px 3px 13px!important}
th[scope=col]{font-size:11px!important;padding:8px 2px!important}th[scope=row]{font-size:13px!important}
}
@media screen and (max-width:360px){
.mast{padding:14px 10px!important}.mark{width:49px!important}.mark img{width:43px!important}
.brand{font-size:19px!important}.tag{font-size:7px!important;letter-spacing:1px!important}.issue{width:34%!important}
h1{font-size:22px!important;line-height:27px!important}.inside{padding:18px 12px!important}
}
</style>`;

export function buildDigestHtml(p: DigestPayload): string {
  const updates = p.actuaciones.length + p.estados.length;
  const name = updates === 1 ? "1 novedad registrada" : `${updates} novedades registradas`;
  const own = p.deadlines.filter((r) => r.attribution === "PROPIO");
  const counterparty = p.deadlines.filter((r) => r.attribution === "CONTRAPARTE").length;
  const court = p.deadlines.filter((r) => r.attribution === "JUEZ").length;
  const unassigned = p.deadlines.length - own.length - counterparty - court;
  const termOrder = [...own].sort((a, b) => Number(b.overdue) - Number(a.overdue) || a.deadline_date.localeCompare(b.deadline_date));
  const tracking = [counterparty ? `${counterparty} de contraparte` : "", court ? `${court} del despacho` : "",
    unassigned ? `${unassigned} por atribuir` : ""].filter(Boolean);
  const passive = tracking.length ? line(esc(tracking.join(" · ")) + " · " + link(p.appBaseUrl + "/app/hearings", "Ver términos de seguimiento")) : "";
  const hearings = [...p.hearings].sort((a,b) => a.scheduled_at.localeCompare(b.scheduled_at));
  const later = [...(p.hearingsBeyond ?? [])].sort((a,b) => a.scheduled_at.localeCompare(b.scheduled_at));
  const laterCount = Math.max(p.hearingsBeyondTotal ?? 0, later.length);
  const laterSummary = later.length
    ? line(esc(laterCount === 1 ? "Una audiencia después de los próximos 7 días" : `${laterCount} audiencias después de los próximos 7 días`)) +
      hearing(p, later[0]) + (laterCount > 1 ? line(link(p.appBaseUrl + "/app/hearings", "Ver toda la agenda")) : "") : "";
  const terms = termOrder.map((d) => deadline(p,d,true)).join("") + passive;
  const administrative = p.nonJudicialDeadlines.length
    ? section("Asuntos administrativos", p.nonJudicialDeadlines.map((d) => deadline(p,d,d.attribution === "PROPIO")).join("")) : "";
  const footer = [...p.actuaciones, ...p.estados].some((r) => r.documents.some((d) => safeLink(d.url)))
    ? line(esc(`Los enlaces de descarga tienen una vigencia de ${p.linkExpiryDays} días.`)) : "";
  const period = `${moment(p.windowFrom)} – ${moment(p.windowTo)} · Hora de Bogotá`;
  const preheader = [name, p.coverageIncomplete || digestCoverageIncomplete(p.sourceQuality) ? "Cobertura por verificar" : "",
    own.length ? `Términos propios (${own.length})` : "", "Andromeda"].filter(Boolean).join(" · ");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no"><title>Andromeda · Resumen diario</title>${responsive}</head>
<body style="margin:0;padding:0;background:#eef3f8;color:${colors.ink};font-family:Arial,'Segoe UI',sans-serif;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${esc(preheader)}</div>
<table ${table} style="background:#eef3f8;"><tr><td align="center" class="wrap" style="padding:24px 8px;">
<!--[if mso]><table role="presentation" width="720" align="center" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
<table ${table} class="paper" style="width:100%;max-width:720px;background:#fff;border:1px solid ${colors.line};">
${masthead(p)}
<tr><td align="left" class="inside" style="padding:25px 30px 30px;color:${colors.ink};font-size:15px;line-height:21px;">
<h1 style="margin:0;font:700 32px/38px ${serif};color:${colors.ink};letter-spacing:-.6px;">${esc(name)}</h1>
${line(esc(period))}
${inJudicialRecess(new Date(p.windowTo))
    ? line("Vacancia judicial hasta el 10 de enero de 2027 inclusive. La vigilancia continúa. Puede haber publicaciones durante este período.")
    : ""}
${summary(p)}
${section("Alertas", operationalAlerts(p))}
${coverage(p)}
${section(own.length ? "Términos propios" : "Términos de seguimiento", terms)}
${section("Novedades por expediente", caseUpdates(p))}
${section("Audiencias", hearings.map((h) => hearing(p,h)).join("") + laterSummary)}
${manualReview(p)}
${administrative}
${additionalItems(p)}
</td></tr>
<tr><td align="center" style="padding:22px 16px;background:#f1f6fa;border-top:1px solid ${colors.line};">
${safeLink(p.appBaseUrl) ? `<a href="${esc(p.appBaseUrl)}/app" style="display:inline-block;padding:0 24px;line-height:44px;font-size:14px;font-weight:bold;color:white;background:#071d35;border-radius:5px;text-decoration:none;">Abrir Andromeda &#8599;</a>` : ""}
${footer}
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
}

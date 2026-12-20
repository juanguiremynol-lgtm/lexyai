import assert from "node:assert/strict";
import { buildDigestHtml } from "./html.ts";
import type { ActuacionRow, DigestPayload, WorkItemInfo } from "./types.ts";

const at = "2026-12-12T16:56:17Z";
const item: WorkItemInfo = {
  id: "w1",
  title: "A & B <Sociedad>",
  radicado: "00000000000020260000100",
  authority_name: null,
  workflow_type: null,
  clase_proceso: null,
  last_successful_sync_at: null,
};
const act: ActuacionRow = {
  id: "a1",
  work_item_id: "w1",
  act_date: "2026-12-11",
  detected_at: at,
  source: "cpnu",
  description: "Se incorpora memorial",
  act_type: null,
  despacho: null,
  annotation: null,
  documents: [],
  document_availability: "NO_CONSULTADO",
};
const base: DigestPayload = {
  windowFrom: "2026-12-11T13:00:00Z",
  windowTo: at,
  monitoredCount: 5,
  actuaciones: [act],
  estados: [],
  hearings: [],
  hearingsBeyond: [],
  deadlines: [],
  nonJudicialDeadlines: [],
  unverifiedTerms: [],
  importedHistory: [],
  reconciliations: [],
  connectionIssues: [],
  autoPaused: [],
  coverageIncomplete: true,
  sourceQuality: [],
  coverageExceptions: [],
  coverageWindowFrom: "2026-12-11T16:56:17Z",
  coverageWindowTo: at,
  neverRead: [],
  workItems: new Map([[item.id, item]]),
  appBaseUrl: "https://example.org",
  linkExpiryDays: 30,
};
const link = "https://example.org/digest-document?t=sample&kind=1";

Deno.test("recess keeps filings, incomplete coverage and changed issues visible", () => {
  const issue = { source: "publicaciones", work_item_id: item.id, radicado: null, title: null,
    attempts: 1, last_attempt_at: at, kind: "READ_FAILED", label: "alerta-nueva" };
  const html = buildDigestHtml({ ...base, windowTo: "2027-01-01T13:00:00Z",
    coverageExceptions: [{ ...issue, label: "aviso-repetido", recurringUnchanged: true }, issue] });
  for (const text of ["Vacancia judicial", "Cobertura por verificar", "Se incorpora memorial", "alerta-nueva"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes("aviso-repetido"));
  const after = buildDigestHtml({ ...base, windowTo: "2027-01-11T05:00:00Z" });
  assert.ok(!after.includes("Vacancia judicial"));
});

Deno.test("a single inline notice anticipates the right recess and preserves coverage and filings", () => {
  for (const [date, title, end] of [
    ["2027-03-21", "Mañana empieza la Semana Santa", "28 de marzo de 2027"],
    ["2027-03-22", "Semana Santa hasta", "28 de marzo de 2027"],
    ["2027-03-28", "Semana Santa hasta", "28 de marzo de 2027"],
    ["2027-12-17", "Día de la Rama Judicial", "La vigilancia continúa"],
    ["2027-12-19", "Mañana empieza la vacancia judicial", "10 de enero de 2028"],
    ["2027-12-20", "Vacancia judicial hasta", "10 de enero de 2028"],
    ["2028-01-10", "Vacancia judicial hasta", "10 de enero de 2028"],
  ]) {
    const html = buildDigestHtml({ ...base, windowTo: date + "T13:00:00Z" });
    for (const phrase of [title, end, "Se incorpora memorial", "Cobertura por verificar"]) {
      assert.ok(html.includes(phrase), date + " " + phrase);
    }
    assert.equal(html.match(/La vigilancia continúa/g)?.length, 1);
    assert.doesNotMatch(html, /10 de enero de 2027/);
  }
  for (const date of ["2027-03-20", "2027-03-29", "2028-01-11"]) {
    assert.doesNotMatch(buildDigestHtml({ ...base, windowTo: date + "T13:00:00Z" }), /La vigilancia continúa/);
  }
});

Deno.test("Text-only clients keep the name, dates, warning and case when images are blocked", () => {
  const html = buildDigestHtml(base).replace(/<img [^>]+>/g, "");
  for (
    const text of [
      "Andromeda",
      "1 novedad registrada",
      "11 dic 2026, 08:00",
      "12 dic 2026, 11:56",
      "Cobertura por verificar",
      "Control de fuentes",
      "A &amp; B &lt;Sociedad&gt;",
      item.radicado!,
      "Documento pendiente de consulta",
    ]
  ) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("Abrir PDF"));
  assert.doesNotMatch(html, /<script|<iframe|data:image|<form|<svg/i);
});

Deno.test("Distinct documents retain escaped links, types and adjacent labels", () => {
  const html = buildDigestHtml({
    ...base,
    actuaciones: [{
      ...act,
      document_availability: "DISPONIBLE",
      documents: [{ label: "Auto & aviso.PDF", url: link }, {
        label: "Anexo",
        url: "https://example.org/b",
      }],
    }],
  });
  assert.ok(html.includes("1. Auto &amp; aviso.PDF"));
  assert.ok(html.includes("2. Anexo"));
  assert.equal(
    html.match(
      /href="https:\/\/example.org\/digest-document\?t=sample&amp;kind=1"/g,
    )?.length,
    1,
  );
  assert.ok(html.includes("Abrir PDF"));
  assert.ok(html.includes("30 días"));
  assert.ok(html.indexOf("Se incorpora memorial") < html.indexOf("1. Auto"));
});

Deno.test("A missing link retains the evidence label, without a clickable file or promised expiry", () => {
  const html = buildDigestHtml({
    ...base,
    actuaciones: [{
      ...act,
      documents: [{ label: "<Auto>.pdf", url: "javascript:alert(1)" }],
      document_availability: "DISPONIBLE",
    }],
  });
  assert.ok(html.includes("&lt;Auto&gt;.pdf · Enlace no disponible"));
  assert.doesNotMatch(html, /javascript:|Abrir PDF|vigencia de/);
});

Deno.test("A linked publication never replaces the entry or changes its date", () => {
  const html = buildDigestHtml({
    ...base,
    actuaciones: [{
      ...act,
      documents: [{
        url: link,
        label: "Descargar PDF (publicado en el estado)",
      }],
      crossRef: {
        counterpart_id: "e1",
        documents_borrowed: true,
        confidence: "ALTA",
        act_date: act.act_date,
        fecha_fijacion: "2026-12-12",
        match_basis: "fixture",
      },
    }],
    estados: [{
      id: "e1",
      work_item_id: "w1",
      source: "publicaciones",
      title: "Estado de prueba",
      fecha_fijacion: "2026-12-12",
      fecha_actuacion: act.act_date,
      detected_at: at,
      observacion: null,
      documents: [{ label: "Descargar PDF", url: link }],
      document_availability: "DISPONIBLE",
    }],
  });
  assert.equal(html.match(/<h3 /g)?.length, 1);
  assert.ok(html.includes("2 novedades registradas"));
  assert.ok(html.includes("Documento de la publicación en estado"));
  assert.ok(html.includes("Fijación 12 de dic"));
  assert.ok(html.includes("CPNU · 11 de dic"));
  assert.equal(html.match(/>Abrir PDF /g)?.length, 2);
});

Deno.test("Source table keeps the denominator, incomplete reads and unanswered requests distinct", () => {
  const source: DigestPayload["sourceQuality"][number] = {
    label: "CPNU",
    source: "cpnu",
    expected_count: 63,
    attempted_count: 63,
    answered_count: 25,
    usable_confirmed_count: 24,
    success_count: 3,
    success_empty_count: 21,
    not_found_count: 0,
    restricted_count: 1,
    pending_upstream_count: 38,
    error_count: 0,
    authoritative: false,
    state: "SOURCE_DEGRADED_PARTIAL",
  };
  const html = buildDigestHtml({ ...base, sourceQuality: [source] });
  for (
    const text of [
      'scope="col"',
      "24/63 lecturas confirmadas",
      "38 sin respuesta",
      "39 sin lectura confirmada",
      "1 con acceso restringido",
    ]
  ) assert.ok(html.includes(text));
  const failed = buildDigestHtml({
    ...base,
    sourceQuality: [{ ...source, check_failed: true }],
  });
  assert.ok(failed.includes("Verificación no disponible"));
  assert.doesNotMatch(failed, /24\/63 lecturas confirmadas/);
});

Deno.test("Large digest remains table-based and keeps all 26 entries", () => {
  const html = buildDigestHtml({
    ...base,
    actuaciones: Array.from(
      { length: 26 },
      (_, i) => ({ ...act, id: String(i) }),
    ),
  });
  assert.equal(html.match(/Se incorpora memorial/g)?.length, 26);
  assert.equal(
    html.match(/<table /g)?.length,
    html.match(/<\/table>/g)?.length,
  );
  assert.ok(html.includes("<!--[if mso]>"));
  assert.ok(html.includes("andromeda-simbolo-v2.png"));
  assert.ok(new TextEncoder().encode(html).length < 90_000);
});

Deno.test("Coverage explains extraction settings and separates CPACA and tutela readings from incorporated events", () => {
  const common = {
    expected_count: 3, usable_confirmed_count: 2, attempted_count: 2, success_count: 2,
    success_empty_count: 0, not_found_count: 0, restricted_count: 0, pending_upstream_count: 0, error_count: 0,
    state: "SOURCE_DEGRADED_PARTIAL" as const, authoritative: false,
  };
  const html = buildDigestHtml({ ...base, coverageIncomplete: false, sourceQuality: [
    { ...common, source: "publicaciones", label: "Publicaciones", extraction_disabled_count: 1 },
    { ...common, source: "samai_estados", label: "SAMAI Estados", chain: ["CPACA"] },
    { ...common, source: "samai_estados", label: "SAMAI Estados (tutelas)", chain: ["TUTELA"] },
  ] });
  assert.match(html, /1 con extracción deshabilitada, fuera del total/);
  assert.match(html, /Cada fila cuenta tus asuntos/);
  assert.doesNotMatch(html, /globales/);
  assert.match(html, /2\/3 lecturas confirmadas/);
  assert.match(html, /SAMAI Estados \(CPACA\)/);
  assert.match(html, /SAMAI Estados \(tutelas\)/);
  assert.match(html, /1 novedad registrada/);
  assert.match(html, /Cobertura por verificar/);
  assert.match(html, /plan diario completo/);
});

Deno.test("Publication, ruling, fixing and registration dates remain independent", () => {
  const html = buildDigestHtml({
    ...base,
    actuaciones: [{ ...act, act_date: "2025-02-01", fecha_registro_source: "2025-02-02" }],
    estados: [{
      id: "event", work_item_id: item.id, title: "Resolución", source: "publicaciones",
      fecha_fijacion: null, fecha_publicacion_portal: "2025-02-03", fecha_providencia: "2025-02-01",
      detected_at: at, observacion: null, documents: [], document_availability: "NO_CONSULTADO",
    }],
  });
  for (const text of ["CPNU · 1 de feb", "Registro 2 de feb", "Publicación 3 de feb", "Providencia 1 de feb", "Fijación sin confirmar"]) {
    assert.ok(html.includes(text), text);
  }
});

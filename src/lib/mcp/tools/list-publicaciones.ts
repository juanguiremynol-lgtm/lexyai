import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { extractAutoHeaderDate } from "../../auto-header-date";
import { publicationTitleDateDiscrepancy } from "../../publication-title-date";
import { readOrderDateReviews, type OrderDateReview } from "../../reviewed-order-dates";
import { PUBLICATION_ASSOCIATION_SELECT, publicationAssociation, publicationPageSummary } from "../publication-association";
import { bogotaDayStartUTC, errorResult, requireAuth, resolveWorkItem, sbForUser, textResult } from "../shared";

export default defineTool({
  name: "list_publicaciones",
  title: "Estados electrónicos de un asunto",
  description:
    "Lists electronic estados / publicaciones procesales for one matter, newest fijación first. Identify the matter by radicado or work item id. " +
    "Cada fila conserva la fecha_providencia estructurada de la fuente y añade una señal de calidad: " +
    "fecha_auto_encabezado (fecha candidata detectada solo en un segmento de encabezado reconocible y delimitado " +
    "del texto del auto —contexto de despacho/tribunal, antes del primer campo de identificación procesal y una " +
    "única fecha válida en línea de lugar y fecha; planillas de estados, citas, fechas múltiples o vinculación dudosa dan null=desconocido—), " +
    "su estado (detectada|desconocida|no_verificable) y discrepancia_fecha_providencia " +
    "con ambas procedencias cuando difieren. Si hay un cotejo de los PDF vigentes, identifica la fecha impresa en la providencia, la fecha de la fila de la planilla o el dato del proveedor, sus páginas y huellas. discrepancia_fecha_titulo compara la fecha guardada con la fecha incluida en el título, sin acreditar cuál es correcta. Nunca devuelve el texto del auto ni reescribe la fecha fuente. " +
    "Incluye historial con asociación no acreditada señalada y procedencia; sin alerta no prueba acreditación. Conteos de página, no totales ni último estado acreditado. Continúa con next_offset.",
  inputSchema: {
    radicado: z
      .string()
      .trim()
      .optional()
      .describe("Radicado en cualquier forma: 23 dígitos, con guiones, con espacios, base de 21 dígitos, 22 dígitos sin cero inicial o base+instancia."),
    id: z.string().uuid().optional().describe("UUID del asunto."),
    date_from: z.string().optional().describe("Fecha inicial YYYY-MM-DD (sobre fecha_fijacion)."),
    date_to: z.string().optional().describe("Fecha final YYYY-MM-DD (sobre fecha_fijacion)."),
    limit: z.number().int().min(1).max(200).optional().describe("Máximo de filas (default 50)."),
    offset: z.number().int().min(0).max(100000).optional().describe("Desplazamiento de página (default 0); usa next_offset. No es un snapshot.") ,
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ radicado, id, date_from, date_to, limit, offset }, ctx) => {
    const unauth = requireAuth(ctx);
    if (unauth) return errorResult(unauth);
    const sb = sbForUser(ctx);
    const resolved = await resolveWorkItem(sb, { id, radicado });
    const item = resolved.item;
    if (resolved.error || !item) return errorResult(resolved.error ?? "Asunto no encontrado.");

    let q = sb
      .from("work_item_publicaciones")
      .select(`id, fecha_fijacion, fecha_desfijacion, fecha_providencia, tipo_publicacion, title, annotation, despacho, source, pdf_available, detected_at, ${PUBLICATION_ASSOCIATION_SELECT}`)
      .eq("work_item_id", item.id as string)
      .or("is_archived.is.null,is_archived.eq.false")
      .order("fecha_fijacion", { ascending: false })
      .order("id", { ascending: false })
      .range(offset ?? 0, (offset ?? 0) + (limit ?? 50));
    // timestamptz column: bound by Bogota day instants, not date strings.
    if (date_from) q = q.gte("fecha_fijacion", bogotaDayStartUTC(date_from));
    if (date_to) q = q.lt("fecha_fijacion", bogotaDayStartUTC(date_to, 1));

    const { data, error: qErr } = await q;
    if (qErr) return errorResult(qErr.message);
    const hasMore = (data?.length ?? 0) > (limit ?? 50);
    const rows = (data ?? []).slice(0, limit ?? 50);

    // Quality signal: candidate date from the auto's header text only. The
    // SECURITY INVOKER RPC returns a short prefix for RLS-visible rows, so the
    // full text never leaves the database. An extraction failure degrades to
    // "no_verificable" — never to a reliable-looking date.
    let headerState: "ok" | "no_verificable" = "ok";
    const headerDates = new Map<string, string | null>();
    const reviewedDates = new Map<string, OrderDateReview>();
    let reviewFailed = false;
    if (rows.length) {
      const ids = rows.map((r) => r.id as string);
      const [{ data: prefixes, error: pErr }, reviews] = await Promise.all([
        sb.rpc("publicacion_auto_text_prefix", { p_ids: ids }),
        readOrderDateReviews(ids, p_ids => sb.rpc("pp_current_reviewed_order_dates", { p_ids }))
          .catch(() => { reviewFailed = true; return []; }),
      ]);
      for (const review of reviews) reviewedDates.set(review.publication_id, review);
      if (pErr) {
        headerState = "no_verificable";
      } else {
        for (const p of prefixes ?? []) {
          headerDates.set(p.id as string, extractAutoHeaderDate(p.texto_prefix));
        }
      }
    }

    const publicaciones = rows.map((r) => {
      const review = reviewedDates.get(r.id as string);
      const candidate = review?.printed_order_date ?? headerDates.get(r.id as string) ?? null;
      const structured = typeof r.fecha_providencia === "string"
        ? (r.fecha_providencia as string).slice(0, 10)
        : null;
      const discrepancia = review ? {
        fecha_estructurada: review.compared_date,
        fecha_encabezado: review.printed_order_date,
        procedencia_estructurada: review.compared_source,
        procedencia_encabezado: "providencia_pdf_original",
        fecha_providencia_actual: structured,
        articulo: review.article, pagina_auto: 1, sha256_auto: review.order_sha256,
        pagina_planilla: review.sheet_page, sha256_planilla: review.sheet_sha256, cotejado_en: review.reviewed_at,
      } : structured && candidate && structured !== candidate
        ? {
          fecha_estructurada: structured,
          fecha_encabezado: candidate,
          procedencia_estructurada: "fuente",
          procedencia_encabezado: "texto_auto_encabezado",
        }
        : null;
      return {
        ...publicationAssociation(r, item.radicado),
        discrepancia_fecha_titulo: publicationTitleDateDiscrepancy(r.title, r.fecha_providencia),
        fecha_auto_encabezado: candidate,
        fecha_auto_encabezado_estado: review ? "detectada" : headerState === "no_verificable"
          ? "no_verificable"
          : candidate
          ? "detectada"
          : "desconocida",
        discrepancia_fecha_providencia: discrepancia,
        cotejo_fecha_documental_estado: review ? "verificado" : reviewFailed ? "no_verificable" : "sin_cotejo_vigente",
      };
    });

    return textResult(
      `${resolved.note ? `${resolved.note}\n` : ""}${rows.length} registros de historial en esta página para ${item.radicado ?? item.id}; no acredita asociación documental.`,
      { resolucion: resolved.note ?? null, work_item: item, publicaciones,
        resumen_publicaciones: publicationPageSummary(publicaciones),
        has_more: hasMore, next_offset: hasMore ? (offset ?? 0) + rows.length : null },
    );
  },
});

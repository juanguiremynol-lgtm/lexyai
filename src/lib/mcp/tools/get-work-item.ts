import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { errorResult, requireAuth, resolveWorkItem, sbForUser, textResult } from "../shared";
import { hasUsableRadicado, judicialQueryState, JUDICIAL_QUERY_LABELS } from "../../monitoring-reason";
import { isVerifiedSuccess, publicCheckStatus, sourceEvidence, syncCheckState } from "../sync-check-state";
import { PUBLICATION_ASSOCIATION_SELECT, publicationAssociation, publicationPageSummary } from "../publication-association";
import { SAMAI_ACT_SELECT, withSamaiReading } from "../samai-act-projection";
import { institutionalMonitoring, latestMonitoringEvidence } from "../../institutional-monitoring";
import { privatePetitionDeadlineLabel } from "../../deadline-labels";

export default defineTool({
  name: "get_work_item",
  title: "Detalle de asunto",
  description:
    "Fetches one legal matter with recent actuaciones and estados. The latest actuación in the summary comes from the dated stored rows when available, with its origin and the matter's original summary shown separately. Per-source verified_success requires a complete scope observed today in Bogotá and PP's required daily plan; a complete recent window with a partial/unknown daily plan stays pending. vigilancia_institucional distinguishes enabled monitoring, actual source enrollment and verified coverage with observation IDs. Evidence distinguishes a stored read from a new query and does not certify historical coverage. Publication association warnings remain visible as history, never accredited; absence of a warning is not proof. Counts are bounded page counts. For PETICION it also returns `peticion`: sheet creation date vs presentation date, source and support, components, per-component first business day, due date, live status (ACTIVE/OVERDUE/ANSWERED/PENDING_EVIDENCE or FALTA_FECHA_PRESENTACION), provisional vs effective due, legal basis, next tutela review date and active alerts.",
  inputSchema: {
    id: z.string().uuid().optional().describe("work_item UUID."),
    tracking_key: z.string().regex(/^sgc-[0-9a-f]{64}$/).optional().describe("Clave exacta del seguimiento formal de Windows para releer su recibo."),
    radicado: z
      .string()
      .trim()
      .optional()
      .describe(
        "Radicado en cualquier forma: 23 dígitos, con guiones, con espacios, base de 21 dígitos, 22 dígitos sin el cero inicial o base+instancia.",
      ),
    verbose: z
      .boolean()
      .optional()
      .describe("Si es true devuelve el objeto work_item crudo completo (~150 campos internos). Default false."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ id, radicado, verbose, tracking_key }, ctx) => {
    const unauth = requireAuth(ctx);
    if (unauth) return errorResult(unauth);
    if (!id && !radicado) return errorResult("Indica el id o el radicado del asunto.");
    const sb = sbForUser(ctx);
    const resolved = await resolveWorkItem(sb, { id, radicado }, "*");
    if (resolved.error || !resolved.item) {
      return errorResult(resolved.error ?? "Asunto no encontrado (o no pertenece a tu cuenta).");
    }
    const item = resolved.item as Record<string, any>;
    let seguimiento_formal: unknown;
    if (tracking_key) {
      const { data, error } = await sb.rpc("mcp_read_formal_followup", {
        p_work_item_id: item.id, p_tracking_key: tracking_key,
      } as never);
      if (error) return errorResult(`No se pudo releer el seguimiento formal: ${error.message}`);
      seguimiento_formal = data;
    }
    const { data: checks, error: checksError } = await sb.from("work_item_sync_timeline")
      .select("id, provider, operation, status, error_code, records_inserted, records_skipped, started_at, finished_at, created_at, metadata")
      .eq("work_item_id", item.id).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(50);
    if (checksError) return errorResult("No se pudo verificar el historial de consultas; no se informa como sin novedades.");
    const seen = new Set<string>();
    const queryStates = (checks ?? []).filter((c) => {
      const key = `${c.provider}:${c.operation}`;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).map((c) => {
      const { state, label } = syncCheckState(item.radicado, c);
      const { metadata: _metadata, ...safeCheck } = c;
      return { ...safeCheck, status: publicCheckStatus(c), state, label,
        verified_success: isVerifiedSuccess(c), evidencia_fuente: sourceEvidence(c) };
    });

    const [actsResult, estadosResult, deadlinesResult, hearingsResult, enrolled] = await Promise.all([
      sb.from("work_item_acts")
        .select(`id, act_date, act_type, description, despacho, source, detected_at, ${SAMAI_ACT_SELECT}`)
        .eq("work_item_id", item.id)
        .or("is_archived.is.null,is_archived.eq.false")
        .order("act_date", { ascending: false, nullsFirst: false })
        .order("id", { ascending: false })
        .limit(20),
      sb.from("work_item_publicaciones")
        .select(`id, fecha_fijacion, fecha_desfijacion, fecha_providencia, tipo_publicacion, title, annotation, despacho, source, pdf_available, detected_at, ${PUBLICATION_ASSOCIATION_SELECT}`)
        .eq("work_item_id", item.id)
        .or("is_archived.is.null,is_archived.eq.false")
        .order("fecha_fijacion", { ascending: false })
        .order("id", { ascending: false })
        .limit(20),
      sb.from("work_item_deadlines")
        .select("id, deadline_type, label, trigger_date, deadline_date, business_days_count, status")
        .eq("work_item_id", item.id)
        .eq("status", "PENDING")
        .order("deadline_date", { ascending: true })
        .limit(20),
      sb.from("work_item_hearings")
        .select("id, custom_name, status, scheduled_at, modality, location")
        .eq("work_item_id", item.id)
        .order("scheduled_at", { ascending: true })
        .limit(10),
      sb.from("work_item_provider_enrollment")
        .select("provider_key")
        .eq("work_item_id", item.id)
        .eq("enabled", true)
        .order("provider_key")
        .limit(501),
    ]);
    const failedRead = [actsResult, estadosResult, deadlinesResult, hearingsResult].find((r) => r.error);
    if (failedRead?.error) return errorResult(`No se pudo leer el detalle del asunto: ${failedRead.error.message}`);
    // PETICION: structured, live (Bogotá) status computed read-only by the database.
    let peticion: unknown = null;
    if (item.workflow_type === "PETICION") {
      const { data: ps, error: psError } = await sb.rpc("peticion_status", { p_work_item_id: item.id } as never);
      if (psError) return errorResult(`No se pudo calcular el estado de la petición: ${psError.message}`);
      peticion = ps;
    }
    const acts = actsResult.data ?? [];
    const latestStoredAct = acts.find((act) => act.act_date != null);
    const lastActionOnMatter = {
      fecha: item.last_action_date ?? null,
      descripcion: item.last_action_description ?? null,
    };
    const estados = (estadosResult.data ?? []).map((r) => publicationAssociation(r, item.radicado));
    const privatePetition = (peticion as { recipient_type?: string } | null)?.recipient_type === "PARTICULAR";
    const deadlines = deadlinesResult.data?.map((deadline) =>
      privatePetition && deadline.deadline_type.startsWith("RESPUESTA_PETICION_")
        ? { ...deadline, label: privatePetitionDeadlineLabel(deadline.label) }
        : deadline,
    );
    const hearings = hearingsResult.data;
    const providers = enrolled.error || !enrolled.data || enrolled.data.length > 500
      ? null : enrolled.data.map((row) => row.provider_key);
    const monitoringChecks = latestMonitoringEvidence(checks ?? []).map((row) => ({
      id: row.id, provider: row.provider, estado: syncCheckState(item.radicado, row).state,
      finished_at: row.finished_at, error_code: row.error_code,
      verified_success: isVerifiedSuccess(row), evidencia_fuente: sourceEvidence(row),
    }));

    const resumen = {
      radicado: item.radicado ?? null,
      titulo: item.title ?? null,
      workflow_type: item.workflow_type ?? null,
      stage: item.stage ?? null,
      status: item.status ?? null,
      despacho: item.authority_name ?? null,
      ciudad: item.authority_city ?? null,
      departamento: item.authority_department ?? item.departamento ?? null,
      demandantes: item.demandantes ?? null,
      demandados: item.demandados ?? null,
      client_id: item.client_id ?? null,
      ultima_actuacion: latestStoredAct ? latestStoredAct.act_date : lastActionOnMatter.fecha,
      ultima_actuacion_descripcion: latestStoredAct ? latestStoredAct.description : lastActionOnMatter.descripcion,
      ultima_actuacion_origen: latestStoredAct
        ? "ACTUACION_ALMACENADA"
        : (lastActionOnMatter.fecha != null || lastActionOnMatter.descripcion != null ? "RESUMEN_FICHA" : null),
      ultima_actuacion_id: latestStoredAct?.id ?? null,
      ultima_actuacion_segun_ficha: lastActionOnMatter,
    };

    // Procedural-relevant projection: keeps the AI context window focused.
    const ITEM_FIELDS = [
      "id", "radicado", "workflow_type", "cgp_phase", "stage", "status", "lifecycle_state", "updated_at",
      "title", "description",
      "authority_name", "authority_email", "authority_city", "authority_department",
      "demandantes", "demandados", "client_id",
      "cgp_class", "cgp_variant", "cgp_cuantia", "cgp_instancia",
      "ponente", "clase_proceso", "tipo_proceso", "fecha_radicado",
      "total_actuaciones", "total_sujetos_procesales",
      "monitoring_enabled", "last_successful_sync_at", "created_at",
    ] as const;
    const source = item as Record<string, unknown>;
    const slimItem: Record<string, unknown> = {};
    for (const key of ITEM_FIELDS) {
      if (source[key] !== undefined && source[key] !== null) slimItem[key] = source[key];
    }

    return textResult(
      `${resolved.note ? `${resolved.note}\n` : ""}Asunto ${item.radicado ?? item.id} — ${item.workflow_type} — ${item.authority_name ?? "despacho sin registrar"} — muestra acotada: ${acts.length} actuaciones, ${estados.length} registros de estados (historial, no acreditación), ${deadlines?.length ?? 0} términos activos.`,
      {
        resolucion: resolved.note ?? null,
        resumen,
        item: verbose ? item : slimItem,
        recent_acts: acts.map(withSamaiReading),
        recent_estados: estados ?? [],
        resumen_publicaciones: publicationPageSummary(estados),
        cobertura_historica: {
          estado: "NO_EVALUADA_EN_ESTA_CONSULTA",
          explicacion: "Una consulta reciente o una muestra de estados no acredita la cobertura histórica completa del asunto.",
        },
        terminos_activos: deadlines ?? [],
        ...(tracking_key ? { seguimiento_formal } : {}),
        ...(item.workflow_type === "PETICION" ? { peticion } : {}),
        audiencias: hearings ?? [],
        consultas: queryStates,
        consulta_estado: queryStates.length ? null : JUDICIAL_QUERY_LABELS[judicialQueryState({ compatible: hasUsableRadicado(item.radicado) })],
        vigilancia_institucional: institutionalMonitoring(item, providers, monitoringChecks),
      },
    );
  },
});

import { defineTool } from "@lovable.dev/mcp-js";
import { errorResult, requireAuth, sbForUser, textResult } from "../shared";
import { backendFailureResult, classifyBackendFailure, settleQuery, worstFailure } from "../backend-failure";

const MANAGE_TOOLS = [
  "add_note", "add_hearing", "update_work_item", "manage_deadline", "manage_task", "whatsapp_prepare",
  "create_work_item", "create_peticion", "register_peticion_presentation", "change_work_item_lifecycle", "move_work_item_stage", "resolve_stage_suggestion",
  "resolve_alert", "set_notification_state", "resolve_email_question", "add_email_association", "resolve_deadline_reviews",
  "resolve_detected_process",
  "assign_work_item_radicado",
  "create_client", "update_client", "record_formal_followup",
];

export default defineTool({
  name: "get_capabilities",
  title: "Permisos efectivos de esta conexión",
  description:
    "Read-only. Returns this connection's effective access level (read or manage) as decided by Andromeda's database for the verified user and OAuth client. Call before proposing any change.",
  inputSchema: {},
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (_args, ctx) => {
    const unauth = requireAuth(ctx);
    if (unauth) return errorResult(unauth);
    let sb: ReturnType<typeof sbForUser>;
    try { sb = sbForUser(ctx); } catch (thrown) { return backendFailureResult(classifyBackendFailure(thrown)); }
    // Each RPC is settled independently (sync throws included); an observed outage outranks other symptoms.
    const results = await Promise.all([
      settleQuery<unknown>(() => sb.rpc("mcp_access_level")),
      settleQuery<unknown>(() => sb.rpc("mcp_caller_context")),
      settleQuery<unknown>(() => sb.rpc("mcp_mutation_availability")),
    ]);
    const failure = worstFailure(results.flatMap((r) => (r.failure ? [r.failure] : [])));
    if (failure) return backendFailureResult(failure);
    const [level, caller, availability] = results.map((r) => (r.ok ? r.data : null));
    const c = (caller ?? {}) as Record<string, unknown>;
    const a = availability as { verified?: boolean; tools?: Record<string, { available?: boolean; execution_available?: boolean }> } | null;
    if (a?.verified !== true || !a.tools) return errorResult("Disponibilidad no verificada; no se autoriza proponer cambios.");
    const peticion = await settleQuery<unknown>(() => sb.rpc("mcp_peticion_presentation_availability" as never));
    const peticionTool = peticion.ok ? peticion.data as { available?: boolean; execution_available?: boolean } | null : null;
    a.tools.register_peticion_presentation = {
      available: peticionTool?.available === true,
      execution_available: peticionTool?.execution_available === true,
    };
    const outlook = await settleQuery<unknown>(() => sb.rpc("mcp_create_peticion_v2_availability" as never));
    const outlookTool = outlook.ok ? outlook.data as { available?: boolean; execution_available?: boolean } | null : null;
    const followup = await settleQuery<unknown>(() => sb.rpc("mcp_formal_followup_availability" as never));
    const formal = followup.ok ? followup.data as { available?: boolean; execution_available?: boolean } | null : null;
    a.tools.record_formal_followup = {
      available: formal?.available === true,
      execution_available: formal?.execution_available === true,
    };
    const classified = await settleQuery<unknown>(() => sb.rpc("mcp_create_peticion_v3_availability" as never));
    const classifiedTool = classified.ok
      ? classified.data as { available?: boolean; execution_available?: boolean } | null : null;
    const verified = level !== "none" && c.authenticated === true;
    const hasGrant = verified && (level === "manage" || level === "first_party");
    const available = MANAGE_TOOLS.filter((name) => hasGrant && a.tools?.[name]?.available === true);
    const canManage = available.length > 0;
    return textResult(
      !verified
        ? "La sesión de esta conexión no pudo verificarse. Vuelve a conectar el asistente e inicia sesión en Andromeda."
        : canManage
        ? "Esta conexión puede gestionar la cartera del usuario (siempre con su instrucción explícita)."
        : hasGrant
        ? "El permiso de gestión está confirmado, pero no hay acciones de escritura disponibles para esta conexión."
        : "Esta conexión es de solo lectura. Para gestionar, el usuario debe activar «Permitir gestionar» desde su sesión en Andromeda → Configuración → Conexiones; puede revocarlo en cualquier momento.",
      {
        access_level: level,
        surface: c.surface ?? null,
        oauth_client_id: c.oauth_client_id ?? null,
        can_manage: canManage,
        has_manage_grant: hasGrant,
        manage_tools: available,
        tool_availability: a.tools,
        petition_availability: {
          outlook_create_rpc: hasGrant && outlookTool?.available === true,
          outlook_create_rpc_execution: outlookTool?.execution_available === true,
          classified_create_rpc: hasGrant && classifiedTool?.available === true,
          classified_create_rpc_execution: classifiedTool?.execution_available === true,
        },
        correction_availability: {
          add_hearing_existing: hasGrant && a.tools.correct_hearing?.available === true,
          update_work_item_reclassification: hasGrant && a.tools.reclassify_work_item?.available === true,
        },
        access_verified: verified,
        reason: !verified ? "SESSION_UNVERIFIED" : hasGrant && !canManage ? "EXECUTION_UNAVAILABLE" : !hasGrant ? "READ_ONLY" : null,
        unavailable_manage_tools: MANAGE_TOOLS.filter((name) => !available.includes(name)),
        never_available: [
          "borrado definitivo (purga)",
          "administración de cuentas, contraseñas o roles",
          "envío de correos o mensajes",
          "dar por cumplido un término al descartar un correo, alerta o notificación (solo manage_deadline con instrucción explícita del usuario cierra un término)",
        ],
        how_to_enable: !verified ? "Reconecta el asistente e inicia sesión en Andromeda; no compartas credenciales ni tokens." : "Andromeda → Configuración → Conexiones (/app/settings/connections) → Permitir gestionar. Revocable en cualquier momento; la ejecución también debe estar disponible.",
      },
    );
  },
});

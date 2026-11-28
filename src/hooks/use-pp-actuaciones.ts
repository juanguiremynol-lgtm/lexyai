/**
 * Hook: usePpActuaciones
 * Fetches actuaciones for ALL work items from PP (Portal Publicaciones) Google Cloud API
 * using the numeric pp_id, and maps them to the WorkItemAct interface for UI compatibility.
 */

/**
 * Hook: usePpActuaciones
 *
 * Reads PP-sourced actuaciones for a single radicado from the Andromeda
 * Read API (`GET /radicados/:radicado/novedades?dias=N`) filtered to
 * `fuente = PP`. Maps to the `WorkItemAct` shape used by the UI.
 */

import { useQuery } from "@tanstack/react-query";
import type { WorkItemAct } from "@/pages/WorkItemDetail/tabs/WorkItemActCard";
import { andromedaProxy } from "@/lib/andromeda-proxy";
import { supabase } from "@/integrations/supabase/client";

// NOTE: the unified /actuaciones endpoint currently only emits fuente
// "CPNU" | "SAMAI". PP rows will appear here once the backend ingests them.
const PP_FUENTES = new Set(["PP", "PUBLICACIONES"]);

function toDateOnly(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return String(iso).slice(0, 10);
}

function mapToWorkItemAct(raw: any, idx: number, radicado: string): WorkItemAct {
  const description = raw?.descripcion?.trim() || "Sin descripción";
  const id = String(raw?.id ?? `pp-${radicado}-${idx}`);
  return {
    id,
    owner_id: "",
    work_item_id: "",
    description,
    event_summary: null,
    act_date: toDateOnly(raw?.fecha),
    act_date_raw: raw?.fecha ?? null,
    event_date: null,
    act_type: raw?.clase_proceso ?? null,
    source: "pp",
    source_platform: "pp",
    source_url: null,
    source_reference: null,
    sources: ["pp"],
    despacho: raw?.despacho ?? null,
    workflow_type: raw?.clase_proceso ?? null,
    scrape_date: null,
    hash_fingerprint: id,
    created_at: raw?.creado_en ?? new Date().toISOString(),
    date_confidence: "high",
    raw_data: {
      gcs_url_auto: raw?.gcs_url_auto ?? null,
      gcs_url_tabla: raw?.gcs_url_tabla ?? null,
      ...raw,
    },
    detected_at: raw?.creado_en ?? null,
    changed_at: null,
    instancia: null,
    fecha_registro_source: toDateOnly(raw?.creado_en),
    inicia_termino: null,
  };
}

export function usePpActuaciones(radicado: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: ["radicado-actuaciones", "PP", radicado],
    queryFn: async (): Promise<WorkItemAct[]> => {
      const res = await andromedaProxy<any>(`/radicados/${radicado!}/actuaciones`);
      if (!res.ok) {
        console.error(`[usePpActuaciones] proxy error`, res.error);
        throw new Error(`Andromeda proxy: ${res.error || "unknown"}`);
      }
      const body = res.body ?? {};
      const list: any[] = Array.isArray(body) ? body : (body?.actuaciones ?? body?.items ?? []);
      const filtered = list.filter((n) => PP_FUENTES.has(String(n?.fuente ?? "").toUpperCase()));
      const mapped = filtered.map((r, i) => mapToWorkItemAct(r, i, radicado!));
      mapped.sort((a, b) => {
        if (a.act_date && b.act_date && a.act_date !== b.act_date) return b.act_date.localeCompare(a.act_date);
        if (a.act_date && !b.act_date) return -1;
        if (!a.act_date && b.act_date) return 1;
        return a.id.localeCompare(b.id);
      });
      return mapped;
    },
    enabled: !!radicado && enabled,
    staleTime: 2 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export type PpSynchronization = { state: "complete" | "partial" | "pending" | "deduplicated"; code: string | null };

/** The existing authenticated app endpoint owns identity, authorization and
 * daily admission. The browser never calls the scraper or asks for a bypass. */
export async function resyncPpActuaciones(workItemId: string): Promise<PpSynchronization> {
  if (!workItemId.trim()) throw new Error("Falta identificar el asunto.");
  const { data, error } = await supabase.functions.invoke("sync-publicaciones-by-work-item", {
    body: { work_item_id: workItemId },
  });
  if (error) throw new Error("No se pudo confirmar la solicitud de sincronización de publicaciones.");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("La sincronización no devolvió un resultado verificable.");
  const rawCode = typeof data.error_code === "string" ? data.error_code : data.code;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,99}$/.test(rawCode) ? rawCode : null;
  if (data.status === "DAILY_LIMIT" && data.deduplicated === true) return { state: "deduplicated", code };
  if (data.pending_upstream === true || data.result_code === "PENDING_UPSTREAM") return { state: "pending", code };
  if (data.ok !== true) throw new Error(code ? `Sincronización no completada: ${code}` : "La sincronización no se completó.");
  return { state: data.source_complete === true && data.pp_window?.daily_plan_complete === true ? "complete" : "partial", code };
}

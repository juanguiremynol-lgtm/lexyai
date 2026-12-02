import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { canonicalizeProvider, isProviderAttributable } from "@/lib/syncVocabulary";
import { hasCurrentSourceObservation, hasRequiredDailyPlan } from "@/lib/monitoring-daily-plan";

type TimelineEvidence = { provider: string | null; providers?: string[] | null; operation: string;
  status: string; error_code: string | null; metadata: Record<string, unknown> | null };
type Source = { key: string; label: string; operations: string[] };

export function sourceSummaryLabel(status: string): string {
  const labels: Record<string, string> = {
    SUCCESS: "Resultado informado", OK: "Resultado informado",
    NOT_FOUND: "No localizado", LECTURA_PARCIAL: "Lectura parcial",
    ERROR: "Error de consulta", FAILED: "Error de consulta",
    NOT_ATTEMPTED: "Sin consulta registrada", PENDING: "Consulta pendiente",
  };
  return labels[status.toUpperCase()] ?? `Estado reportado: ${status}`;
}

function sourcesFor(workflow: string): Source[] {
  const ordinary: Source[] = [
    {key:"cpnu",label:"CPNU (actuaciones)",operations:["acts"]},
    {key:"publicaciones",label:"Publicaciones Procesales (estados)",operations:["publicaciones","estados"]},
  ];
  const administrative: Source[] = [
    {key:"samai",label:"SAMAI (actuaciones)",operations:["acts"]},
    {key:"samai_estados",label:"SAMAI (estados)",operations:["publicaciones","estados"]},
  ];
  return workflow === "CPACA" ? administrative : workflow === "TUTELA" ? [...ordinary,...administrative]
    : ["CGP","LABORAL","PENAL_906","EJECUTIVO"].includes(workflow) ? ordinary : [];
}

/** Rows are newest first. No-query deduplication cannot erase an earlier read;
 * an explicitly incomplete stored read is itself evidence of a current gap. */
export function unverifiedSources(workflow: string, rows: TimelineEvidence[], now = new Date(), enrolled?: string[]): string[] {
  const known = sourcesFor(workflow);
  const sources = enrolled ? [...new Set(enrolled)].map((key) =>
    known.find((source) => source.key === key) ?? { key, label: key, operations: ["acts", "publicaciones", "estados"] }) : known;
  return sources.filter((source) => {
    const row = rows.find((r) => {
      const providers = canonicalizeProvider(r.providers?.length ? r.providers.join("+") : r.provider).providers;
      if (!isProviderAttributable(providers) || !providers.includes(source.key) || !source.operations.includes(r.operation)) return false;
      if (r.status === "skipped") return false;
      if (r.status === "deduplicated" && r.error_code !== "PP_STORED_READ_INCOMPLETE") return false;
      return true;
    });
    const observed = row?.metadata?.source_observed_at;
    return !row || !["success","empty"].includes(row.status) || row.error_code !== null ||
      row.metadata?.source_complete !== true || !hasCurrentSourceObservation([source.key], observed, now) ||
      !hasRequiredDailyPlan([source.key], row.metadata);
  }).map((source) => source.label);
}

export function MonitoringEvidenceBanner({ workItemId, workflow, enabled, radicado }: {
  workItemId: string; workflow: string; enabled: boolean; radicado: string | null;
}) {
  const active = Boolean(enabled && radicado && sourcesFor(workflow).length);
  const {data, isLoading, error} = useQuery({
    queryKey:["monitoring-evidence-banner",workItemId], enabled:active, staleTime:60_000, refetchInterval:60_000,
    queryFn:async()=>{
      const [timeline, enrollment] = await Promise.all([
        supabase.from("work_item_sync_timeline")
          .select("provider,providers,operation,status,error_code,metadata").eq("work_item_id",workItemId)
          .order("created_at",{ascending:false}).order("id",{ascending:false}).limit(200),
        supabase.from("work_item_provider_enrollment").select("provider_key")
          .eq("work_item_id", workItemId).eq("enabled", true).order("provider_key").limit(501),
      ]);
      if (timeline.error) throw timeline.error;
      const enrolled = enrollment.error || !enrollment.data || enrollment.data.length > 500
        ? null : enrollment.data.map((row) => row.provider_key);
      return { rows: (timeline.data ?? []) as TimelineEvidence[], enrolled };
    },
  });
  if (!active || isLoading) return null;
  const enrolled = data?.enrolled ?? null;
  const uncertain = enrolled ? unverifiedSources(workflow, data?.rows ?? [], new Date(), enrolled) : [];
  if (!error && enrolled?.length && !uncertain.length) return null;
  const message = error ? "No se pudo consultar el historial de vigilancia."
    : enrolled === null ? "No se pudo verificar la configuración de fuentes de este asunto."
    : enrolled.length === 0 ? "El asunto está habilitado y aún no tiene fuentes inscritas."
    : `No hay una consulta completa de hoy acreditada para ${uncertain.join(", ")}.`;
  return <div role="alert" className="rounded-md border border-amber-500/50 bg-amber-50 p-4 text-sm text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
    <p className="font-semibold">Vigilancia sin confirmar</p>
    <p>{message}{" "}
      Los registros pueden estar incompletos. Revise la pestaña Sync y las fuentes oficiales.</p>
  </div>;
}

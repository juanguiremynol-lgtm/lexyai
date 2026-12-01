/**
 * PublicacionesPpTab — CGP "Publicaciones Procesales" = the electronic
 * *estado* (state list) posted by the court. Legally this is the same
 * concept as the CPACA "Estados" tab (see EstadosTab), just sourced from
 * the Rama Judicial's Publicaciones Procesales portal.
 *
 * The list is the union of:
 *   1. Local DB (`work_item_publicaciones` where source='publicaciones'):
 *      canonical rows persisted by the sync worker, including proxy
 *      `pdf_url` and, once the attachment queue downloads them, a
 *      `storage_path` we can serve from our private bucket.
 *   2. Andromeda Read API (`/radicados/:radicado/actuaciones` filtered
 *      to fuente=PP): whatever the upstream feed currently exposes.
 *
 * Rows are merged by `(normalized title, fecha)` so the tab badge and the
 * rendered list can never diverge (the previous bug where the tab showed
 * "Publicaciones 2" but the panel was empty).
 */

import { civilDate } from "@/lib/civil-date";
import { PRINTED_DATE_SELECT } from "@/lib/printed-date-evidence";
import { PrintedDateNotes } from "./PrintedDateNotes";
import { publicationTitleDateNotice } from "@/lib/publication-title-date";
import { ppPublicationDates, ppPublicationOrderDate } from "@/lib/pp-publication-dates";
import { useState } from "react";
import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Newspaper, Search, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { publicationHeaderDocument, estadoDocumentStatus, type EstadoDocumentRecovery } from "@/lib/estado-document-status";
import { openResolvedDocument } from "@/lib/open-document-window";
import { downloadDocument } from '@/lib/download-document';

import type { WorkItem } from "@/types/work-item";
import { getActuacionesSummary, type WorkItemAct } from "./WorkItemActCard";
import { usePpActuaciones, resyncPpActuaciones } from "@/hooks/use-pp-actuaciones";
import { supabase } from "@/integrations/supabase/client";
import { EstadosTable, type EstadoRow } from "./EstadosTable";
import { isDirectlyOpenable } from "@/lib/document-url-resolver";

interface Props {
  workItem: WorkItem;
}

function normalizeTitleKey(t: string | null | undefined): string {
  return (t || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function dateKey(d: string | null | undefined): string {
  return String(d || "").slice(0, 10);
}

function mergeKey(title: string | null | undefined, fecha: string | null | undefined): string {
  return `${normalizeTitleKey(title)}|${dateKey(fecha)}`;
}

/** Local `work_item_publicaciones` row joined with its downloaded attachment. */
interface LocalPub {
  id: string;
  printed_observations?: unknown;
  title: string | null;
  annotation: string | null;
  source: string | null;
  fecha_fijacion: string | null;
  fecha_providencia: string | null;
  published_at: string | null;
  date_source: string | null;
  detected_at: string | null;
  pdf_url: string | null;
  pdf_storage_path?: string | null;
  raw_data: Record<string, unknown> | null;
  tipo_publicacion: string | null;
}

function mapLocalPubToAct(p: LocalPub, fecha: string | null): WorkItemAct {
  const raw = (p.raw_data || {}) as Record<string, unknown>;

  return {
    id: `local-pub-${p.id}`,
    owner_id: "",
    work_item_id: "",
    description: p.title || "Sin descripción",
    event_summary: p.annotation?.trim() || null,
    act_date: dateKey(fecha),
    act_date_raw: fecha,
    event_date: null,
    act_type: null,
    source: "pp",
    source_platform: "pp",
    source_url: null,
    source_reference: null,
    sources: ["pp"],
    despacho: null,
    workflow_type: null,
    scrape_date: null,
    hash_fingerprint: `local-pub-${p.id}`,
    created_at: p.detected_at || new Date().toISOString(),
    date_confidence: civilDate(p.fecha_fijacion) ? "high" : "low",
    raw_data: {
      ...raw,
      tipo_publicacion: p.tipo_publicacion,
      __origin: "LOCAL_DB",
    },
    detected_at: p.detected_at,
    changed_at: null,
    instancia: null,
    fecha_registro_source: p.detected_at ? p.detected_at.slice(0, 10) : null,
    inicia_termino: null,
  };
}

export function PublicacionesPpTab({ workItem }: Props) {
  const [searchTerm, setSearchTerm] = useState("");
  const queryClient = useQueryClient();
  const radicado = workItem.radicado || null;

  const { data: apiActs, isLoading: apiLoading } = usePpActuaciones(radicado, !!radicado);

  // Local persisted publicaciones for this work item (source='publicaciones').
  // These rows are legally binding once inserted; they MUST appear in the
  // tab even when the upstream Read API returns nothing.
  const { data: localPubs, isLoading: localLoading } = useQuery({
    queryKey: ["work-item-publicaciones-local", "pp", workItem.id],
    queryFn: async (): Promise<LocalPub[]> => {
      const { data: pubs, error } = await supabase
        .from("work_item_publicaciones")
        .select(
          `id, title, annotation, source, tipo_publicacion, fecha_fijacion, fecha_providencia, published_at, date_source, detected_at, pdf_url, pdf_storage_path, raw_data, ${PRINTED_DATE_SELECT}`,
        )
        .eq("work_item_id", workItem.id)
        .eq("source", "publicaciones")
        .eq("is_archived", false);
      if (error) throw error;
      return (pubs ?? []) as unknown as LocalPub[];
    },
    enabled: !!workItem.id,
    staleTime: 60 * 1000,
  });

  const { data: recoveryDocuments = [] } = useQuery({
    queryKey: ['estado-document-recovery', workItem.id],
    queryFn: async (): Promise<EstadoDocumentRecovery[]> => {
      const { data, error } = await supabase.from('estado_attachment_queue')
        .select('id,publicacion_id,remote_url,filename,status,last_error,storage_path,validation_evidence').eq('work_item_id', workItem.id);
      if (error) throw error;
      return data ?? [];
    }, staleTime: 30_000,
  });
  const copyUrl = async (document: EstadoDocumentRecovery) => {
    const { data, error } = await supabase.functions.invoke('get-estado-attachment-url', {
      body: { publicacion_id: document.publicacion_id, storage_path: document.storage_path },
    });
    return !error && data?.source === 'storage' ? data.url : null;
  };
  const openCopy = async (document: EstadoDocumentRecovery) => {
    if (!await openResolvedDocument(() => copyUrl(document))) toast.error('No se pudo abrir la copia almacenada');
  };
  const downloadCopy = async (document: EstadoDocumentRecovery) => {
    try { const url = await copyUrl(document); if (!url) throw new Error('unavailable'); await downloadDocument(url, document.filename || 'documento.pdf'); }
    catch { toast.error('No se pudo descargar la copia almacenada'); }
  };

  const isLoading = apiLoading || localLoading;

  // A matching title and date may deduplicate display rows. Document evidence
  // belongs to the selected row.
  const acts = useMemo<WorkItemAct[]>(() => {
    const byTitleDate = new Map<string, { act: WorkItemAct; publicationDate: string | null; local: boolean }>();
    for (const a of apiActs ?? []) {
      const dates = ppPublicationDates({ raw_data: a.raw_data });
      const date = ppPublicationOrderDate(dates) ?? a.act_date;
      const key = mergeKey(a.description, a.act_date ?? date);
      if (!byTitleDate.has(key)) {
        byTitleDate.set(key, { act: { ...a, act_date: date }, publicationDate: dates.publicacion, local: false });
      }
    }
    for (const p of localPubs ?? []) {
      const dates = ppPublicationDates(p);
      const mapped = mapLocalPubToAct(p, ppPublicationOrderDate(dates));
      const key = mergeKey(mapped.description, dates.fijacion ?? dates.publicacion);
      const existing = byTitleDate.get(key);
      if (!existing || (!existing.local && !existing.publicationDate && dates.publicacion)) {
        byTitleDate.set(key, { act: mapped, publicationDate: dates.publicacion, local: true });
      }
    }
    const merged = [...byTitleDate.values()].map(entry => entry.act);
    merged.sort((a, b) => {
      const ad = a.act_date || "";
      const bd = b.act_date || "";
      if (ad && bd && ad !== bd) return bd.localeCompare(ad);
      if (ad && !bd) return -1;
      if (!ad && bd) return 1;
      return a.id.localeCompare(b.id);
    });
    return merged;
  }, [apiActs, localPubs]);

  const resyncMutation = useMutation({
    mutationFn: () => {
      if (!radicado) throw new Error("No radicado disponible");
      return resyncPpActuaciones(workItem.id);
    },
    onSuccess: (result) => {
      if (result.state === "complete") toast.success("Consulta de publicaciones completa");
      else toast.info(result.state === "deduplicated" ? "La consulta del día ya tiene un ciclo registrado" :
        result.state === "pending" ? "La consulta de publicaciones continúa pendiente" : "La lectura de publicaciones es parcial", {
          description: "Revise la evidencia y la causa en la pestaña Sync; esta respuesta no acredita cobertura diaria completa.",
        });
      queryClient.invalidateQueries({ queryKey: ["radicado-actuaciones", "PP", radicado] });
      queryClient.invalidateQueries({ queryKey: ["work-item-publicaciones-local", "pp", workItem.id] });
      queryClient.invalidateQueries({ queryKey: ["sync-timeline", workItem.id] });
      queryClient.invalidateQueries({ queryKey: ["monitoring-evidence-banner", workItem.id] });
    },
    onError: (err) => {
      toast.error("Error al resincronizar PP", {
        description: err instanceof Error ? err.message : "Error desconocido",
      });
    },
  });

  const filteredActs = acts?.filter((act) => {
    if (!searchTerm) return true;
    return (
      act.description?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      act.event_summary?.toLowerCase().includes(searchTerm.toLowerCase())
    );
  });

  if (!workItem.radicado) {
    return (
      <Card>
        <CardContent className="py-12">
          <div className="text-center">
            <div className="text-4xl mb-4">📋</div>
            <h3 className="font-semibold mb-2">Sin radicado asignado</h3>
            <p className="text-muted-foreground text-sm">
              Agrega un radicado al asunto para consultar publicaciones procesales.
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (isLoading) {
    return (
      <div className="space-y-3">
        {[1, 2, 3].map((i) => (
          <div key={i} className="rounded-lg border border-l-4 border-l-muted bg-muted/20 p-4">
            <div className="space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-px w-full" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-3 w-1/3 mt-2" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (!acts || acts.length === 0) {
    return (
      <Card>
        <CardContent className="py-12">
          <div className="text-center">
            <div className="text-4xl mb-4">📭</div>
            <h3 className="font-semibold mb-2">Sin estados (publicaciones procesales) registrados aún</h3>
            <p className="text-muted-foreground text-sm max-w-md mx-auto">
              Los estados electrónicos del despacho (publicaciones procesales) aparecerán aquí
              en cuanto la Rama Judicial los registre en este proceso.
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const summary = getActuacionesSummary(acts);

  // Map merged WorkItemAct[] → EstadoRow[] for the dense-grid table.
  const estadoRows: EstadoRow[] = (filteredActs ?? []).map((act) => {
    const raw = (act.raw_data ?? {}) as Record<string, unknown>;
    const rawTipo =
      (raw.tipo_publicacion as string | undefined) ||
      (raw.tipo_documento as string | undefined) ||
      (raw.tipoPublicacion as string | undefined) ||
      null;
    const isLocal = act.id.startsWith("local-pub-");
    const pub = isLocal ? localPubs?.find(p => p.id === act.id.slice("local-pub-".length)) : undefined;
    const dates = ppPublicationDates(pub ?? { raw_data: raw });
    const unaccredited = (pub?.raw_data as Record<string, any> | null | undefined)?.asociacion_no_acreditada;
    const header = pub ? publicationHeaderDocument(pub, recoveryDocuments) : null;
    const copy = header?.copy;
    const onOpenFile = copy ? () => void openCopy(copy) : undefined;
    const onDownloadFile = copy ? () => void downloadCopy(copy) : undefined;
    const apiHeader = isLocal ? null : publicationHeaderDocument({
      id: act.id, source: "pp", tipo_publicacion: rawTipo, pdf_url: null, raw_data: raw,
    }, []);
    const sourceUrl = header?.sourceUrl ?? apiHeader?.sourceUrl ?? null;
    return {
      asociacion_no_acreditada: unaccredited
        ? (typeof unaccredited.causa === "string" ? unaccredited.causa : "Asociación no acreditada por el contenido del documento.")
        : null,
      onDownloadFile,
      key: act.id,
      fuente: "PP",
      advertencia_fecha: pub ? publicationTitleDateNotice(pub.title, pub.fecha_providencia) : null,
      title: act.description || "Sin descripción",
      descripcion: act.event_summary,
      despacho: act.despacho || workItem.authority_name || null,
      tipo_documento: rawTipo,
      fecha: act.act_date || act.act_date_raw || null,
      fechas: isLocal || dates.fijacion || dates.providencia || dates.publicacion ? [
        { label: "Fijación", value: dates.fijacion },
        { label: "Providencia", value: dates.providencia },
        { label: "Publicación", value: dates.publicacion },
      ] : undefined,
      gcs_url_auto: (raw.gcs_url_auto as string | undefined) || null,
      gcs_url_tabla: (raw.gcs_url_tabla as string | undefined) || null,
      pdf_url: isDirectlyOpenable(sourceUrl) ? sourceUrl : null,
      separateRoleLinks: true,
      unclassifiedUrl: !isLocal && typeof raw.pdf_url === "string" ? raw.pdf_url : null,
      onOpenFile,
    };
  });

  return (
    <div className="space-y-4">
      {/* Summary header */}
      <div className="rounded-lg border bg-card p-4">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Newspaper className="h-5 w-5 text-foreground" />
              <h3 className="font-semibold text-foreground">Publicaciones Procesales</h3>
              <Badge variant="secondary">{summary.total}</Badge>
              <Badge variant="outline" className="text-xs">Estado electrónico</Badge>
            </div>
            <div className="flex items-center gap-2">
              {summary.newestDate && (
                <span className="text-xs text-muted-foreground hidden sm:inline">
                  Más reciente: {new Date(summary.newestDate + "T00:00:00").toLocaleDateString("es-CO", { day: "numeric", month: "short", year: "numeric" })}
                </span>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => resyncMutation.mutate()}
                disabled={resyncMutation.isPending}
                className="h-7 text-xs gap-1.5"
                title="Re-sincronizar publicaciones desde PP API"
              >
                <RefreshCw className={`h-3 w-3 ${resyncMutation.isPending ? 'animate-spin' : ''}`} />
                {resyncMutation.isPending ? "Sincronizando..." : "Re-sync"}
              </Button>
            </div>
          </div>

          {/* Search */}
          <div className="flex items-center gap-2 pt-1">
            <div className="relative">
              <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Buscar publicaciones..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-8 w-[200px] h-8 text-sm"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Filtered count */}
      {searchTerm && filteredActs && (
        <div className="text-sm text-muted-foreground">
          Mostrando {filteredActs.length} de {acts.length} publicaciones
        </div>
      )}

      {/* dense-grid dense table (Estados electrónicos) */}
      <PrintedDateNotes publications={localPubs ?? []} />
      {estadoRows.length > 0 && <EstadosTable rows={estadoRows} />}

      {recoveryDocuments.length > 0 && <section className="space-y-3">
        <h3 className="font-semibold">Copias asociadas</h3>
        {recoveryDocuments.map(document => {
          const state = estadoDocumentStatus(document);
          const publication = localPubs?.find(p => p.id === document.publicacion_id);
          const raw = publication?.raw_data as Record<string, any> | undefined;
          const pages = raw?.paquete?.paginas_caso ?? raw?.recuperacion_oficial?.paquete?.paginas_caso;
          return <div key={document.id} className="border-b py-3 text-sm">
            <p className="font-medium">{publication?.title || document.filename || 'Documento'}</p>
            <p className="text-muted-foreground">{state.label}. {state.reason}</p>
            {pages && <p>Paquete original · páginas del caso: {JSON.stringify(pages)}</p>}
            {state.available && <div className="flex gap-3">
              <Button variant="link" onClick={() => openCopy(document)}>Abrir archivo almacenado</Button>
              <Button variant="link" onClick={() => downloadCopy(document)}>Descargar</Button>
            </div>}
          </div>;
        })}
      </section>}
      {filteredActs?.length === 0 && (
        <Card>
          <CardContent className="py-8">
            <p className="text-center text-muted-foreground">
              No se encontraron publicaciones con los filtros aplicados.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

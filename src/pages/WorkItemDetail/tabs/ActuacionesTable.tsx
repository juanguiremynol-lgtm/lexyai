import { ActDocumentLinks } from '@/components/work-items/ActDocumentLinks';
import { actDocumentPresentation } from '@/lib/act-document-presentation';
import { samaiActReading } from "@/lib/samai-act-reading";
import { RelatedActDocuments } from '@/components/work-items/RelatedActDocuments';
import { ActAttachmentInventory } from '@/components/work-items/ActAttachmentInventory';
import { samaiGrantIdentity, sourceGrantToken } from '../../../../supabase/functions/_shared/samaiGrantIdentity';
/**
 * ActuacionesTable — dense dense-grid table used by every workflow
 * (CGP / CPACA / PENAL / LABORAL / TUTELA) to render actuaciones.
 *
 * Presentation-only: rows are already fetched and merged by the parent
 * tab (ActsTab / PublicacionesPpTab). No hooks, no queries, no fingerprint
 * logic here.
 */

import { cn } from "@/lib/utils";
import { programadoLabel } from "@/lib/colombia-date-utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { FileText, Table2, ExternalLink, HardDrive, Download, Eye } from "lucide-react";
import type { WorkItemAct } from "./WorkItemActCard";
import { isAbsoluteHttpUrl } from "@/lib/document-url-resolver";
import { summarizeActAttachments, knownDocumentPendingCause } from "@/lib/act-attachments-inventory";
import {
  extractActDocumentos,
  resolveActDocumentoUrl,
  actDocumentoState,
  actDocumentoStateLabel,
  actDocumentoLabel,
} from "@/lib/act-documentos";

// ─── helpers ────────────────────────────────────────────────────────────────

function parseFlexibleDate(input: string): Date | null {
  if (!input) return null;
  const s = String(input).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const [, y, m, d] = iso;
    const dt = new Date(Number(y), Number(m) - 1, Number(d));
    return isNaN(dt.getTime()) ? null : dt;
  }
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (dmy) {
    const [, dd, mm, yy] = dmy;
    let year = Number(yy);
    if (year < 100) year += 2000;
    const dt = new Date(year, Number(mm) - 1, Number(dd));
    return isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(s);
  return isNaN(dt.getTime()) ? null : dt;
}

function fmt(dateStr?: string | null): string {
  if (!dateStr) return "";
  const d = parseFlexibleDate(String(dateStr));
  if (!d) return String(dateStr);
  return d.toLocaleDateString("es-CO", { day: "2-digit", month: "short", year: "numeric" });
}

function pickAnotacion(act: WorkItemAct, reading: ReturnType<typeof samaiActReading>): string {
  const raw = act.raw_data as Record<string, unknown> | null | undefined;
  const rawAnotacion =
    (raw?.anotacion as string | undefined) ||
    (raw?.annotation as string | undefined) ||
    (raw?.Anotacion as string | undefined);

  const desc = act.description || "";
  const sepIdx = desc.indexOf(" - ");
  const parsedAnnotation =
    sepIdx > 0 && sepIdx < 80 ? desc.substring(sepIdx + 3).trim() : null;

  return (
    (reading?.expandStoredText ? reading.anotacion : "") ||
    (act.source?.toLowerCase() !== "samai" && rawAnotacion?.trim() ? rawAnotacion.trim() : "") ||
    parsedAnnotation ||
    (act.event_summary && act.event_summary !== act.description
      ? act.event_summary
      : "") ||
    ""
  );
}

function pickActionType(act: WorkItemAct): string {
  const desc = act.description || "";
  const sepIdx = desc.indexOf(" - ");
  if (sepIdx > 0 && sepIdx < 80) return desc.substring(0, sepIdx).trim();
  return desc || "—";
}

function pickInstancia(act: WorkItemAct): string {
  const raw = act.raw_data as Record<string, unknown> | null | undefined;
  return String(act.instancia || (raw?.instancia as string | undefined) || "");
}

function pickFechaRegistro(act: WorkItemAct): string {
  const raw = act.raw_data as Record<string, unknown> | null | undefined;
  return String(
    act.fecha_registro_source || (raw?.fecha_registro as string | undefined) || "",
  );
}

function pickIniciaTermino(act: WorkItemAct): string {
  const raw = act.raw_data as Record<string, unknown> | null | undefined;
  return String(
    act.inicia_termino ||
      (raw?.inicia_termino as string | undefined) ||
      (raw?.fecha_inicia_termino as string | undefined) ||
      "",
  );
}

function sourceChipClass(src: string): string {
  const s = (src || "").toLowerCase();
  if (s.includes("samai"))
    return "bg-purple-500/10 text-purple-700 dark:text-purple-300 border-purple-500/30";
  if (s.includes("cpnu"))
    return "bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/30";
  if (s === "pp" || s.includes("publicaciones"))
    return "bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/30";
  if (s.includes("tutela"))
    return "bg-teal-500/10 text-teal-700 dark:text-teal-300 border-teal-500/30";
  return "bg-muted text-muted-foreground border-border";
}

// ─── document buttons ──────────────────────────────────────────────────────

interface SamaiAnexoDocumento {
  urlVer?: string | null;
  urlDescarga?: string | null;
  descripcion?: string | null;
}

function extractSamaiAttachments(act: WorkItemAct): SamaiAnexoDocumento[] {
  const raw = act.raw_data as Record<string, unknown> | null | undefined;
  const isSamai =
    act.source === "samai" ||
    (act.sources?.some((s) => s?.toLowerCase() === "samai") ?? false);
  if (!isSamai || !raw) return [];
  const arr = raw.anexos_documentos;
  if (!Array.isArray(arr)) return [];
  return arr.filter(
    (x): x is SamaiAnexoDocumento =>
      !!x && typeof x === "object" && (("urlVer" in x) || ("urlDescarga" in x)),
  );
}

function DefaultDocButtons({ act }: { act: WorkItemAct }) {
  const isSamai = act.source?.toLowerCase() === 'samai' || act.sources?.some(s => s?.toLowerCase() === 'samai');
  if (isSamai) return <SamaiDocumentInventory act={act} />;
  const raw = act.raw_data as Record<string, unknown> | null | undefined;
  // CPNU documents use the same reading/failure policy as the global view.
  // Legacy URLs with FALLIDO/disponible=true never become download buttons.
  if (extractActDocumentos(act.documentos).length || Array.isArray(raw?.documentos_respaldo_publico)) {
    return <ActAttachmentInventory act={act as any} />;
  }
  // Only absolute provider URLs may become links. Anything else (a storage
  // object path) would be resolved against the app origin → SPA 404.
  const abs = (v: unknown): string | undefined =>
    isAbsoluteHttpUrl(v) ? (v as string).trim() : undefined;
  const autoUrl = abs(raw?.gcs_url_auto);
  const tablaUrl = abs(raw?.gcs_url_tabla);
  const pdfIndividualUrl = abs(raw?.pdf_individual_url);
  const proxyPdfUrl = abs(raw?.pdf_url);
  const samai = extractSamaiAttachments(act);
  const clasificada = (raw?.estado as string | undefined)?.toUpperCase() === "CLASIFICADA";
  // ITER64 — CPNU act-level documents live in the dedicated `documentos`
  // column, not in raw_data. Announced-without-link descriptors must still be
  // shown: hiding them reads as "the provider has no file", a false absence.
  // ITER66 — the download URL lives in `gcs_url` (repo-wide convention);
  // `url` is only our alias and is absent on older rows.
  const cpnuDocs = extractActDocumentos(act.documentos);
  const announcedNoLink = cpnuDocs.filter(
    (d) =>
      !resolveActDocumentoUrl(d) &&
      (typeof d.nombre === "string" || typeof d.descripcion === "string"),
  );

  const items: Array<{ href: string; icon: JSX.Element; label: string; title?: string }> = [];
  if (autoUrl?.trim())
    items.push({ href: autoUrl, icon: <FileText className="h-3 w-3" />, label: "Auto" });
  if (tablaUrl?.trim())
    items.push({ href: tablaUrl, icon: <Table2 className="h-3 w-3" />, label: "Tabla" });
  if (pdfIndividualUrl?.trim())
    items.push({
      href: pdfIndividualUrl,
      icon: <ExternalLink className="h-3 w-3" />,
      label: "PDF",
    });
  if (!items.length && proxyPdfUrl?.trim())
    items.push({
      href: proxyPdfUrl,
      icon: <ExternalLink className="h-3 w-3" />,
      label: "PDF",
    });
  if (!clasificada) {
    for (const doc of samai) {
      if (doc.urlVer)
        items.push({
          href: doc.urlVer,
          icon: <Eye className="h-3 w-3" />,
          label: "Ver",
          title: doc.descripcion || undefined,
        });
      if (doc.urlDescarga)
        items.push({
          href: doc.urlDescarga,
          icon: <Download className="h-3 w-3" />,
          label: "Descargar",
          title: doc.descripcion || undefined,
        });
    }
  }
  // CPNU act documents with a resolved provider link.
  for (const d of cpnuDocs) {
    const href = resolveActDocumentoUrl(d);
    if (!href) continue;
    items.push({
      href,
      icon: <Download className="h-3 w-3" />,
      label: actDocumentoLabel(d).slice(0, 24),
      title: String(d.descripcion ?? d.nombre ?? "Documento"),
    });
  }

  if (!items.length && clasificada) {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-300">
        Clasificado
      </span>
    );
  }
  if (!items.length && announcedNoLink.length > 0) {
    return (
      <div className="flex flex-col gap-1">
        {announcedNoLink.map((d, i) => (
          <span
            key={i}
            title={`${actDocumentoLabel(d)} — ${actDocumentoStateLabel(actDocumentoState(d))}`}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-300"
          >
            <FileText className="h-3 w-3" />
            <span className="truncate max-w-[110px]">
              {actDocumentoLabel(d)}
            </span>
            <span className="opacity-70">{actDocumentoStateLabel(actDocumentoState(d))}</span>
          </span>
        ))}
      </div>
    );
  }
  if (!items.length) return <span className="text-muted-foreground/40">—</span>;

  return (
    <div className="flex items-center gap-1 flex-wrap">
      {items.map((it, i) => (
        <a
          key={i}
          href={it.href}
          target="_blank"
          rel="noopener noreferrer"
          title={it.title || it.label}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border border-border/60 hover:bg-muted/60 text-foreground/80 hover:text-foreground transition-colors"
        >
          {it.icon}
          <span>{it.label}</span>
        </a>
      ))}
    </div>
  );
}

/** The table is the active act view. Keep document evidence visible here too;
 * a source classification does not establish a documentary access denial. */
function SamaiDocumentInventory({ act }: { act: WorkItemAct }) {
  const raw = act.raw_data as Record<string, unknown> | null | undefined;
  const descriptors = [
    ...extractActDocumentos(act.documentos),
    ...extractActDocumentos(raw?.anexos_documentos),
  ];
  const seen = new Set<string>();
  const documents = descriptors.filter((doc, index) => {
    const d = doc as unknown as Record<string, unknown>;
    const grant = samaiGrantIdentity(d);
    const nativeId = d.id && d.id !== sourceGrantToken(d) ? d.id : null;
    const identity = (grant ? JSON.stringify([grant, nativeId, String(d.solicitud || ''), String(d.indice_actuacion || '').replace(/^0+(?=\d)/,'')]) : null) || d.id || d.tokenDocumento || d.id_documento || d.url_origen || d.urlDescargaOriginal || d.urlDescarga || d.url || d.urlVer || d.gcs_url;
    const key = identity ? String(identity) : `unlinked:${index}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const inventory = summarizeActAttachments({ ...act, documentos: documents });
  return (
    <div className="flex min-w-[220px] flex-col gap-1 text-xs" aria-label="Inventario documental de la actuación">
      <span className="font-medium">{inventory.anunciados === null ? 'Total de anexos no informado' : `${inventory.anunciados} anexo(s) anunciado(s)`}</span>
      <span className="text-muted-foreground">{inventory.causa}</span>
      {documents.map((doc, index) => {
        const d = doc as unknown as Record<string, unknown>;
        const presentation = actDocumentPresentation(d);
        const cause = presentation.original ? null : knownDocumentPendingCause(doc);
        const fileReading = d.archivo_verificacion as { formato?: string; lectura_completa?: boolean; crc_comprobado?: boolean; miembros?: { name: string }[]; hojas_leidas?: number } | undefined;
        const pdfReading = d.pdf_verificacion as { paginas?: number; avisos_lector?: string } | undefined;
        return (
          <div key={index} className="flex flex-col gap-0.5 border-l border-border pl-2">
            <span>{actDocumentoLabel(doc, index)}</span>
            <ActDocumentLinks document={d} presentation={presentation} />
            {cause && <span className="text-muted-foreground">{cause}</span>}
            {(presentation.readFormat === 'zip' || presentation.readFormat === 'xlsx') && fileReading && <>
              <span className="text-muted-foreground">{fileReading.formato === 'zip' ? `${fileReading.miembros?.length || 0} documentos dentro del ZIP` : `${fileReading.hojas_leidas || 0} hojas de cálculo`}. Correspondencia del contenido con la actuación pendiente de revisión.</span>
              {fileReading.miembros?.map(member => <span key={member.name} className="text-muted-foreground">Contenido: {member.name}</span>)}
            </>}
            {presentation.readFormat === 'pdf' && pdfReading && <span className="text-muted-foreground">PDF almacenado y leído automáticamente ({pdfReading.paginas} páginas). Correspondencia del contenido con la actuación pendiente de revisión.</span>}
            {(d.pdf_verificacion as { avisos_lector?: string } | undefined)?.avisos_lector && <span className="text-muted-foreground">La lectura automática del PDF registró avisos del lector; su contenido requiere cautela.</span>}
          </div>
        );
      })}
    </div>
  );
}

// ─── main table ─────────────────────────────────────────────────────────────

interface ActuacionesTableProps {
  acts: WorkItemAct[];
  renderDocs?: (act: WorkItemAct) => React.ReactNode;
}

export function ActuacionesTable({ acts, renderDocs }: ActuacionesTableProps) {
  return (
    <div className="rounded-lg border bg-card overflow-hidden">
      <div className="overflow-x-auto">
        <Table className="text-sm">
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <TableHead className="h-9 px-3 whitespace-nowrap w-[110px]">
                Fecha
              </TableHead>
              <TableHead className="h-9 px-3 min-w-[180px]">Actuación</TableHead>
              <TableHead className="h-9 px-3 min-w-[320px]">Anotación</TableHead>
              <TableHead className="h-9 px-3 whitespace-nowrap w-[80px]">
                Instancia
              </TableHead>
              <TableHead className="h-9 px-3 whitespace-nowrap w-[120px]">
                F. registro
              </TableHead>
              <TableHead className="h-9 px-3 whitespace-nowrap w-[120px]">
                Inicia término
              </TableHead>
              <TableHead className="h-9 px-3 whitespace-nowrap w-[140px]">
                Documento
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {acts.map((act) => {
              const samai = samaiActReading(act.source, act.description, act.raw_data);
              const anot = pickAnotacion(act, samai);
              const actionType = pickActionType(act);
              const inst = pickInstancia(act);
              const freg = pickFechaRegistro(act);
              const inicia = pickIniciaTermino(act);
              const sources =
                act.sources && act.sources.length > 0
                  ? act.sources
                  : act.source
                    ? [act.source]
                    : [];

              return (
                <TableRow key={act.id} className="align-top">
                  <TableCell className="p-3 whitespace-nowrap text-xs text-foreground/90 font-mono">
                    {act.act_date ? (
                      <div className="flex flex-col gap-0.5">
                        <span>{fmt(act.act_date)}</span>
                        {programadoLabel(act.act_date) && (
                          <span className="text-[10px] font-sans text-primary">
                            {programadoLabel(act.act_date)}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="italic text-muted-foreground/60">—</span>
                    )}
                  </TableCell>
                  <TableCell className="p-3 align-top">
                    <div className="flex flex-col gap-1">
                      <span className="font-medium text-foreground leading-snug">
                        {actionType}
                      </span>
                      <div className="flex flex-wrap items-center gap-1">
                        {sources.map((s) => (
                          <span
                            key={s}
                            className={cn(
                              "inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium uppercase tracking-wide",
                              sourceChipClass(s),
                            )}
                          >
                            {s}
                          </span>
                        ))}
                        {act.changed_at && (
                          <span
                            className="inline-flex items-center px-1.5 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-[10px] font-medium"
                            title="Registro modificado"
                          >
                            ✏️ Modificada
                          </span>
                        )}
                      </div>
                      {(samai?.indice || samai?.estado) && (
                        <span className="text-xs text-muted-foreground">
                          {[samai.indice && `Índice ${samai.indice}`, samai.estado].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="p-3 align-top">
                    {anot ? (
                      <p className="text-sm text-foreground/85 leading-relaxed whitespace-pre-wrap break-words">
                        {anot}
                      </p>
                    ) : (
                      <span className="text-muted-foreground/40">—</span>
                    )}
                    {samai?.anotacion && !samai.expandStoredText && samai.anotacion !== anot && (
                      <details className="mt-1 text-sm">
                        <summary className="cursor-pointer">Anotación de SAMAI</summary>
                        <p className="whitespace-pre-wrap break-words">{samai.anotacion}</p>
                      </details>
                    )}
                  </TableCell>
                  <TableCell className="p-3 whitespace-nowrap text-xs text-foreground/80 font-mono">
                    {inst || <span className="text-muted-foreground/40">—</span>}
                  </TableCell>
                  <TableCell className="p-3 whitespace-nowrap text-xs text-foreground/80 font-mono">
                    {freg ? fmt(freg) : <span className="text-muted-foreground/40">—</span>}
                  </TableCell>
                  <TableCell className="p-3 whitespace-nowrap text-xs text-foreground/80 font-mono">
                    {inicia ? (
                      fmt(inicia)
                    ) : (
                      <span className="text-muted-foreground/40">—</span>
                    )}
                  </TableCell>
                  <TableCell className="p-3 align-top">
                    {renderDocs ? renderDocs(act) : <DefaultDocButtons act={act} />}
                    <RelatedActDocuments act={act} acts={acts} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

// Named export for the storage-aware icon used by PP tab renderDocs
export { HardDrive as StorageIcon };

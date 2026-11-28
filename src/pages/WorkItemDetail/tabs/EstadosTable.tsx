/**
 * EstadosTable — dense dense-grid table used by every workflow to render
 * "estados electrónicos" (publicaciones procesales).
 *
 * Presentation-only: rows come pre-merged from the parent tab. Clicking the
 * filename opens the associated PDF via whatever URL the row already carries
 * (storage-signed via edge fn is handled by the parent's onOpen callback).
 */

import { civilDate, formatCivilDate, FECHA_NO_INFORMADA } from "@/lib/civil-date";
import { cn } from "@/lib/utils";
import { isDirectlyOpenable } from "@/lib/document-url-resolver";
import { programadoLabel } from "@/lib/colombia-date-utils";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Download, ExternalLink, FileText, ShieldAlert, Table2 } from "lucide-react";

export interface EstadoRow {
  key: string;
  fuente: string;
  title: string;
  /** Full ruling body — rendered under the title when present. */
  descripcion?: string | null;
  despacho?: string | null;
  tipo_documento?: string | null;
  fecha?: string | null;
  /** Explicit legal roles; unknown values stay unknown rather than borrowing
   * the ruling date or detection time for fixation/publication. */
  fechas?: Array<{ label: string; value: string | null }>;
  /** Provider text provenance — 'ocr' when the body was recovered from an image. */
  origen_texto?: string | null;
  /** Cause text when the document does not accredit this process. */
  asociacion_no_acreditada?: string | null;
  /** Provider flagged the row as needing a human read. */
  requiere_revision_manual?: boolean | null;
  /** A date embedded in the provider title differs from the stored order date. */
  advertencia_fecha?: string | null;
  gcs_url_auto?: string | null;
  gcs_url_tabla?: string | null;
  pdf_url?: string | null;
  // optional: if provided, clicking the filename calls this instead of the
  // raw pdf_url — used by PP tab to route through get-estado-attachment-url.
  onOpenFile?: () => void;
  /** Role-labelled attachments have their own links and cannot stand in for the header. */
  separateRoleLinks?: boolean;
  unclassifiedUrl?: string | null;
  /** Explicit download of a verified stored copy (never a raw provider link). */
  onDownloadFile?: () => void;
}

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
  if (!dateStr) return FECHA_NO_INFORMADA;
  if (civilDate(String(dateStr))) return formatCivilDate(String(dateStr));
  const d = parseFlexibleDate(String(dateStr));
  if (!d || d.getFullYear() < 2000) return FECHA_NO_INFORMADA;
  return d.toLocaleDateString("es-CO", { day: "2-digit", month: "short", year: "numeric" });
}

function fuenteChipClass(f: string): string {
  const s = (f || "").toUpperCase();
  if (s.includes("SAMAI"))
    return "bg-violet-500/10 text-violet-700 dark:text-violet-300 border-violet-500/30";
  if (s === "PP" || s.includes("PUBLICACIONES"))
    return "bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/30";
  return "bg-muted text-muted-foreground border-border";
}

function fuenteLabel(f: string): string {
  const s = (f || "").toUpperCase();
  if (s === "PP" || s.includes("PUBLICACIONES")) return "Rama Judicial";
  if (s.includes("SAMAI")) return "CPACA";
  return f || "—";
}

export function EstadosTable({ rows }: { rows: EstadoRow[] }) {
  return (
    <div className="rounded-lg border bg-card overflow-hidden">
      <div className="overflow-x-auto">
        <Table className="text-sm">
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <TableHead className="h-9 px-3 min-w-[280px]">
                Nombre del archivo
              </TableHead>
              <TableHead className="h-9 px-3 min-w-[200px]">Despacho</TableHead>
              <TableHead className="h-9 px-3 min-w-[180px]">Tipo de documento</TableHead>
              <TableHead className="h-9 px-3 whitespace-nowrap w-[130px]">
                Fechas
              </TableHead>
              <TableHead className="h-9 px-3 whitespace-nowrap w-[140px]">
                Documento
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => {
              // Never trust a raw stored value as a link: storage paths and
              // credentialed proxy URLs must be resolved by the caller
              // (onOpenFile), not concatenated onto the app origin.
              const auto = isDirectlyOpenable(r.gcs_url_auto) ? r.gcs_url_auto! : null;
              const tabla = isDirectlyOpenable(r.gcs_url_tabla) ? r.gcs_url_tabla! : null;
              const pdf = isDirectlyOpenable(r.pdf_url) ? r.pdf_url! : null;
              const unclassified = isDirectlyOpenable(r.unclassifiedUrl) && ![pdf, auto, tabla].includes(r.unclassifiedUrl!) ? r.unclassifiedUrl : null;
              const headerUrl = pdf || (r.separateRoleLinks ? null : auto || tabla);
              const openFile = () => {
                if (r.onOpenFile) {
                  r.onOpenFile();
                  return;
                }
                if (headerUrl) window.open(headerUrl, "_blank", "noopener,noreferrer");
              };
              const hasAny = !!(r.onOpenFile || headerUrl);
              return (
                <TableRow key={r.key} className="align-top">
                  <TableCell className="p-3 align-top">
                    <div className="flex flex-col gap-1">
                      {hasAny ? (
                        <button
                          type="button"
                          onClick={openFile}
                          className="text-left font-medium text-primary hover:underline leading-snug break-words"
                        >
                          {r.title || "Sin descripción"}
                        </button>
                      ) : (
                        <span className="font-medium text-foreground leading-snug break-words">
                          {r.title || "Sin descripción"}
                        </span>
                      )}
                      {r.descripcion && r.descripcion.trim() && r.descripcion.trim() !== r.title?.trim() && (
                        <p className="text-xs text-foreground/75 leading-snug whitespace-pre-wrap break-words">
                          {r.descripcion.trim()}
                        </p>
                      )}
                      {r.advertencia_fecha && (
                        <p className="text-xs text-amber-700 dark:text-amber-300">{r.advertencia_fecha}</p>
                      )}
                      <span
                        className={cn(
                          "inline-flex w-fit items-center px-1.5 py-0.5 rounded border text-[10px] font-medium uppercase tracking-wide",
                          fuenteChipClass(r.fuente),
                        )}
                      >
                        {fuenteLabel(r.fuente)}
                      </span>
                      {r.asociacion_no_acreditada && (
                        <span
                          className="inline-flex w-fit items-center gap-1 px-1.5 py-0.5 rounded border border-destructive/40 bg-destructive/10 text-[10px] font-medium uppercase tracking-wide text-destructive"
                          title={r.asociacion_no_acreditada}
                        >
                          Asociación no acreditada — no es providencia de este expediente
                        </span>
                      )}
                      {r.asociacion_no_acreditada && (
                        <p className="text-xs text-muted-foreground">{r.asociacion_no_acreditada}</p>
                      )}
                      {(r.origen_texto?.toLowerCase() === "ocr" || r.requiere_revision_manual) && (
                        <span
                          className="inline-flex w-fit items-center gap-1 px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-[10px] font-medium uppercase tracking-wide text-amber-700 dark:text-amber-300"
                          title="El texto se recuperó por OCR desde una imagen. Verifique contra el PDF antes de tomar decisiones."
                        >
                          Texto recuperado por OCR — verifique
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="p-3 align-top text-sm text-foreground/85 break-words">
                    {r.despacho || <span className="text-muted-foreground/40">—</span>}
                  </TableCell>
                  <TableCell className="p-3 align-top text-sm text-foreground/85 break-words">
                    {r.tipo_documento || (
                      <span className="text-muted-foreground/40">—</span>
                    )}
                  </TableCell>
                  <TableCell className="p-3 whitespace-nowrap text-xs text-foreground/80 font-mono">
                    {r.fechas ? <div className="flex flex-col gap-1">
                      {r.fechas.map(date => <span key={date.label} className="font-sans">
                        <span className="font-medium">{date.label}:</span>{" "}{formatCivilDate(date.value)}
                      </span>)}
                    </div> : r.fecha ? (
                      <div className="flex flex-col gap-0.5">
                        <span>{fmt(r.fecha)}</span>
                        {programadoLabel(r.fecha) && (
                          <span className="text-[10px] font-sans text-primary">
                            {programadoLabel(r.fecha)}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground/40">—</span>
                    )}
                  </TableCell>
                  <TableCell className="p-3 align-top">
                    <div className="flex items-center gap-1 flex-wrap">
                      {auto && (
                        <a
                          href={auto}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border border-border/60 hover:bg-muted/60 transition-colors"
                        >
                          <FileText className="h-3 w-3" /> Enlace al auto
                        </a>
                      )}
                      {tabla && (
                        <a
                          href={tabla}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border border-border/60 hover:bg-muted/60 transition-colors"
                        >
                          <Table2 className="h-3 w-3" /> Enlace a la tabla
                        </a>
                      )}
                      {pdf && !r.onOpenFile && (
                        <a
                          href={pdf}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border border-border/60 hover:bg-muted/60 transition-colors"
                        >
                          <ExternalLink className="h-3 w-3" /> Enlace PDF
                        </a>
                      )}
                      {r.onOpenFile && (
                        <button
                          type="button"
                          onClick={r.onOpenFile}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border border-border/60 hover:bg-muted/60 transition-colors"
                        >
                          <ExternalLink className="h-3 w-3" /> Abrir
                        </button>
                      )}
                      {r.onDownloadFile && (
                        <button
                          type="button"
                          onClick={r.onDownloadFile}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border border-border/60 hover:bg-muted/60 transition-colors"
                        >
                          <FileText className="h-3 w-3" /> Descargar
                        </button>
                      )}
                      {unclassified && (
                        <a href={unclassified} target="_blank" rel="noopener noreferrer" className="text-xs text-primary underline">
                          Documento anunciado · tipo sin verificar
                        </a>
                      )}
                      {!auto && !tabla && !pdf && !unclassified && !r.onOpenFile && (
                        <span className="text-muted-foreground/40">—</span>
                      )}
                    </div>
                    {(auto || tabla || pdf || unclassified) && <p className="mt-1 text-xs text-muted-foreground">Enlace anunciado; la recuperación de la copia se verifica por separado.</p>}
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

import { formatCivilDate } from "@/lib/civil-date";
import { printedDateEvidence } from "@/lib/printed-date-evidence";
import { readOrderDateReviews } from "@/lib/reviewed-order-dates";
import { supabase } from "@/integrations/supabase/client";
import { useQuery } from "@tanstack/react-query";

export function PrintedDateNotes({ publications }: {
  publications: Array<{ id: string; title: string | null; printed_observations?: unknown }>;
}) {
  const notes = publications.flatMap(p => printedDateEvidence(p.id, p.printed_observations));
  const ids = publications.map(p => p.id).sort();
  const { data: orders = [], isError } = useQuery({
    queryKey: ["documentary-order-date-reviews", ids], enabled: ids.length > 0, staleTime: 60_000,
    queryFn: () => readOrderDateReviews(ids, p_ids => supabase.rpc("pp_current_reviewed_order_dates", { p_ids })),
  });
  if (!notes.length && !orders.length && !isError) return null;
  return <>
  {orders.length > 0 && <section className="space-y-2 rounded-lg border bg-card p-4">
    <h3 className="font-semibold">Fechas cotejadas con la providencia</h3>
    <ul className="space-y-2 text-sm">{orders.map(o => <li key={o.publication_id}>
      <strong>Artículo {o.article}</strong> · Providencia del {formatCivilDate(o.printed_order_date)} (página 1).{" "}
      {o.compared_source === "fila_planilla_pdf" ? `Fila de la planilla, página ${o.sheet_page}` : "Fecha informada por el proveedor"} · {formatCivilDate(o.compared_date)}.
      <details className="mt-1 text-xs text-muted-foreground"><summary>Huellas y fecha de cotejo</summary>
        <p className="break-all">Providencia SHA-256 {o.order_sha256}</p>
        {o.sheet_sha256 && <p className="break-all">Planilla SHA-256 {o.sheet_sha256}</p>}
        <p>{new Date(o.reviewed_at).toLocaleDateString("es-CO", { timeZone: "America/Bogota" })}</p>
      </details>
    </li>)}</ul>
  </section>}
  {isError && <p role="status" className="text-sm text-muted-foreground">No se pudieron consultar los cotejos de fechas de providencias.</p>}
  {notes.length > 0 && <section className="space-y-2 rounded-lg border bg-card p-4">
    <h3 className="font-semibold">Fijaciones impresas en el estado</h3>
    <p className="text-sm text-muted-foreground">La lectura del PDF archivado permite contrastar la fecha registrada. Los términos se consultan en su propia sección.</p>
    <ul className="space-y-2 text-sm">{notes.map(o => <li key={`${o.publication_id}-${o.original_sha256}-${o.first_page}-${o.last_page}`}>
      <strong>Estado del artículo {o.source_article}</strong> · Fijación impresa {formatCivilDate(o.printed_fixation)} · Fecha registrada {formatCivilDate(o.recorded_fixation)}.{" "}
      <a className="underline" href={`${o.source_url}#page=${o.first_page}`} target="_blank" rel="noopener noreferrer">PDF, {o.first_page === o.last_page ? `página ${o.first_page}` : `páginas ${o.first_page}–${o.last_page}`}</a>
      <details className="mt-1 text-xs text-muted-foreground"><summary>Huella del PDF y fecha de cotejo</summary>
        <span className="break-all">SHA-256 {o.original_sha256}</span> · {new Date(o.observed_at).toLocaleDateString("es-CO", {timeZone:"America/Bogota"})}
      </details>
    </li>)}</ul>
  </section>}
  </>;
}

import { useState } from 'react';
import { toast } from 'sonner';
import { actDocumentPresentation } from '@/lib/act-document-presentation';
import { downloadDocument } from '@/lib/download-document';
import { Button } from '@/components/ui/button';

export function ActDocumentLinks({ document: doc, presentation: state = actDocumentPresentation(doc) }: {
  document: Record<string, any>;
  presentation?: ReturnType<typeof actDocumentPresentation>;
}) {
  const [downloading, setDownloading] = useState(false);
  const name = (state.original && doc.descripcion) || doc.nombre || doc.descripcion || 'documento.pdf';
  async function download() {
    if (!state.href || downloading) return;
    setDownloading(true);
    try { await downloadDocument(state.href, name, state.original); }
    catch { toast.error(state.original ? 'No se pudo verificar y descargar el original almacenado.' :
      'No se pudo descargar la copia almacenada. Inténtalo de nuevo más tarde.'); }
    finally { setDownloading(false); }
  }
  return <div className="flex flex-col gap-1">
    <span className="inline-flex self-start rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground">{state.label}</span>
    {state.reason && <span className="text-xs text-muted-foreground">{state.reason}</span>}
    {state.href && (state.original ?
      <a href={state.href} className="text-primary underline" aria-disabled={downloading}
        onClick={event => { event.preventDefault(); void download(); }}>
        {downloading ? 'Verificando descarga…' : `Descargar original .${state.original.format}`}
      </a> : <div className="flex flex-wrap items-center gap-3">
      <a href={state.href} target="_blank" rel="noopener noreferrer" className="text-primary underline"
        onClick={event => {
          if (!state.stored && !window.confirm('Este enlace pertenece al origen y puede haber vencido. No hay una copia propia disponible. ¿Deseas abrirlo?')) event.preventDefault();
        }}>{state.stored ? 'Abrir archivo almacenado' : 'Abrir enlace del origen'}</a>
      {state.stored && <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" disabled={downloading}
        onClick={download}>{downloading ? 'Descargando…' : 'Descargar'}</Button>}
    </div>)}
  </div>;
}

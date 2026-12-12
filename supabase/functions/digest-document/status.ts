import { digestLogoUrl } from "../_shared/digestBrand.ts";

// Keep this page independent of the request URL, recipient and case metadata.
const guidance = {
  invalid: {
    title: "El enlace no es válido",
    message: "Abra el enlace desde el resumen diario original. Si lo copió, compruebe que esté completo.",
  },
  unknown: {
    title: "No se encontró el enlace",
    message: "El enlace pudo cambiar o quedar sin efecto. Busque el expediente en Andromeda con el radicado del correo para revisar sus documentos.",
  },
  expired: {
    title: "El enlace de descarga venció",
    message: "Busque el expediente en Andromeda con el radicado del correo. Allí podrá comprobar si hay una copia disponible del documento.",
  },
  unavailable: {
    title: "Descarga no disponible",
    message: "Este enlace ya no permite descargar el documento. Consulte el estado del expediente en Andromeda con el radicado del correo.",
  },
  actMissing: {
    title: "No se encontró el adjunto",
    message: "La actuación no tiene un enlace de descarga registrado. Revise la actuación en el expediente o consulte al despacho.",
  },
  publicationMissing: {
    title: "No se encontró la publicación",
    message: "Busque el expediente en Andromeda con el radicado del correo y revise las publicaciones registradas.",
  },
  attachmentMissing: {
    title: "No se encontró el adjunto",
    message: "No encontramos una copia ni un enlace de descarga para esta publicación. Puede consultar al despacho con el radicado del expediente.",
  },
  upstream: {
    title: "No se pudo descargar el archivo",
    message: "El proveedor no entregó el documento. Vuelva a abrir el enlace del correo más tarde o revise el expediente en Andromeda.",
  },
  retentionExpired: {
    title: "El proveedor ya no conserva la copia",
    message: "Venció el plazo de conservación del archivo en el sitio del proveedor. Puede solicitar una copia al despacho con el radicado del expediente y la fecha de publicación.",
  },
};

export function documentStatusPage(
  reason: keyof typeof guidance,
  status: 400 | 404 | 410 | 502,
  hostname: string,
): Response {
  const { title, message } = guidance[reason];
  // Supabase rewrites GET text/html to text/plain on its default domains.
  // https://supabase.com/docs/guides/functions/limits
  if (/(^|\.)supabase\.co\.?$/i.test(hostname)) {
    return new Response(
      `Andromeda · Resumen diario\n\n${title}\n\n${message}\n\nAbrir Andromeda\nhttps://andromeda.legal/app\n`,
      {
        status,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Referrer-Policy": "no-referrer" },
      },
    );
  }

  return new Response(`<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Andromeda</title>
  <style>
    * { box-sizing: border-box }
    body { margin: 0; min-height: 100vh; min-height: 100svh; padding: 24px 16px; display: grid; place-items: center; background: #eef3f8; color: #071D35; font: 1rem/1.6 system-ui, sans-serif }
    main { width: min(100%, 36rem); background: white; border-radius: 16px; overflow: hidden; box-shadow: 0 8px 36px #071d3512; --gutter: clamp(22px, 6vw, 40px) }
    header { display: flex; align-items: center; gap: 14px; padding: 25px var(--gutter); background: #071D35; color: white; font: 1.75rem/1 Georgia, serif }
    header img { width: min(84px, 24vw); height: auto }
    header span { display: block; font: 600 .61rem/1.2 system-ui, sans-serif; color: #ffcb55; letter-spacing: .18em; margin-top: 7px }
    section { padding: var(--gutter) }
    .context { display: flex; align-items: center; gap: 9px; color: #18617a; font-size: .77rem; font-weight: 700; letter-spacing: .09em; text-transform: uppercase }
    h1 { font-size: clamp(1.65rem, 5vw, 2rem); line-height: 1.18; letter-spacing: -.025em; margin: 18px 0 12px; text-wrap: balance }
    p { margin: 0 0 28px; color: #42576b }
    a { display: inline-flex; align-items: center; justify-content: center; gap: 14px; text-decoration: none; padding: 12px 21px; min-height: 48px; font-weight: 600; background: #0b4266; color: white; border-radius: 8px }
    a:hover { background: #071D35 }
    a:focus-visible { outline: 3px solid #00708c; outline-offset: 4px }
    @media (max-width: 430px) { a { width: 100% } }
    @media (max-width: 340px) { header { padding-inline: 16px; gap: 9px; font-size: 1.5rem } header span { letter-spacing: .09em } }
  </style>
</head>
<body>
  <main>
    <header>
      <img src="${digestLogoUrl}" width="84" height="44" alt="" referrerpolicy="no-referrer">
      <div>Andromeda<span>SU UNIVERSO LEGAL</span></div>
    </header>
    <section>
      <div class="context">
        <svg width="20" height="22" viewBox="0 0 20 22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 1.5h9l5 5v14H3zM12 1.5v5h5M6 11h8M6 15h6"/>
        </svg>
        Resumen diario
      </div>
      <h1>${title}</h1>
      <p>${message}</p>
      <a href="https://andromeda.legal/app" rel="noreferrer" referrerpolicy="no-referrer">Abrir Andromeda
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 9h14M10 3l6 6-6 6"/>
        </svg>
      </a>
    </section>
  </main>
</body>
</html>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer" },
  });
}

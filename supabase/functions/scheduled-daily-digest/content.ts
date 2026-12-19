/** Whether a digest day has anything the lawyer must see. Manual-review
 * terms are content: a day with only reviews must never be EMPTY_NO_EMAIL. */
export function digestHasContent(p: {
  rowCount: number;
  manualReviewCount: number;
  coverageIncomplete: boolean;
  checksUnavailable?: boolean;
}): boolean {
  return p.rowCount + p.manualReviewCount > 0 || p.coverageIncomplete || p.checksUnavailable === true;
}

/** Missing or unusable coverage evidence must never be presented as silence. */
export function digestCoverageIncomplete(rows: readonly {
  authoritative: boolean;
  check_failed?: boolean;
  expected_count: number;
  usable_confirmed_count: number;
}[]): boolean {
  return rows.length === 0 || rows.some((row) =>
    !row.authoritative || row.check_failed === true ||
    !Number.isSafeInteger(row.expected_count) || row.expected_count < 0 ||
    !Number.isSafeInteger(row.usable_confirmed_count) || row.usable_confirmed_count !== row.expected_count
  );
}

/** The subject reflects actual evidence even when no judicial items were found. */
export function digestSubject(p: {
  critical: boolean;
  estados: number;
  actuaciones: number;
  coverageIncomplete: boolean;
  checksUnavailable?: boolean;
}): string {
  const novedades = p.estados + p.actuaciones;
  const parts = ["Andromeda", p.critical ? "Conexión de correo caída" : "",
    novedades ? `${novedades} novedad${novedades === 1 ? "" : "es"}` : "Resumen diario",
    p.coverageIncomplete ? "cobertura por verificar" : p.checksUnavailable ? "verificación parcial" : ""];
  return parts.filter(Boolean).join(" · ");
}

/** An empty descriptor array plus an observation timestamp is not a negative inventory. */
export function actDocumentAvailability(links: number, descriptors: number, inventory: unknown) {
  if (links > 0) return "DISPONIBLE";
  const evidence = inventory as { estado?: unknown; anunciados?: unknown; enlaces_registrados?: unknown } | null;
  if (descriptors > 0 || (typeof evidence?.anunciados === "number" && evidence.anunciados > 0) ||
      (typeof evidence?.enlaces_registrados === "number" && evidence.enlaces_registrados > 0)) return "ANUNCIADO_SIN_ENLACE";
  if (evidence?.estado === "sin_anexos" && evidence.anunciados === 0 && evidence.enlaces_registrados === 0) return "SIN_DOCUMENTO";
  return "INVENTARIO_PENDIENTE";
}

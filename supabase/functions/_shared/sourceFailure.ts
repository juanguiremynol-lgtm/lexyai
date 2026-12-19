// Keep provider diagnostics separate from retry codes. Only fixed values
// from the authenticated reader may enter a timeline receipt.
const approved: Record<string, readonly string[]> = {
  cpnu: ["CPNU_NOT_FOUND", "CPNU_RESTRICTED"],
  samai: ["SAMAI_NOT_FOUND"],
  samai_estados: ["CORPORATION_NOT_IN_OBSERVED_CATALOG", "CORPORATION_CATALOG_UNVERIFIED"],
  publicaciones: [
    "PP_SCOPE_GAP", "PP_HISTORY_INCOMPLETE", "PP_HISTORY_GAP", "PP_DAILY_PLAN_UNVERIFIED",
    "PP_CARRY_UNVERIFIED", "PP_CARRY_UNAVAILABLE", "EXTRACCION_DOCUMENTO_NO_VERIFICADA",
    "NUMERO_PLANILLA_CONTRADICTORIO", "ENUMERACION_CON_PUBLICACIONES_PARCIAL",
    "FECHA_PLANILLA_CONTRADICTORIA", "CENTRO_AUTOR_NO_IDENTIFICADO", "AUTHOR_DESPACHO_NOT_RESOLVED",
    "ESTADO_SIN_DOCUMENTO", "DESPACHO_NO_RESUELTO", "OCR_PAGINAS_INCOMPLETAS",
  ],
};
export function providerCause(source: string, value: unknown): string | undefined {
  if (typeof value === "string" && Object.hasOwn(approved, source) && approved[source].includes(value)) return value;
}

export function incompleteSource(source: string, value: unknown) {
  return Object.assign(new Error("DELTA_SOURCE_INCOMPLETE"), {providerCause: providerCause(source, value)});
}
export function sourceFailure(source: string, error: unknown) {
  if (error instanceof Error && error.message === "DELTA_SOURCE_INCOMPLETE" && "providerCause" in error)
    return providerCause(source, error.providerCause);
}

type Source = "cpnu" | "samai";
type Feed = { source: Source; pending: unknown; actuaciones: unknown[]; page: { next: string; head: string } };
// The wrapper owns the selected provider. Only record a sibling actually
// requested in this admission. Never turn an unavailable cursor into an
// empty read, nor expose raw error strings from upstream.
export function pendingSibling(sources: Source[], outcomes: PromiseSettledResult<Feed | null>[], selected: Source) {
  if (sources.length !== 2 || sources[0] !== "cpnu" || sources[1] !== "samai" || outcomes.length !== 2) return;
  const index = selected === "samai" ? 0 : 1;
  const provider = sources[index], response = outcomes[index];
  if (response.status === "rejected") {
    const cause = sourceFailure(provider, response.reason);
    return {provider, cause, code: cause ?? (response.reason instanceof Error &&
      response.reason.message === "DELTA_SOURCE_INCOMPLETE" ? "DELTA_SOURCE_INCOMPLETE" : "DELTA_UNAVAILABLE")};
  }
  const feed = response.value;
  if (!feed || feed.source !== provider) return {provider, code:"DELTA_CURSOR_UNAVAILABLE"};
  if (feed.actuaciones.length || feed.page.next !== feed.page.head) return {provider, code:"DELTA_MORE_CHANGES"};
  if (feed.pending) return {provider, code:"DELTA_BASELINE_UNVERIFIED"};
}

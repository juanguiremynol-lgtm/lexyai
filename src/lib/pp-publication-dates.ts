import { civilDate } from "./civil-date";

type DateInput = {
  fecha_fijacion?: unknown;
  fecha_providencia?: unknown;
  published_at?: unknown;
  date_source?: string | null;
  raw_data?: Record<string, unknown> | null;
};
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const has = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

/** Display only explicit roles. A ruling in October can be published in
 * November; neither is a substitute for an unknown fixation date. */
export function ppPublicationDates(input: DateInput) {
  const raw = record(input.raw_data);
  const provider = record(raw.raw_data);
  const estado = record(raw.estado);
  const providerEstado = record(provider.estado);
  // The canonical row wraps the original portal payload in the provider unit.
  const portalRoles = [estado, providerEstado, raw, provider];
  const portalDate = portalRoles.map(value => civilDate(value.fecha_publicacion_portal)).find(Boolean);
  const portalDeclared = portalRoles.some(value => has(value, "fecha_publicacion_portal"));
  const dateSource = input.date_source ?? raw.date_source;
  const storedDate = has(input, "published_at") ? input.published_at : raw.published_at;
  const storedPublication = dateSource === "parsed_title" || dateSource === "inferred_sync"
    ? null : civilDate(storedDate);
  return {
    fijacion: has(input, "fecha_fijacion") ? civilDate(input.fecha_fijacion)
      : civilDate(estado.fecha_fijacion_impresa) ?? civilDate(raw.fecha_fijacion),
    providencia: has(input, "fecha_providencia") ? civilDate(input.fecha_providencia)
      : civilDate(raw.fecha_providencia_iso) ?? civilDate(raw.fecha_providencia_impresa),
    publicacion: portalDate ?? storedPublication ?? (portalDeclared ? null : civilDate(raw.fecha_publicacion)),
  };
}

export function ppPublicationOrderDate(dates: ReturnType<typeof ppPublicationDates>): string | null {
  return dates.publicacion ?? dates.fijacion;
}

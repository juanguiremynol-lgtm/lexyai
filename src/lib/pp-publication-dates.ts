import { civilDate } from "./civil-date";

type DateInput = { fecha_fijacion?: unknown; fecha_providencia?: unknown; raw_data?: Record<string, unknown> | null };
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Display only explicit roles. A ruling in October can be published in
 * November; neither is a substitute for an unknown fixation date. */
export function ppPublicationDates(input: DateInput) {
  const raw = record(input.raw_data), estado = record(raw.estado);
  const has = (key: string) => Object.prototype.hasOwnProperty.call(input, key);
  return {
    fijacion: has("fecha_fijacion") ? civilDate(input.fecha_fijacion)
      : civilDate(estado.fecha_fijacion_impresa) ?? civilDate(raw.fecha_fijacion),
    providencia: has("fecha_providencia") ? civilDate(input.fecha_providencia)
      : civilDate(raw.fecha_providencia_iso) ?? civilDate(raw.fecha_providencia_impresa),
    publicacion: civilDate(estado.fecha_publicacion_portal) ?? civilDate(raw.fecha_publicacion_portal) ?? civilDate(raw.fecha_publicacion),
  };
}

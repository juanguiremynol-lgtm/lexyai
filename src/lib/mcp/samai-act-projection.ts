import { samaiActReading } from "../samai-act-reading";

export const SAMAI_ACT_SELECT = "fecha_registro_source,sa_title:raw_data->>actuacion,sa_note:raw_data->>anotacion,sa_index:raw_data->>indice,sa_origin_index:raw_data->>origen_indice,sa_state:raw_data->>estado,sa_request:raw_data->>origen_solicitud,sa_filed_at:raw_data->>origen_radicada_en" as const;

export function withSamaiReading<T extends Record<string, unknown>>(row: T) {
  const { sa_title, sa_note, sa_index, sa_origin_index, sa_state, sa_request, sa_filed_at, ...publicRow } = row;
  const reading = samaiActReading(row.source, row.description, {
    actuacion: sa_title, anotacion: sa_note, indice: sa_index, origen_indice: sa_origin_index,
    estado: sa_state, origen_solicitud: sa_request, origen_radicada_en: sa_filed_at,
  });
  if (!reading) return publicRow;
  const { expandStoredText: _presentation, ...samai } = reading;
  return { ...publicRow, samai };
}

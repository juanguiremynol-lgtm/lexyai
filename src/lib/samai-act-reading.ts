import { compareOrigins, extractActOrigin, hasStableOrigin, originFromRow, sameStoredEvidence } from "../../supabase/functions/_shared/actOriginIdentity";

const textField = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

/** Legacy SAMAI rows can have another request's annotation in raw_data.
 * Corroborate it with the protected description or the stored request identity. */
export function samaiActReading(source: unknown, description: unknown, raw?: Record<string, unknown> | null) {
  if (typeof source !== "string" || source.toLowerCase() !== "samai" || !raw) return null;
  const stored = textField(description);
  const title = textField(raw.actuacion);
  const note = textField(raw.anotacion);
  const protectedOrigin = originFromRow({ description: stored, raw_data: raw });
  const noteOrigin = extractActOrigin({ anotacion: note });
  const relation = compareOrigins(protectedOrigin, noteOrigin);
  if (relation === "conflict") return null;

  const fullText = title && (note ? `${title} - ${note}` : title);
  const sameText = sameStoredEvidence({ description: stored, raw_data: raw }, fullText);
  const sameRequest = hasStableOrigin(noteOrigin) && relation === "equivalent";
  const verifiedText = sameText || sameRequest;
  const indexText = String(raw.origen_indice ?? "").trim() || String(raw.indice ?? "").trim();
  return {
    indice: /^\d+$/.test(indexText) ? indexText : null,
    estado: textField(raw.estado),
    actuacion: verifiedText ? title : null,
    anotacion: verifiedText ? note : null,
    // Only replace a generated display abbreviation, never an edited description.
    expandStoredText: sameText || (sameRequest && stored === title),
  };
}

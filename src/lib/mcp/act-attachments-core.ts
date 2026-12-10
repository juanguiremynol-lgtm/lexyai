/**
 * Core of the `list_act_attachments` MCP tool, injectable for tests.
 * Authorization = the caller's RLS-scoped client only. The act is read first;
 * its matter is then resolved through the same RLS client (not deleted), and,
 * if the caller named a matter, it must be the act's matter.
 */
import {
  ownCopyCandidates,
  summarizeActAttachments,
  verifyPdfBytes,
  type FetchLike,
  type VerificationResult,
} from "../act-attachments-inventory";
import { readCpnuActPdf } from "./cpnu-act-pdf";

type Resolver = (
  sb: any,
  args: { id?: string; radicado?: string },
) => Promise<{ item: Record<string, unknown> | null; error: string | null; note?: string | null }>;

export async function getActAttachments(args: {
  sb: any;
  resolveWorkItem: Resolver;
  fetchImpl: FetchLike;
  act_id: string;
  work_item_id?: string;
  radicado?: string;
  maxVerify?: number;
  leer_pdf?: boolean;
  lectura?: Omit<Parameters<typeof readCpnuActPdf>[0], "act" | "radicado" | "fetchImpl">;
}): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const { sb } = args;
  const { data: act, error } = await sb
    .from("work_item_acts")
    .select("id, work_item_id, act_date, description, source, source_radicado, is_archived, documentos, documentos_observados_en, raw_data")
    .eq("id", args.act_id)
    .maybeSingle();
  if (error) return { ok: false, error: error.message };
  if (!act) return { ok: false, error: "Actuación no encontrada (o no pertenece a tu cuenta)." };

  const own = await args.resolveWorkItem(sb, { id: act.work_item_id });
  if (own.error || !own.item) return { ok: false, error: "Actuación no encontrada (o no pertenece a tu cuenta)." };
  const canonical = own.item.radicado_digits ?? own.item.radicado;
  const requested = args.radicado?.replace(/[\s-]/g, "") ?? "";
  const fullRadicado = /^\d{23}$/.test(requested);
  if (args.work_item_id && fullRadicado && canonical !== requested) {
    return { ok: false, error: "El radicado indicado no corresponde al asunto de la actuación." };
  }

  let note: string | null = null;
  if (args.work_item_id || args.radicado) {
    const named = await args.resolveWorkItem(sb, { id: args.work_item_id, radicado: args.radicado });
    if (named.error || !named.item) return { ok: false, error: named.error ?? "Asunto no encontrado." };
    if (named.item.id !== act.work_item_id) return { ok: false, error: "La actuación no pertenece al asunto indicado." };
    note = named.note ?? null;
  }

  const verifications: Record<string, VerificationResult> = {};
  const urls = [...new Set(ownCopyCandidates(act).map((c) => c.own).filter((u): u is string => !!u))];
  for (const u of urls.slice(0, Math.max(0, Math.min(20, Math.trunc(args.maxVerify ?? 10))))) {
    verifications[u] = await verifyPdfBytes(u, args.fetchImpl);
  }
  const summary = summarizeActAttachments({ ...act, radicado: own.item.radicado }, verifications);
  // Old clients can request the same bounded read with both case identifiers.
  // Inventory callers that pass just one identifier keep their cheaper path.
  const readPdf = args.leer_pdf ?? (act.source === "cpnu" && !!args.work_item_id && fullRadicado);
  const reading = readPdf && args.lectura && (act.source === "cpnu"
    ? await readCpnuActPdf({
      ...args.lectura, act, radicado: canonical, fetchImpl: args.fetchImpl,
    })
    : { estado: "lectura_disponible_solo_para_cpnu" });
  return {
    ok: true,
    data: {
      resolucion: note,
      work_item_id: act.work_item_id,
      act_id: act.id,
      act_date: act.act_date ?? null,
      source: act.source ?? null,
      ...summary,
      ...(reading ? { lectura_pdf: reading } : {}),
    },
  };
}

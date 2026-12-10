import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { errorResult, requireAuth, resolveWorkItem, runtimeEnv, sbForUser, textResult } from "../shared";
import { getActAttachments } from "../act-attachments-core";

export default defineTool({
  name: "list_act_attachments",
  title: "Anexos de una actuación",
  description:
    "Inventario de anexos de una actuación visible por RLS. Para abrir un PDF de CPNU, usa leer_pdf=true o suministra juntos work_item_id y el radicado completo. Devuelve en lectura_pdf el texto por páginas, el enlace y la huella, con cotejo del radicado, incluso si el archivo falta en el inventario. Usa documento_id cuando haya varios adjuntos y pagina_siguiente para continuar. Usa leer_pdf=false si solo quieres el inventario. Para SAMAI, informa las copias con lectura íntegra registrada. Consulta de solo lectura.",
  inputSchema: {
    act_id: z.string().uuid().describe("UUID de la actuación."),
    work_item_id: z.string().uuid().optional().describe("Opcional: UUID del asunto; debe ser el de la actuación."),
    radicado: z.string().trim().optional().describe("Opcional: radicado del asunto; debe ser el de la actuación."),
    leer_pdf: z.boolean().optional().describe("True para leer un PDF de CPNU. False para consultar solo el inventario."),
    documento_id: z.string().regex(/^[1-9]\d{0,17}$/).optional().describe("Identificador nativo de uno de los documentos devueltos en lectura_pdf.documentos."),
    pagina: z.number().int().min(1).max(1000).optional().describe("Primera página a devolver. Por defecto, 1."),
    limite_paginas: z.number().int().min(1).max(8).optional().describe("Máximo de páginas devueltas. Por defecto, 8."),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  handler: async ({ act_id, work_item_id, radicado, leer_pdf, documento_id, pagina, limite_paginas }, ctx) => {
    const unauth = requireAuth(ctx);
    if (unauth) return errorResult(unauth);
    const r = await getActAttachments({
      sb: sbForUser(ctx),
      resolveWorkItem,
      fetchImpl: fetch,
      act_id,
      work_item_id,
      radicado,
      leer_pdf,
      lectura: {
        request: { documento_id, pagina, limite_paginas },
        cpnuRead: {
          baseUrl: runtimeEnv("CPNU_READ_BASE_URL") ?? "https://cpnu-read-api-11974381924.us-central1.run.app",
          snapshotUrl: (runtimeEnv("CPNU_BASE_URL") ?? "https://cpnu-https-jobs-11974381924.us-central1.run.app").replace(/\/+$/, "")
            + (runtimeEnv("CPNU_PATH_PREFIX") ?? "").replace(/^\/?/, "/").replace(/\/+$/, "") + "/snapshot",
          apiKey: runtimeEnv("CPNU_X_API_KEY") ?? runtimeEnv("EXTERNAL_X_API_KEY"),
        },
        readPdf: async (bytes, pages) => {
          const { readEstadoPdf } = await import("../../../../supabase/functions/_shared/estadoPdfReading");
          return readEstadoPdf(bytes, pages);
        },
      },
    });
    if (r.ok === false) return errorResult(r.error);
    const reading = r.data.lectura_pdf as { estado: string } | undefined;
    return textResult(reading ? `Lectura PDF: ${reading.estado}` : `Anexos: ${r.data.estado} — ${r.data.causa}`, r.data);
  },
});

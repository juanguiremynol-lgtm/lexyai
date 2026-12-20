import { GRAPH_BASE } from "../_shared/outlookGraph.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRAPH_ID = /^[A-Za-z0-9_\-=+/]{10,400}$/;
const INTERNET_ID = /^<[^\s<>@]+@[^\s<>@]+>$/;
const DOCUMENT_REF = /^LEX-DOC-[0-9]{6}$/;
const SHA256 = /^[0-9a-f]{64}$/i;
const MAX_MIME_BYTES = 40 * 1024 * 1024;
const bogotaDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Bogota" });

export type EvidenceInput = {
  messageId: string | null;
  internetMessageId: string | null;
  clientId: string;
  authorityName: string;
  sentDate: string;
  recipientEmail: string;
  documentRef: string | null;
  documentVersion: number | null;
  windowsEvidenceId: string | null;
  windowsEvidenceSha256: string | null;
};

export type EvidenceRow = {
  user_id: string;
  connection_id: string;
  client_id: string;
  message_id: string;
  internet_message_id: string;
  sent_at: string;
  recipients: string[];
  recipient_email: string;
  sender: string;
  subject: string | null;
  has_attachments: boolean;
  web_link: string | null;
  conversation_id: string | null;
  authority_name: string;
  document_ref: string | null;
  document_version: number | null;
  windows_evidence_id: string | null;
  windows_evidence_sha256: string | null;
  sha256: string;
};

export class EvidenceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly rule: string,
    message: string,
    readonly field: string | null = null,
    readonly expected: string | null = null,
    readonly action = "REVIEW_OUTLOOK_EVIDENCE",
    readonly retryable = false,
    readonly retryAfter?: number,
    readonly partialEffects = false,
  ) {
    super(message);
  }
}

const invalid = (field: string, expected: string) => new EvidenceError(
  400, "INVALID_ARGUMENT", "INVALID_OUTLOOK_REFERENCE", "La referencia del soporte de Outlook es inválida.",
  field, expected, "CORRECT_ARGUMENTS",
);

export const evidenceConflict = (field: string, rule: string, message: string) => new EvidenceError(
  409, "IDENTITY_CONFLICT", rule, message, field, "coincidencia exacta con la evidencia institucional",
);

export function validateEvidenceInput(body: Record<string, unknown>): EvidenceInput {
  const optionalString = (field: string, pattern: RegExp, max: number) => {
    const value = body[field];
    if (value === undefined) return null;
    if (typeof value !== "string" || value.length > max || !pattern.test(value)) {
      throw invalid(field, `cadena con formato válido de hasta ${max} caracteres`);
    }
    return value;
  };
  const messageId = optionalString("message_id", GRAPH_ID, 400);
  const internetMessageId = optionalString("internet_message_id", INTERNET_ID, 998);
  if (!messageId && !internetMessageId) throw invalid("message_id|internet_message_id", "Graph ID o Internet Message-ID exacto");
  const clientId = optionalString("expected_client_id", UUID, 36)?.toLowerCase();
  if (!clientId) throw invalid("expected_client_id", "UUID de cliente existente");
  const authorityName = typeof body.authority_name === "string" ? body.authority_name.normalize("NFC").trim() : "";
  if (!authorityName || authorityName.length > 300 || /[\u0000-\u001f\u007f]/.test(authorityName)) {
    throw invalid("authority_name", "nombre del destinatario de hasta 300 caracteres");
  }
  const sentDate = optionalString("fecha_presentacion", /^\d{4}-\d{2}-\d{2}$/, 10);
  const at = sentDate ? new Date(`${sentDate}T00:00:00.000Z`) : null;
  if (!at || !Number.isFinite(at.getTime()) || at.toISOString().slice(0, 10) !== sentDate) {
    throw invalid("fecha_presentacion", "fecha civil válida AAAA-MM-DD");
  }
  const recipientEmail = optionalString("recipient_email", /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/u, 320)?.toLowerCase();
  if (!recipientEmail) throw invalid("recipient_email", "dirección de correo exacta del destinatario");
  const documentRef = optionalString("document_ref", DOCUMENT_REF, 14);
  const version = body.document_version;
  if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || version > 99999)) {
    throw invalid("document_version", "número entero entre 1 y 99999");
  }
  if (Boolean(documentRef) !== (version !== undefined)) {
    throw invalid("document_ref|document_version", "LEX-DOC y versión juntos, o ambos omitidos");
  }
  const windowsEvidenceId = optionalString("windows_evidence_id", UUID, 36)?.toLowerCase() ?? null;
  const windowsEvidenceSha256 = optionalString("evidence_sha256", SHA256, 64)?.toLowerCase() ?? null;
  if (windowsEvidenceSha256 && !windowsEvidenceId) throw invalid("windows_evidence_id", "UUID del recibo Windows asociado a la huella");
  return {
    messageId, internetMessageId, clientId, authorityName, sentDate: sentDate!, recipientEmail, documentRef,
    documentVersion: typeof version === "number" ? version : null, windowsEvidenceId, windowsEvidenceSha256,
  };
}

type MailAddress = { emailAddress?: { address?: string } };
type Message = {
  id?: string;
  parentFolderId?: string;
  isDraft?: boolean;
  internetMessageId?: string;
  sentDateTime?: string;
  from?: MailAddress;
  toRecipients?: MailAddress[];
  subject?: string;
  hasAttachments?: boolean;
  webLink?: string;
  conversationId?: string;
};
type Attachment = { name?: string; isInline?: boolean; contentType?: string; "@odata.type"?: string };
type GraphList<T> = { value?: T[]; "@odata.nextLink"?: string };

export function formatRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.max(0, Math.ceil((Date.parse(value) - now) / 1000));
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

function pendingEvidence(field: string, rule: string, message: string, retryable = false) {
  return new EvidenceError(404, "PENDING_EVIDENCE", rule, message, field, null, "RESOLVE_OUTLOOK_EVIDENCE", retryable);
}

export function sameEvidence(row: EvidenceRow, input: EvidenceInput, userId: string, connectionId: string): boolean {
  return row.user_id === userId && row.connection_id === connectionId && row.client_id === input.clientId &&
    (!input.messageId || row.message_id === input.messageId) &&
    (!input.internetMessageId || row.internet_message_id === input.internetMessageId) &&
    bogotaDate.format(new Date(row.sent_at)) === input.sentDate && row.recipient_email === input.recipientEmail &&
    row.authority_name.normalize("NFC").toLowerCase() === input.authorityName.toLowerCase() &&
    row.document_ref === input.documentRef && row.document_version === input.documentVersion &&
    row.windows_evidence_id === input.windowsEvidenceId && row.windows_evidence_sha256 === input.windowsEvidenceSha256;
}

function graphURL(path: string, query: Record<string, string> = {}): string {
  const parameters = new URLSearchParams(query).toString();
  return `${GRAPH_BASE}/${path}${parameters ? `?${parameters}` : ""}`;
}

const MESSAGE_FIELDS = "id,parentFolderId,isDraft,internetMessageId,sentDateTime,from,toRecipients,subject,hasAttachments,webLink,conversationId";

async function digestOriginal(response: Response): Promise<string> {
  const large = () => new EvidenceError(413, "PENDING_EVIDENCE", "OUTLOOK_MIME_TOO_LARGE",
    "El original excede el tamaño procesable en esta operación.", "message_id", `hasta ${MAX_MIME_BYTES} bytes`, "REVIEW_OUTLOOK_EVIDENCE");
  if (Number(response.headers.get("Content-Length")) > MAX_MIME_BYTES) {
    await response.body?.cancel();
    throw large();
  }
  if (!response.body) throw pendingEvidence("message_id", "OUTLOOK_MIME_EMPTY", "Outlook aún no entrega el original del mensaje.", true);
  const reader = response.body.getReader();
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_MIME_BYTES) {
        await reader.cancel();
        throw large();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) throw pendingEvidence("message_id", "OUTLOOK_MIME_EMPTY", "Outlook aún no entrega el original del mensaje.", true);
  const original = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    original.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", original));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyGraphEvidence(
  input: EvidenceInput,
  userId: string,
  connection: { id: string; ms_account_email: string },
  token: string,
  fetchGraph: typeof fetch = fetch,
): Promise<EvidenceRow> {
  const get = async (url: string, mime = false) => {
    let response: Response;
    try {
      response = await fetchGraph(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: mime ? "*/*" : "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(25_000),
      });
    } catch {
      throw new EvidenceError(503, "PROVIDER_UNAVAILABLE", "OUTLOOK_NETWORK", "Outlook no respondió al cotejo.", null, null, "RETRY_OUTLOOK", true);
    }
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 404) {
      throw pendingEvidence("message_id", "OUTLOOK_MESSAGE_NOT_FOUND", "No se pudo leer el original por su identificador exacto en Enviados.", true);
    }
    if (response.status === 401 || response.status === 403) {
      throw new EvidenceError(403, "ACCESS_DENIED", "OUTLOOK_MAIL_READ_REQUIRED", "Outlook no permite leer este original con la conexión actual.",
        null, null, "REVIEW_OUTLOOK_CONNECTION");
    }
    const retryAfter = formatRetryAfter(response.headers.get("Retry-After"));
    if (response.status === 429) {
      throw new EvidenceError(429, "PROVIDER_UNAVAILABLE", "OUTLOOK_RATE_LIMITED", "Outlook aplazó la consulta del original.",
        null, null, "RETRY_OUTLOOK", true, retryAfter ?? 60);
    }
    throw new EvidenceError(502, "PROVIDER_UNAVAILABLE", "OUTLOOK_READ_FAILED", "Outlook no entregó la evidencia solicitada.",
      null, null, "RETRY_OUTLOOK", response.status >= 500, retryAfter);
  };
  const readByInternetId = async (id: string): Promise<Message> => {
    const res = await get(graphURL("me/mailFolders/sentitems/messages", {
      "$filter": `internetMessageId eq '${id.replaceAll("'", "''")}'`, "$select": MESSAGE_FIELDS, "$top": "2",
    }));
    const list: GraphList<Message> = await res.json();
    const entries = list.value ?? [];
    if (entries.length > 1 || list["@odata.nextLink"]) {
      throw evidenceConflict("internet_message_id", "OUTLOOK_AMBIGUOUS_MESSAGE", "Hay más de una copia para el mismo identificador de correo.");
    }
    if (entries[0]?.internetMessageId !== id) {
      throw pendingEvidence("internet_message_id", "OUTLOOK_MESSAGE_NOT_FOUND", "No se encontró el identificador exacto en Elementos enviados.", true);
    }
    return entries[0];
  };
  let message: Message;
  if (input.messageId) {
    try {
      const sentFolder = await get(graphURL("me/mailFolders/sentitems", { "$select": "id" }));
      const { id: folderId } = await sentFolder.json();
      const result = await get(graphURL(`me/messages/${encodeURIComponent(input.messageId)}`, { "$select": MESSAGE_FIELDS }));
      message = await result.json();
      if (!folderId || message.parentFolderId !== folderId) {
        throw evidenceConflict("message_id", "OUTLOOK_NOT_IN_SENT_ITEMS", "El mensaje exacto está fuera de Elementos enviados.");
      }
    } catch (error) {
      if (!input.internetMessageId || !(error instanceof EvidenceError) || error.status !== 404) throw error;
      message = await readByInternetId(input.internetMessageId);
    }
  } else {
    message = await readByInternetId(input.internetMessageId!);
  }
  if (!message.id || !GRAPH_ID.test(message.id) || !message.internetMessageId || !INTERNET_ID.test(message.internetMessageId) ||
    message.isDraft !== false || !message.sentDateTime || !Number.isFinite(Date.parse(message.sentDateTime))) {
    throw pendingEvidence("message_id", "OUTLOOK_SEND_UNVERIFIED", "Outlook no acredita el envío del mensaje exacto.");
  }
  if (input.internetMessageId && message.internetMessageId !== input.internetMessageId) {
    throw evidenceConflict("internet_message_id", "OUTLOOK_IDENTIFIERS_DISAGREE", "Los identificadores de correo no coinciden en el mensaje de Outlook.");
  }
  const sender = message.from?.emailAddress?.address?.trim().toLowerCase();
  if (!sender || sender !== connection.ms_account_email.trim().toLowerCase()) {
    throw evidenceConflict("message_id", "OUTLOOK_SENDER_MISMATCH", "El remitente del mensaje no corresponde al buzón conectado.");
  }
  const recipients = [...new Set((message.toRecipients ?? []).flatMap((recipient) => {
    const address = recipient.emailAddress?.address?.trim();
    return address ? [address.toLowerCase()] : [];
  }))];
  if (!recipients.includes(input.recipientEmail)) {
    throw evidenceConflict("recipient_email", "OUTLOOK_RECIPIENT_MISMATCH", "El destinatario declarado no aparece en el mensaje de Outlook.");
  }
  if (bogotaDate.format(new Date(message.sentDateTime)) !== input.sentDate) {
    throw evidenceConflict("fecha_presentacion", "OUTLOOK_SENT_DATE_MISMATCH", "La fecha indicada no coincide con el envío en America/Bogota.");
  }
  const messagePath = `me/messages/${encodeURIComponent(message.id)}`;
  if (input.documentRef) {
    const attachmentResult = await get(graphURL(`${messagePath}/attachments`, {
      "$select": "name,isInline,contentType", "$top": "100",
    }));
    const attachments: GraphList<Attachment> = await attachmentResult.json();
    const version = String(input.documentVersion).padStart(3, "0");
    const fileName = new RegExp(`^${input.documentRef}(?:-[^-].*)?-V${version}\\.pdf$`, "i");
    const matched = (attachments.value ?? []).filter((attachment) =>
      attachment.isInline === false && attachment["@odata.type"] === "#microsoft.graph.fileAttachment" &&
      attachment.name && fileName.test(attachment.name) && attachment.contentType?.toLowerCase() === "application/pdf"
    );
    if (matched.length !== 1 || attachments["@odata.nextLink"]) {
      throw evidenceConflict("document_ref|document_version", "OUTLOOK_DOCUMENT_NOT_UNIQUE", "Outlook no acredita un único PDF con el número y la versión indicados.");
    }
  }

  const sha256 = await digestOriginal(await get(graphURL(`${messagePath}/$value`), true));
  return {
    user_id: userId, connection_id: connection.id, client_id: input.clientId,
    message_id: message.id, internet_message_id: message.internetMessageId, sent_at: message.sentDateTime,
    recipients, recipient_email: input.recipientEmail, sender, subject: message.subject ?? null,
    has_attachments: message.hasAttachments === true, web_link: message.webLink ?? null,
    conversation_id: message.conversationId ?? null, authority_name: input.authorityName,
    document_ref: input.documentRef, document_version: input.documentVersion, windows_evidence_id: input.windowsEvidenceId,
    windows_evidence_sha256: input.windowsEvidenceSha256, sha256,
  };
}

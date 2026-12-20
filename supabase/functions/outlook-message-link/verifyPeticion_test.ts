import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { EvidenceError, formatRetryAfter, sameEvidence, validateEvidenceInput, verifyGraphEvidence } from "./verifyPeticion.ts";
import { attestPeticion } from "./attestPeticion.ts";

const messageId = "AAMkAGI2TG93+_AAA=";
const internetId = "<test'o@outlook.example>";
const userId = "e2b9771c-e41d-467c-8ee6-e40fef51e88e";
const connection = { id: "a4601b38-1c36-48d6-8056-742b780d411c", ms_account_email: "office@example.org" };
const payload = {
  internet_message_id: internetId,
  expected_client_id: "ca1a10db-b224-4aa5-bbfb-929ec0b97a92",
  authority_name: "Compañía Inmobiliaria Límite S.A.S.",
  fecha_presentacion: "2026-12-18",
  recipient_email: "LEGAL@example.org",
  document_ref: "LEX-DOC-000100",
  document_version: 2,
  windows_evidence_id: "a097cae7-e864-4037-9c93-23a2f2599441",
  evidence_sha256: "a".repeat(64),
};
const message = {
  id: messageId, internetMessageId: internetId, parentFolderId: "sentitems", isDraft: false,
  sentDateTime: "2026-12-19T02:48:27Z", from: { emailAddress: { address: "OFFICE@example.org" } },
  toRecipients: [{ emailAddress: { address: "legal@example.org" } }],
  subject: "Petición histórica — administración", hasAttachments: true,
  webLink: "https://outlook.example/?id=" + "a".repeat(700),
};
const attachment = {
  "@odata.type": "#microsoft.graph.fileAttachment", isInline: false,
  name: "LEX-DOC-000100-PETICION-V002.pdf", contentType: "application/pdf",
};
const mime = "From: office@example.org\r\nTo: legal@example.org\r\n\r\nCuerpo sin persistencia\r\n";

function mockedGraph(options: {
  graphId404?: boolean;
  failure?: Response;
  overrideMessage?: Partial<typeof message>;
  attached?: typeof attachment[];
  multiple?: boolean;
} = {}) {
  const paths: string[] = [];
  const fetchGraph: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    assertEquals(url.origin, "https://graph.microsoft.com");
    assertEquals(new Headers(init?.headers).get("Authorization"), "Bearer test-token");
    assertEquals(init?.redirect, "error");
    const obj = { ...message, ...options.overrideMessage };
    if (options.failure) return Promise.resolve(options.failure);
    if (url.pathname.endsWith("/mailFolders/sentitems/messages")) {
      assertEquals(url.searchParams.get("$filter"), "internetMessageId eq '<test''o@outlook.example>'");
      return Promise.resolve(Response.json({ value: options.multiple ? [obj, obj] : [obj] }));
    }
    if (url.pathname.endsWith("/mailFolders/sentitems")) return Promise.resolve(Response.json({ id: "sentitems" }));
    if (url.pathname.endsWith("/attachments")) return Promise.resolve(Response.json({ value: options.attached ?? [attachment] }));
    if (url.pathname.endsWith("/$value")) return Promise.resolve(new Response(mime));
    if (options.graphId404) return Promise.resolve(new Response(null, { status: 404 }));
    assertEquals(decodeURIComponent(url.pathname.split("/").at(-1)!), messageId);
    return Promise.resolve(Response.json(obj));
  };
  return { fetchGraph, paths };
}

Deno.test("verifies a single historical original and its document version in the sender's Sent Items", async () => {
  const input = validateEvidenceInput(payload);
  const { fetchGraph, paths } = mockedGraph();
  const row = await verifyGraphEvidence(input, userId, connection, "test-token", fetchGraph);
  const expectedDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(mime));
  assertEquals(row.sha256, Array.from(new Uint8Array(expectedDigest), byte => byte.toString(16).padStart(2, "0")).join(""));
  assertEquals(row.windows_evidence_sha256, payload.evidence_sha256);
  assertEquals(row.windows_evidence_id, payload.windows_evidence_id);
  assertEquals(row.authority_name, payload.authority_name);
  assertEquals(row.web_link, message.webLink);
  assertEquals(row.sent_at, "2026-12-19T02:48:27Z");
  assertEquals(row.recipient_email, "legal@example.org");
  assertEquals(Object.values(row).includes(mime), false);
  assertEquals(paths.length, 3);
  assertEquals(sameEvidence(row, input, userId, connection.id), true);
  assertEquals(sameEvidence(row, { ...input, windowsEvidenceSha256: "b".repeat(64) }, userId, connection.id), false);
  assertEquals(sameEvidence(row, input, userId, "different-mailbox"), false);
  assertEquals(sameEvidence(row, { ...input, clientId: "another-client" }, userId, connection.id), false);
});

Deno.test("rejects impossible date, missing exact identity and incorrect version shape", () => {
  assertThrows(() => validateEvidenceInput({ ...payload, fecha_presentacion: "2026-02-30" }), EvidenceError);
  assertThrows(() => validateEvidenceInput({ ...payload, internet_message_id: undefined }), EvidenceError);
  assertThrows(() => validateEvidenceInput({ ...payload, document_version: null }), EvidenceError);
  assertThrows(() => validateEvidenceInput({ ...payload, document_ref: undefined }), EvidenceError);
});

Deno.test("refuses wrong folder, draft, recipient, date, private mailbox, and duplicate or different attachments", async () => {
  const input = validateEvidenceInput({ ...payload, message_id: messageId });
  const cases: Array<[Parameters<typeof mockedGraph>[0], string]> = [
    [{ overrideMessage: { parentFolderId: "inbox" } }, "OUTLOOK_NOT_IN_SENT_ITEMS"],
    [{ overrideMessage: { isDraft: true } }, "OUTLOOK_SEND_UNVERIFIED"],
    [{ overrideMessage: { toRecipients: [{ emailAddress: { address: "wrong@example.org" } }] } }, "OUTLOOK_RECIPIENT_MISMATCH"],
    [{ overrideMessage: { sentDateTime: "2026-12-19T18:00:00Z" } }, "OUTLOOK_SENT_DATE_MISMATCH"],
    [{ overrideMessage: { from: { emailAddress: { address: "other@example.org" } } } }, "OUTLOOK_SENDER_MISMATCH"],
    [{ attached: [attachment, attachment] }, "OUTLOOK_DOCUMENT_NOT_UNIQUE"],
    [{ attached: [{ ...attachment, name: "LEX-DOC-000100-PETICION-V001.pdf" }] }, "OUTLOOK_DOCUMENT_NOT_UNIQUE"],
  ];
  for (const [options, rule] of cases) {
    const { fetchGraph, paths } = mockedGraph(options);
    const error = await assertRejects(() => verifyGraphEvidence(input, userId, connection, "test-token", fetchGraph), EvidenceError);
    assertEquals(error.rule, rule);
    assertEquals(paths.some(path => path.endsWith("/$value")), false);
  }
});

Deno.test("falls back to exact Internet Message-ID for a Graph 404 and rejects ambiguous matches", async () => {
  const input = validateEvidenceInput({ ...payload, message_id: "oldMessageId1234" });
  const { fetchGraph, paths } = mockedGraph({ graphId404: true });
  assertEquals((await verifyGraphEvidence(input, userId, connection, "test-token", fetchGraph)).message_id, messageId);
  assertEquals(paths.length, 5);
  const err = await assertRejects(() => verifyGraphEvidence(validateEvidenceInput(payload), userId, connection,
    "test-token", mockedGraph({ multiple: true }).fetchGraph), EvidenceError);
  assertEquals(err.rule, "OUTLOOK_AMBIGUOUS_MESSAGE");
});

Deno.test("exposes Retry-After without extra provider requests or leaking the raw provider response", async () => {
  const { fetchGraph, paths } = mockedGraph({ failure: new Response("sensitive-provider-body", {
    status: 429, headers: { "Retry-After": "62" },
  }) });
  const err = await assertRejects(() => verifyGraphEvidence(validateEvidenceInput(payload), userId, connection, "test-token", fetchGraph), EvidenceError);
  assertEquals([err.code, err.rule, err.retryAfter, err.retryable], ["PROVIDER_UNAVAILABLE", "OUTLOOK_RATE_LIMITED", 62, true]);
  assertEquals(err.message.includes("sensitive-provider-body"), false);
  assertEquals(paths.length, 1);
  assertEquals(formatRetryAfter("Sat, 19 Dec 2026 02:49:00 GMT", Date.parse("2026-12-19T02:48:00Z")), 60);
});

Deno.test("reuses a committed receipt after response loss with the same identity and never calls Outlook again", async () => {
  const row = await verifyGraphEvidence(validateEvidenceInput(payload), userId, connection, "test-token", mockedGraph().fetchGraph);
  const receiptId = "e2dff8d6-d130-4906-b922-aa16121cd057";
  const steps: string[] = [];
  const fetchMock: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    steps.push(url.pathname);
    assertEquals(url.origin, "https://supabase.example");
    if (url.pathname === "/auth/v1/user") return Promise.resolve(Response.json({ id: userId }));
    if (url.pathname === "/rest/v1/rpc/mcp_access_level") return Promise.resolve(Response.json("manage"));
    if (url.pathname === "/rest/v1/clients") {
      assertEquals(url.searchParams.get("owner_id"), `eq.${userId}`);
      assertEquals(headers.get("Authorization"), "Bearer auth-token");
      return Promise.resolve(Response.json([{ id: payload.expected_client_id }]));
    }
    if (url.pathname === "/rest/v1/user_email_connections") {
      assertEquals(url.searchParams.get("provider"), "eq.outlook");
      assertEquals(url.searchParams.get("user_id"), `eq.${userId}`);
      return Promise.resolve(Response.json([connection]));
    }
    assertEquals(url.pathname, "/rest/v1/peticion_outlook_evidence");
    assertEquals(url.searchParams.get("internet_message_id"), `eq.${internetId}`);
    assertEquals(url.searchParams.get("user_id"), `eq.${userId}`);
    assertEquals(init?.method, "GET");
    return Promise.resolve(Response.json([{ ...row, id: receiptId }]));
  };
  const config: Record<string, string> = { SUPABASE_URL: "https://supabase.example", SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test", SUPABASE_SERVICE_ROLE_KEY: "test-service" };
  const runtime = { env: (name: string) => config[name], fetch: fetchMock };
  const request = new Request("https://supabase.example/functions/v1/outlook-message-link", { headers: { Authorization: "Bearer auth-token" } });
  const reply = await attestPeticion(request, payload, runtime);
  const result = await reply.json();
  assertEquals(reply.status, 200);
  assertEquals(result.outlook_evidence_id, receiptId);
  assertEquals(result.evidence_sha256, row.sha256);
  assertEquals(result.reused, true);
  assertEquals(steps.length, 5);

  const conflict = await attestPeticion(request, { ...payload, evidence_sha256: "b".repeat(64) }, runtime);
  assertEquals(conflict.status, 409);
  assertEquals((await conflict.json()).rule, "OUTLOOK_EVIDENCE_ALREADY_ATTESTED");
});

Deno.test("rejects a read-only MCP connection before any mailbox or attestation access", async () => {
  const paths: string[] = [];
  const fetchMock: typeof fetch = (input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    return Promise.resolve(Response.json(path === "/auth/v1/user" ? { id: userId } : "read"));
  };
  const config: Record<string, string> = { SUPABASE_URL: "https://supabase.example", SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_test"}' };
  const runtime = { env: (name: string) => config[name], fetch: fetchMock };
  const request = new Request("https://supabase.example/functions/v1/outlook-message-link", { headers: { Authorization: "Bearer auth-token" } });
  const reply = await attestPeticion(request, payload, runtime);
  assertEquals(reply.status, 403);
  assertEquals((await reply.json()).rule, "MCP_MANAGE_REQUIRED");
  assertEquals(paths, ["/auth/v1/user", "/rest/v1/rpc/mcp_access_level"]);
});

Deno.test("Outlook attestation fails closed when the runtime only provides a service key", async () => {
  const paths: string[] = [];
  const fetchMock: typeof fetch = (input) => {
    paths.push(String(input));
    return Promise.resolve(Response.json({}));
  };
  const config: Record<string, string> = { SUPABASE_URL: "https://supabase.example", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_test_only" };
  const request = new Request("https://supabase.example/functions/v1/outlook-message-link", { headers: { Authorization: "Bearer auth-token" } });
  const reply = await attestPeticion(request, payload, { env: name => config[name], fetch: fetchMock });
  assertEquals(reply.status, 503);
  assertEquals((await reply.json()).rule, "OUTLOOK_PUBLIC_TRANSPORT_UNAVAILABLE");
  assertEquals(paths, []);
});

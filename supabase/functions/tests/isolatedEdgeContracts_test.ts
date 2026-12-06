import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

// Probe the normal HTTP handlers in-process. Deno runs these tests without --allow-net.
const database = "https://sgc-qa-database.invalid";
const converter = "https://sgc-qa-converter.invalid";
const service = "sgc-test-service-token";
const secret = "sgc-qa-expiry-test-only";
const operator = "00000000-0000-4000-8000-000000000001";
const load = {
  html: () => import("../html-to-pdf/index.ts"),
  merge: () => import("../merge-signed-pdf/index.ts"),
  jobs: () => import("../process-pdf-job/index.ts"),
  identity: () => import("../verify-signing-identity/index.ts"),
  validate: () => import("../validate-signing-link/index.ts"),
  assistant: () => import("../atenia-assistant/index.ts"),
};
type Endpoint = keyof typeof load;
type Handler = (req: Request) => Promise<Response> | Response;
const handlers = new Map<Endpoint, Handler>();

async function handlerFor(name: Endpoint): Promise<Handler> {
  const cached = handlers.get(name);
  if (cached) return cached;
  const descriptor = Object.getOwnPropertyDescriptor(Deno, "serve")!;
  let handler: Handler | undefined;
  Object.defineProperty(Deno, "serve", {
    ...descriptor,
    value: (receive: Handler) => { handler = receive; },
  });
  try {
    await load[name]();
    if (!handler) throw new Error("The function did not expose an HTTP handler.");
    handlers.set(name, handler);
    return handler;
  } finally {
    Object.defineProperty(Deno, "serve", descriptor);
  }
}

function sampleJson(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

async function fixture(
  name: Endpoint, body: unknown, authorization?: string,
  cfg: { method?: string; pdfOffline?: boolean; expiredRecord?: boolean } = {},
) {
  const variables = {
    SUPABASE_URL: database,
    SUPABASE_ANON_KEY: "sgc-test-anon-token",
    SUPABASE_SERVICE_ROLE_KEY: service,
    SIGNING_SECRET: secret,
    GOTENBERG_URL: converter,
  };
  const previous = Object.keys(variables).map((k) => [k, Deno.env.get(k)] as const);
  const fetchReal = globalThis.fetch;
  const calls: string[] = [];
  try {
    for (const [k, v] of Object.entries(variables)) Deno.env.set(k, v);
    globalThis.fetch = ((input: RequestInfo | URL, options?: RequestInit) => {
      const req = new Request(input, options);
      const url = new URL(req.url);
      calls.push(`${req.method} ${url.pathname}`);
      if (url.origin === converter && url.pathname === "/health") {
        return cfg.pdfOffline ? Promise.reject(new TypeError("converter unavailable in fixture"))
          : Promise.resolve(sampleJson({ status: "up" }));
      }
      assertEquals(url.origin, database, "Fixture attempted a production or unknown destination");
      if (url.pathname === "/rest/v1/platform_pdf_settings") {
        return Promise.resolve(sampleJson({ enabled: true, mode: "DIRECT", gotenberg_url: converter, max_html_bytes: 4_000_000 }));
      }
      if (url.pathname === "/rest/v1/rate_limits") {
        return Promise.resolve(req.method === "HEAD"
          ? new Response(null, { status: 200, headers: { "content-range": "0-0/0" } })
          : sampleJson([], 201));
      }
      if (url.pathname === "/auth/v1/user") {
        return Promise.resolve(req.headers.get("authorization") === "Bearer sgc-test-operator"
          ? sampleJson({ id: operator, email: "operator@example.invalid", role: "authenticated", app_metadata: {}, user_metadata: {} })
          : sampleJson({ message: "The isolated fixture rejects this identity", code: "bad_jwt" }, 401));
      }
      if (cfg.expiredRecord && url.pathname === "/rest/v1/document_signatures" && req.method === "GET") {
        assert(url.searchParams.get("select")?.split(",").some((campo) => campo.trim() === "expires_at"));
        return Promise.resolve(sampleJson({ id: operator, document_id: operator,
          status: "pending", expires_at: new Date(Date.now() - 60_000).toISOString() }));
      }
      if (url.pathname === "/rest/v1/document_signatures" &&
        req.headers.get("accept") === "application/vnd.pgrst.object+json") {
        return Promise.resolve(sampleJson({ code: "PGRST116", details: "The result contains 0 rows" }, 406));
      }
      assertEquals(req.method, "GET", "Unexpected state-changing call in edge test");
      return Promise.resolve(sampleJson([]));
    }) as typeof fetch;
    const handler = await handlerFor(name);
    const request = new Request("https://sgc-qa-edge.invalid/" + name, {
      method: cfg.method ?? "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization: "Bearer " + authorization } : {}) },
      body: cfg.method === "OPTIONS" ? undefined : JSON.stringify(body),
    });
    const response = await handler(request);
    const data = cfg.method === "OPTIONS" ? {} : await response.json();
    return { status: response.status, data, calls, cors: response.headers.get("access-control-allow-origin") };
  } finally {
    globalThis.fetch = fetchReal;
    for (const [k, v] of previous) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

const doc = { document_id: "synthetic-document", organization_id: "synthetic-org" };
const identity = { confirmed_name: "Test signatory", confirmed_cedula: "0000000000" };

Deno.test("PDF generator rejects an unauthorized request before touching data", async () => {
  const r = await fixture("html", doc, "sgc-test-anon-token");
  assertEquals(r.status, 403);
  assertEquals(r.calls, []);
});
Deno.test("PDF generator rejects missing fields for an authorized synthetic caller", async () => {
  assertEquals((await fixture("html", {}, service)).status, 400);
});
Deno.test("PDF generator enforces the real HTML size check with fixture authorization", async () => {
  const r = await fixture("html", { ...doc, html: "x".repeat(4_000_001) }, service);
  assertEquals(r.status, 413);
  assertEquals(r.data.error_code, "PAYLOAD_TOO_LARGE");
  assertEquals(r.calls, ["GET /rest/v1/platform_pdf_settings"]);
});
Deno.test("PDF generator retains retryable behavior when the isolated converter is down", async () => {
  const r = await fixture("html", { ...doc, html: "<p>QA</p>" }, service, { pdfOffline: true });
  assertEquals(r.status, 502);
  assertEquals(r.data.retryable, true);
});
Deno.test("Signed PDF merge rejects unauthorized requests", async () => {
  assertEquals((await fixture("merge", doc, "sgc-test-anon-token")).status, 403);
});
Deno.test("Signed PDF merge validates empty body", async () => {
  assertEquals((await fixture("merge", {}, service)).status, 400);
});
Deno.test("Signed PDF merge requires signature and audit blocks before reading storage", async () => {
  const r = await fixture("merge", { ...doc, source_pdf_path: "qa/input.pdf" }, service);
  assertEquals(r.status, 400);
  assertEquals(r.calls, []);
});
Deno.test("Signed PDF merge responds to CORS preflight", async () => {
  const r = await fixture("merge", {}, undefined, { method: "OPTIONS" });
  assertEquals(r.status, 200);
  assertEquals(r.cors, "*");
});
for (const [label, body] of Object.entries({ "unknown job": { job_id: operator }, "unknown document": { document_id: operator }, "empty body": {} })) {
  Deno.test(`PDF worker returns a controlled no-op for ${label}`, async () => {
    const r = await fixture("jobs", body, service);
    assertEquals(r.status, 200);
    assertEquals(r.data.message, "No jobs to process");
  });
}
Deno.test("Identity verification rejects missing fields", async () => {
  assertEquals((await fixture("identity", {})).data.error_code, "MISSING_FIELDS");
});
Deno.test("Identity verification rejects a token absent from the fixture database", async () => {
  const r = await fixture("identity", { ...identity, signing_token: "not-issued-in-qa" });
  assertEquals(r.status, 404);
  assert(r.calls.includes("GET /rest/v1/document_signatures"));
});
Deno.test("Identity verification requires a session for the in-app route", async () => {
  assertEquals((await fixture("identity", { ...identity, document_id: operator })).data.error_code, "AUTH_REQUIRED");
});
Deno.test("Identity verification rejects an anonymous fixture key for the in-app route", async () => {
  assertEquals((await fixture("identity", { ...identity, document_id: operator }, "sgc-test-anon-token")).data.error_code, "AUTH_FAILED");
});
Deno.test("Identity verification requires a document ID or signing token", async () => {
  assertEquals((await fixture("identity", identity)).data.error_code, "MISSING_IDENTIFIER");
});
async function syntheticLink(expires: string) {
  const signing_token = "sgc-qa-expiry-fixture";
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(signing_token + expires));
  const signature = Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2, "0")).join("");
  return { signing_token, expires, signature };
}
Deno.test("Signing link with an expired genuine synthetic MAC stops before reading signatures", async () => {
  const r = await fixture("validate", await syntheticLink(String(Math.floor(Date.now() / 1000) - 10)));
  assertEquals(r.status, 410);
  assert(!r.calls.some((x) => x.includes("document_signatures")));
});
Deno.test("Signing link also enforces the stored expiry date before reading the document", async () => {
  const r = await fixture("validate", await syntheticLink(String(Math.floor(Date.now() / 1000) + 60)),
    undefined, { expiredRecord: true });
  assertEquals(r.status, 410);
  assert(r.calls.includes("GET /rest/v1/document_signatures"));
  assert(!r.calls.some((x) => x.includes("generated_documents")));
});
Deno.test("Signing link rejects an incorrect synthetic MAC", async () => {
  const r = await fixture("validate", { signing_token: "qa-link", expires: String(Math.floor(Date.now()/1000)+60), signature: "00".repeat(32) });
  assertEquals(r.status, 403);
  assertEquals(r.data.error, "invalid_link");
});
Deno.test("Assistant rejects an absent identity", async () => {
  assertEquals((await fixture("assistant", {})).status, 401);
});
Deno.test("Assistant rejects an unsupported action before performing it", async () => {
  const r = await fixture("assistant", { mode: "EXECUTE", scope: "GLOBAL", action: {type: "NOT_A_QA_ACTION"} }, "sgc-test-operator");
  assertEquals(r.status, 400);
  assertEquals(r.data.error, "Action type not allowed");
});

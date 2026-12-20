import type { ToolContext } from "@lovable.dev/mcp-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import createPeticion, { resolvePresentationDate } from "../tools/create-peticion";
import { deadlineAttribution } from "../deadline-status";
import { petitionDateRule, retryAfterSeconds } from "../petition-operation";

describe("create_peticion presentation date", () => {
  it("uses the explicit date", () => {
    expect(resolvePresentationDate({ presented: true, fecha_presentacion: "2026-11-16" }, "2026-11-17").date).toBe("2026-11-16");
  });
  it("uses today only with explicit confirmation", () => {
    expect(resolvePresentationDate({ presented: true, presentado_hoy_confirmado: true }, "2026-11-17").date).toBe("2026-11-17");
  });
  it("rejects a presented petition without date (never infers creation date)", () => {
    const r = resolvePresentationDate({ presented: true }, "2026-11-17");
    expect(r.date).toBeNull();
    expect(r.error).toMatch(/FECHA_PRESENTACION_REQUERIDA/);
  });
  it("draft without presentation has no date", () => {
    expect(resolvePresentationDate({ presented: false }, "2026-11-17")).toEqual({ date: null });
  });
  it("rejects a date without presented=true", () => {
    expect(resolvePresentationDate({ presented: false, fecha_presentacion: "2026-11-16" }, "2026-11-17").error).toBeTruthy();
  });
});

describe("deadline attribution", () => {
  it("petition terms belong to the administrative authority, not the judge", () => {
    expect(deadlineAttribution({ bound_party_role: "AUTORIDAD_ADMINISTRATIVA", is_judge_side: false })).toBe("AUTORIDAD_ADMINISTRATIVA");
  });
  it("uses a private entity label for an expressly classified private recipient", () => {
    const internalRole = { bound_party_role: "AUTORIDAD_ADMINISTRATIVA", is_judge_side: false };
    expect(deadlineAttribution({ ...internalRole, recipient_type: "PARTICULAR" })).toBe("ENTIDAD_PRIVADA");
    expect(deadlineAttribution({ ...internalRole, recipient_type: "AUTORIDAD" })).toBe("AUTORIDAD_ADMINISTRATIVA");
  });
  it("judicial judge-side terms are unchanged", () => {
    expect(deadlineAttribution({ bound_party_role: "JUEZ", is_judge_side: true })).toBe("DESPACHO");
  });
});

describe("MCP Outlook presentation contract", () => {
  const ctx = { isAuthenticated: () => true, getToken: () => "fixture-token" } as unknown as ToolContext;
  const proof = "10d07a05-f402-45af-8a8f-bbe91a2595c2";
  const workItem = "c8f26009-b9d5-460a-af73-236a80809f20";
  const base = {
    authority_name: "Administración Privada Álvarez S.A.S.",
    client_id: "00e19ac4-4c41-4d6a-8555-e4b54ddf4691",
    peticionario: "Ángela Díaz",
    title: "Petición de información · Administración",
    presented: true,
    fecha_presentacion: "2025-11-12",
    presentado_hoy_confirmado: undefined,
    referencia_autoridad: undefined,
    canal: "EMAIL_OFICIAL",
    fuente: "OUTLOOK",
    soporte: "Envío conservado en Enviados.",
    componentes: ["DOCUMENTOS_INFORMACION", "GENERAL_INTERVENCION"],
    idempotency_key: "sgc-fixture-outlook-v001",
  } as const;
  const args = {
    ...base,
    recipient_type: undefined,
    componentes: [...base.componentes],
    outlook: {
      internet_message_id: "<fixture@example.test>", recipient_email: "buzon@example.test",
      document_ref: "LEX-DOC-009999", document_version: "V001",
    },
  };
  const fetcher = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", "https://unit.invalid");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "fixture-key");
    vi.stubGlobal("fetch", fetcher.mockReset());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("uses verified evidence before the atomic RPC and preserves the historical date and components", async () => {
    fetcher.mockResolvedValueOnce(Response.json("manage"))
      .mockResolvedValueOnce(Response.json({ ok: true, outlook_evidence_id: proof }))
      .mockResolvedValueOnce(Response.json({
        ok: true, outcome: "CREATED", work_item_id: workItem, presented_on: base.fecha_presentacion,
        recepcion_acreditada: false, deadlines: [{ days: 10 }, { days: 15 }],
      }));
    const result = await createPeticion.handler(args, ctx);
    expect(result?.structuredContent).toMatchObject({ ok: true, outcome: "CREATED", recepcion_acreditada: false });
    const [, verifier, mutation] = fetcher.mock.calls;
    expect(String(verifier[0])).toBe("https://unit.invalid/functions/v1/outlook-message-link");
    expect(JSON.parse(String(verifier[1]?.body))).toEqual({
      action: "verify_peticion", ...args.outlook, document_version: 1, fecha_presentacion: base.fecha_presentacion,
      expected_client_id: base.client_id, authority_name: base.authority_name,
    });
    expect(String(mutation[0])).toBe("https://unit.invalid/rest/v1/rpc/mcp_create_peticion_v2");
    expect(JSON.parse(String(mutation[1]?.body))).toMatchObject({
      p_title: base.title, p_peticionario: base.peticionario, p_source: "OUTLOOK",
      p_presented_on: base.fecha_presentacion, p_outlook_evidence_id: proof,
      p_components: base.componentes, p_idempotency_key: base.idempotency_key,
    });
  });

  it("fails closed without evidence or permission", async () => {
    fetcher.mockResolvedValueOnce(Response.json("manage")).mockResolvedValueOnce(Response.json("read"));
    const result = await createPeticion.handler({ ...args, outlook: undefined }, ctx);
    expect(result?.structuredContent).toMatchObject({
      error_code: "PENDING_EVIDENCE", operation: "create_peticion", stage: "OUTLOOK_EVIDENCE",
      field: "outlook", received_type: "undefined", partial_effects: false,
    });
    const denied = await createPeticion.handler(args, ctx);
    expect(denied?.structuredContent).toMatchObject({ error_code: "PERMISSION_DENIED", partial_effects: false });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("passes the confirmed recipient type to the atomic classified Outlook RPC", async () => {
    fetcher.mockResolvedValueOnce(Response.json("manage"))
      .mockResolvedValueOnce(Response.json({ ok: true, outlook_evidence_id: proof }))
      .mockResolvedValueOnce(Response.json({
        ok: true, outcome: "CREATED", work_item_id: workItem, recipient_attribution: "ENTIDAD_PRIVADA",
      }));
    const result = await createPeticion.handler({ ...args, recipient_type: "ENTIDAD_PRIVADA" }, ctx);
    expect(result?.structuredContent).toMatchObject({ recipient_attribution: "ENTIDAD_PRIVADA" });
    const [, , mutation] = fetcher.mock.calls;
    expect(String(mutation[0])).toBe("https://unit.invalid/rest/v1/rpc/mcp_create_peticion_v3");
    expect(JSON.parse(String(mutation[1]?.body))).toMatchObject({
      p_recipient_type: "ENTIDAD_PRIVADA", p_outlook_evidence_id: proof, p_presented_on: base.fecha_presentacion,
    });
  });

  it("classifies a long Outlook link, missing original, rate limit and unknown commit distinctly", async () => {
    fetcher.mockResolvedValueOnce(Response.json("manage"))
      .mockResolvedValueOnce(Response.json("manage")).mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(Response.json("manage")).mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "120" } }))
      .mockResolvedValueOnce(Response.json("manage")).mockResolvedValueOnce(Response.json({ ok: true, outlook_evidence_id: proof }))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    const long = await createPeticion.handler({ ...args, soporte: "https://example.test/" + "a".repeat(1000) }, ctx);
    expect(long?.structuredContent).toMatchObject({ rule: "SOPORTE_MAX_900", field: "soporte" });
    const missing = await createPeticion.handler(args, ctx);
    expect(missing?.structuredContent).toMatchObject({ error_code: "PENDING_EVIDENCE", signal: "HTTP_404" });
    const limited = await createPeticion.handler(args, ctx);
    expect(limited?.structuredContent).toMatchObject({ error_code: "RATE_LIMITED", retry_after_seconds: 120, safe_to_retry: true });
    const lost = await createPeticion.handler(args, ctx);
    expect(lost?.structuredContent).toMatchObject({
      error_code: "PROVIDER_UNAVAILABLE", stage: "DATABASE", partial_effects: "UNKNOWN", evidence_verified: true,
    });
  });

  it("does not expose private database details and accepts a replay of the same action", async () => {
    fetcher.mockResolvedValueOnce(Response.json("manage"))
      .mockResolvedValueOnce(Response.json({ ok: true, outlook_evidence_id: proof }))
      .mockResolvedValueOnce(Response.json({ code: "PGRST202", message: "PRIVATE_VALUE", details: "PRIVATE_DETAIL" }, { status: 404 }))
      .mockResolvedValueOnce(Response.json("manage"))
      .mockResolvedValueOnce(Response.json({ ok: true, outlook_evidence_id: proof }))
      .mockResolvedValueOnce(Response.json({ ok: true, replayed: true, work_item_id: workItem, presented_on: base.fecha_presentacion }));
    const rejected = await createPeticion.handler(args, ctx);
    expect(rejected?.structuredContent).toMatchObject({ error_code: "SCHEMA_UNAVAILABLE", signal: "PGRST202" });
    expect(JSON.stringify(rejected)).not.toContain("PRIVATE_");
    const replay = await createPeticion.handler(args, ctx);
    expect(replay?.structuredContent).toMatchObject({ outcome: "RECONCILED", work_item_id: workItem });
    expect(fetcher.mock.calls[2][1]?.body).toBe(fetcher.mock.calls[5][1]?.body);
  });

  it("validates calendar dates and supports both types of Retry-After", () => {
    expect(petitionDateRule("2026-02-29", "2026-12-19")).toBe("FECHA_PRESENTACION_INVALIDA");
    expect(petitionDateRule("2026-12-20", "2026-12-19")).toBe("FECHA_PRESENTACION_FUTURA");
    expect(petitionDateRule("2026-12-10", "2026-12-19")).toBeNull();
    expect(retryAfterSeconds("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("2015-10-21T07:27:35Z"))).toBe(25);
  });
});

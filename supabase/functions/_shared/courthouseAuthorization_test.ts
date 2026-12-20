import { assertEquals } from "jsr:@std/assert@1";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { courthouseImportAllowed, courthouseUserClient, courthouseWriteAllowed, ownsCourthouseWorkItem, resolveCourthouseCaller } from "./courthouseAuthorization.ts";
import { resolveSupabasePublicKey } from "./supabasePublicKey.ts";

const serviceKey = "example-service-key-for-test";
const userId = "a45b7053-1765-40e4-ab7b-69ecd865122d";
const user = { id: userId, role: "authenticated", app_metadata: {}, user_metadata: {}, aud: "authenticated", created_at: "2026-01-01" };
const request = (token?: string) => new Request("https://example.test/functions/v1/courthouse", {
  headers: token ? { Authorization: `Bearer ${token}` } : {},
});

Deno.test("courthouse workers accept only the service bearer and reject ordinary and missing credentials before reading Auth", async () => {
  let lookedUp = false;
  const auth = { getUser: async () => {
    lookedUp = true;
    return { data: { user }, error: null };
  } };
  assertEquals(await resolveCourthouseCaller(request(serviceKey), serviceKey, auth, false), { kind: "service" });
  assertEquals(await resolveCourthouseCaller(request("ordinary-member"), serviceKey, auth, false), { kind: "anon" });
  assertEquals(await resolveCourthouseCaller(request(), serviceKey, auth, false), { kind: "anon" });
  assertEquals(lookedUp, false);
});

Deno.test("the resolver accepts an identified owner and a worker, not another authorized reader", async () => {
  const auth = { getUser: async (token?: string) => ({ data: { user: token === "valid" ? user : null }, error: null }) };
  const caller = await resolveCourthouseCaller(request("valid"), serviceKey, auth as Pick<SupabaseClient["auth"], "getUser">, true);
  assertEquals(caller, { kind: "user", userId, token: "valid" });
  if (caller.kind === "anon") throw new Error("Expected a verified caller");
  assertEquals(ownsCourthouseWorkItem(caller, userId), true);
  assertEquals(ownsCourthouseWorkItem(caller, "different-owner"), false);
  assertEquals(ownsCourthouseWorkItem({ kind: "service" }, "different-owner"), true);
  assertEquals(await resolveCourthouseCaller(request("unverified"), serviceKey, auth as Pick<SupabaseClient["auth"], "getUser">, true), { kind: "anon" });
  const anonymous = { getUser: async () => ({ data: { user: { ...user, is_anonymous: true } }, error: null }) };
  assertEquals(await resolveCourthouseCaller(request("anonymous-session"), serviceKey, anonymous, true), { kind: "anon" });
});

Deno.test("interactive resolution requires write scope and directory import also requires platform administration", async () => {
  const client = (admin: boolean, write: boolean) => ({
    rpc: async (name: string) => ({ data: name === "is_platform_admin" ? admin : write, error: null }),
  }) as unknown as Pick<SupabaseClient, "rpc">;
  assertEquals(await courthouseImportAllowed(client(false, true)), false);
  assertEquals(await courthouseImportAllowed(client(true, false)), false);
  assertEquals(await courthouseImportAllowed(client(true, true)), true);
  assertEquals(await courthouseWriteAllowed(client(false, true)), true);
  assertEquals(await courthouseWriteAllowed(client(true, false)), false);
});

Deno.test("interactive work-item update carries the user bearer and public transport only", async () => {
  const calls: string[] = [];
  const caller = { kind: "user" as const, userId, token: "verified-user-jwt" };
  const runtime = {
    env: (name: string) => name === "SUPABASE_PUBLISHABLE_KEY" ? "sb_publishable_fixture" : undefined,
    fetch: ((input, init) => {
      const target = new URL(String(input));
      calls.push(target.pathname);
      const headers = new Headers(init?.headers);
      assertEquals(headers.get("Authorization"), "Bearer verified-user-jwt");
      assertEquals(headers.get("apikey"), "sb_publishable_fixture");
      return Promise.resolve(Response.json(init?.method === "PATCH" ? { id: "fixture-matter" } : true));
    }) as typeof fetch,
  };
  const client = courthouseUserClient("https://example.test", caller, runtime);
  if (!client) throw new Error("Expected public client");
  assertEquals(await courthouseWriteAllowed(client), true);
  const { data, error } = await client.from("work_items").update({ resolution_method: "fixture" })
    .eq("id", "fixture-matter").is("deleted_at", null).select("id").maybeSingle();
  assertEquals(error, null);
  assertEquals(data?.id, "fixture-matter");
  assertEquals(calls, ["/rest/v1/rpc/mcp_write_allowed", "/rest/v1/work_items"]);
});

Deno.test("resolves a publishable keyset or legacy anon key and fails closed on service credentials", () => {
  const legacy = (role: string) => `fixture.${btoa(JSON.stringify({ role })).replace(/=+$/, "")}.fixture`;
  assertEquals(resolveSupabasePublicKey(name => name === "SUPABASE_ANON_KEY" ? legacy("anon") : undefined), legacy("anon"));
  assertEquals(resolveSupabasePublicKey(name => name === "SUPABASE_PUBLISHABLE_KEYS" ? '{"default":"sb_publishable_fixture"}' : undefined), "sb_publishable_fixture");
  assertEquals(resolveSupabasePublicKey(name => name === "SUPABASE_ANON_KEY" ? legacy("service_role") : "sb_secret_fixture"), null);
});

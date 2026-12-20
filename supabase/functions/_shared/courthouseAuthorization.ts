import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { timingSafeEqual } from "node:crypto";
import { resolveSupabasePublicKey } from "./supabasePublicKey.ts";

type Caller = { kind: "service" } | { kind: "user"; userId: string; token: string } | { kind: "anon" };

export async function resolveCourthouseCaller(
  request: Request,
  serviceKey: string,
  auth: Pick<SupabaseClient["auth"], "getUser">,
  allowUser: boolean,
): Promise<Caller> {
  const token = request.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) return { kind: "anon" };
  const bytes = new TextEncoder();
  const supplied = bytes.encode(token);
  const expected = bytes.encode(serviceKey);
  if (expected.length > 0 && supplied.length === expected.length && timingSafeEqual(supplied, expected)) {
    return { kind: "service" };
  }
  if (!allowUser) return { kind: "anon" };

  // Supabase Auth checks the live bearer, using the configured project key for transport.
  const { data, error } = await auth.getUser(token);
  if (error || !data.user?.id || data.user.is_anonymous === true || data.user.role !== "authenticated") {
    return { kind: "anon" };
  }
  return { kind: "user", userId: data.user.id, token };
}

export function courthouseUserClient(
  url: string,
  user: Extract<Caller, { kind: "user" }>,
  runtime = { env: (name: string) => Deno.env.get(name), fetch },
) {
  const publicKey = resolveSupabasePublicKey(runtime.env);
  if (!publicKey) return null;
  return createClient(url, publicKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${user.token}` }, fetch: runtime.fetch },
  });
}

export function courthouseConfigurationUnavailable(corsHeaders: Record<string, string>) {
  return new Response(JSON.stringify({ ok: false, error: "El acceso interactivo al directorio no está disponible." }), {
    status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export async function courthouseWriteAllowed(client: Pick<SupabaseClient, "rpc">): Promise<boolean> {
  const { data, error } = await client.rpc("mcp_write_allowed");
  return !error && data === true;
}

export async function courthouseImportAllowed(client: Pick<SupabaseClient, "rpc">): Promise<boolean> {
  const { data, error } = await client.rpc("is_platform_admin");
  return !error && data === true && await courthouseWriteAllowed(client);
}

export function ownsCourthouseWorkItem(caller: Exclude<Caller, { kind: "anon" }>, ownerId: string | null): boolean {
  // The work_items UPDATE policy is owner-only, even when an org admin can read the row.
  return caller.kind === "service" || caller.userId === ownerId;
}

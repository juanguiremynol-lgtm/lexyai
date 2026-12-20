/** Select a public transport key without ever falling back to a service credential. */
export function resolveSupabasePublicKey(readEnvironment = (name: string) => Deno.env.get(name)): string | null {
  for (const name of ["SUPABASE_PUBLISHABLE_KEY", "VITE_SUPABASE_PUBLISHABLE_KEY"]) {
    const key = readEnvironment(name)?.trim();
    if (key?.startsWith("sb_publishable_")) return key;
  }
  const keyset = readEnvironment("SUPABASE_PUBLISHABLE_KEYS");
  if (keyset) {
    try {
      const keys: unknown = JSON.parse(keyset);
      if (keys && typeof keys === "object" && !Array.isArray(keys)) {
        const entries = keys as Record<string, unknown>;
        const publicKey = [entries.default, ...Object.values(entries)]
          .find((key): key is string => typeof key === "string" && key.trim().startsWith("sb_publishable_"));
        if (publicKey) return publicKey.trim();
      }
    } catch {
      // Some projects use only the legacy anon key.
    }
  }
  for (const name of ["SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY"]) {
    const key = readEnvironment(name)?.trim();
    if (!key) continue;
    const parts = key.split(".");
    if (parts.length !== 3) continue;
    try {
      // The server validates credentials. Inspect the configured key only to reject a service-role mixup.
      const claims = JSON.parse(atob(parts[1].replaceAll("-", "+").replaceAll("_", "/")));
      if (claims?.role === "anon") return key;
    } catch {
      // An invalid legacy key does not authorize use of another credential.
    }
  }
  return null;
}

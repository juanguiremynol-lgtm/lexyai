import { createClient as createSdkClient } from "npm:@supabase/supabase-js@2.120.0";

export type { SupabaseClient } from "npm:@supabase/supabase-js@2.120.0";

// The fixture uses the real HTTP-encoding client but has no persisted user sessions.
export const createClient: typeof createSdkClient = (url, key, options) =>
  createSdkClient(url, key, {
    ...options,
    auth: { ...options?.auth, persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

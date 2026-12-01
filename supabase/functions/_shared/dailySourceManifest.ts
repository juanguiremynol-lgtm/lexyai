import { resolveProviders } from "./providerRouting.ts";
import { bogotaDay } from "./dailyCompletion.ts";

export interface ManifestCandidate { id: string; radicado: string; workflow_type: string }
export interface Enrollment { work_item_id: string; provider_key: string; enabled: boolean }
export interface ManifestEntry {
  work_item_id: string; radicado: string; workflow_type: string;
  source: "cpnu" | "samai"; circuit: "cpnu" | "samai" | "tutelas";
  required: boolean; enrollment: "enabled" | "disabled" | "missing";
  reason: "ENROLLMENT_DISABLED" | "ENROLLMENT_MISSING" | null;
}
export interface DailySourceManifest {
  version: 1; channel: "acts"; organization_id: string; run_date: string;
  chain_id: string; run_cutoff_time: string; work_item_count: number;
  entries: ManifestEntry[]; sha256: string;
}
export function stableManifestJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableManifestJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${stableManifestJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
export async function manifestHash(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stableManifestJson(value)));
  return Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function buildDailySourceManifest(
  identity: Pick<DailySourceManifest, "organization_id" | "run_date" | "chain_id" | "run_cutoff_time">,
  items: ManifestCandidate[], enrollments: Enrollment[],
): Promise<DailySourceManifest> {
  if (!identity.chain_id || bogotaDay(new Date(identity.run_cutoff_time)) !== identity.run_date) {
    throw new Error("DAILY_SOURCE_MANIFEST_IDENTITY_INVALID");
  }
  const enrollment = new Map<string, Enrollment>();
  for (const row of enrollments) {
    const key = `${row.work_item_id}:${row.provider_key.toLowerCase()}`;
    if (enrollment.has(key)) throw new Error("DAILY_SOURCE_ENROLLMENT_AMBIGUOUS");
    enrollment.set(key, row);
  }
  const entries: ManifestEntry[] = [];
  const seen = new Set<string>();
  for (const item of [...items].sort((a, b) => a.id.localeCompare(b.id))) {
    const radicado = item.radicado.replace(/\D/g, "");
    if (seen.has(item.id) || !/^\d{23}$/.test(radicado)) throw new Error("DAILY_SOURCE_MEMBER_INVALID");
    seen.add(item.id);
    const route = resolveProviders(item.workflow_type);
    if (!route.eligible || !route.actuaciones.length) throw new Error("DAILY_SOURCE_ROUTE_INVALID");
    for (const provider of [...route.actuaciones].sort()) {
      const source = provider.toLowerCase() as ManifestEntry["source"];
      const row = enrollment.get(`${item.id}:${source}`);
      entries.push({ work_item_id: item.id, radicado, workflow_type: item.workflow_type,
        source, circuit: item.workflow_type === "TUTELA" ? "tutelas" : source,
        // Missing enrollment remains an obligation with a diagnostic. It must
        // never silently shrink a historical denominator.
        required: row?.enabled !== false,
        enrollment: row ? row.enabled ? "enabled" : "disabled" : "missing",
        reason: row ? row.enabled ? null : "ENROLLMENT_DISABLED" : "ENROLLMENT_MISSING" });
    }
  }
  const content = { version: 1 as const, channel: "acts" as const,
    organization_id: identity.organization_id, run_date: identity.run_date,
    chain_id: identity.chain_id, run_cutoff_time: identity.run_cutoff_time,
    work_item_count: seen.size, entries };
  return { ...content, sha256: await manifestHash(content) };
}

async function validateManifest(value: unknown, identity: Pick<DailySourceManifest, "organization_id" | "run_date" | "chain_id">): Promise<DailySourceManifest> {
  const manifest = value as DailySourceManifest | null;
  if (manifest?.version !== 1 || manifest.channel !== "acts" || !Array.isArray(manifest.entries)
    || manifest.organization_id !== identity.organization_id || manifest.run_date !== identity.run_date
    || manifest.chain_id !== identity.chain_id || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error("DAILY_SOURCE_MANIFEST_INVALID");
  }
  const { sha256, ...content } = manifest;
  if (sha256 !== await manifestHash(content)) throw new Error("DAILY_SOURCE_MANIFEST_HASH_MISMATCH");
  return manifest;
}

type InitialManifestIdentity = Pick<DailySourceManifest,
  "organization_id" | "run_date" | "chain_id" | "run_cutoff_time"> & {
  ledger_id: string; run_id: string;
};

/** A new execution lease does not replace an already frozen source chain. */
export async function bindDailySourceManifestIdentity(db: any, identity: InitialManifestIdentity,
  provenance: { trigger_source: string; manual_initiator_user_id: string | null },
): Promise<InitialManifestIdentity> {
  const columns = "organization_id,run_date,run_id,chain_id,run_cutoff_time,is_continuation,metadata";
  const read = () => db.from("auto_sync_daily_ledger").select(columns)
    .eq("id", identity.ledger_id).eq("run_id", identity.run_id).single();
  const validateLedger = (row: any) => {
    if (!row || row.run_id !== identity.run_id) throw new Error("DAILY_SOURCE_LEDGER_CLAIM_LOST");
    if (row.organization_id !== identity.organization_id || row.run_date !== identity.run_date
      || row.is_continuation === true) throw new Error("DAILY_SOURCE_LEDGER_IDENTITY_INVALID");
  };
  const frozenIdentity = async (row: any): Promise<InitialManifestIdentity | null> => {
    validateLedger(row);
    if (!row.metadata?.source_manifest) return null;
    const manifest = await validateManifest(row.metadata.source_manifest, {
      organization_id: identity.organization_id, run_date: identity.run_date, chain_id: row.chain_id,
    });
    const cutoff = new Date(manifest.run_cutoff_time);
    // PostgreSQL serializes timestamptz as +00:00 while the original JSON may
    // use Z. Compare instants, but retain the exact frozen JSON/hash.
    if (!manifest.chain_id || !Number.isFinite(cutoff.getTime())
      || cutoff.getTime() !== new Date(row.run_cutoff_time).getTime()
      || bogotaDay(cutoff) !== identity.run_date) throw new Error("DAILY_SOURCE_LEDGER_IDENTITY_INVALID");
    return { ...identity, chain_id: manifest.chain_id, run_cutoff_time: manifest.run_cutoff_time };
  };
  const current = await read();
  if (current.error) throw current.error;
  const frozen = await frozenIdentity(current.data);
  if (frozen) return frozen;

  const { data, error } = await db.from("auto_sync_daily_ledger").update({
    chain_id: identity.chain_id, run_cutoff_time: identity.run_cutoff_time, ...provenance,
  }).eq("id", identity.ledger_id).eq("run_id", identity.run_id)
    .is("metadata->source_manifest", null).select(columns);
  if (error) throw error;
  if (data?.length === 1) {
    validateLedger(data[0]);
    if (data[0].chain_id !== identity.chain_id
      || new Date(data[0].run_cutoff_time).getTime() !== new Date(identity.run_cutoff_time).getTime()) {
      throw new Error("DAILY_SOURCE_LEDGER_IDENTITY_INVALID");
    }
    return identity;
  }
  // A concurrent freeze may win, but a lost execution lease cannot dispatch.
  const raced = await read();
  if (raced.error) throw raced.error;
  const winner = await frozenIdentity(raced.data);
  if (!winner) throw new Error("DAILY_SOURCE_LEDGER_CLAIM_LOST");
  return winner;
}

/** Freeze before dispatch. Continuations reuse the original root ledger only. */
export async function ensureDailySourceManifest(db: any, identity: {
  ledger_id: string; run_id: string; organization_id: string; run_date: string;
  chain_id: string; run_cutoff_time: string; is_continuation: boolean;
}, items: ManifestCandidate[]): Promise<DailySourceManifest | null> {
  if (identity.is_continuation) {
    const { data, error } = await db.from("auto_sync_daily_ledger")
      .select("metadata").eq("organization_id", identity.organization_id).eq("run_date", identity.run_date)
      .eq("chain_id", identity.chain_id).eq("is_continuation", false).limit(2);
    if (error) throw error;
    if (data?.length !== 1) throw new Error("DAILY_SOURCE_ROOT_AMBIGUOUS");
    // An already admitted legacy chain may finish, but cannot be certified by
    // inventing a retrospective manifest from today's mutable enrollment.
    return data[0].metadata?.source_manifest
      ? validateManifest(data[0].metadata.source_manifest, identity) : null;
  }
  const read = () => db.from("auto_sync_daily_ledger").select("metadata")
    .eq("id", identity.ledger_id).eq("run_id", identity.run_id).single();
  const current = await read();
  if (current.error) throw current.error;
  if (current.data.metadata?.source_manifest) return validateManifest(current.data.metadata.source_manifest, identity);
  const enrollments: Enrollment[] = [];
  for (let offset = 0; offset < items.length; offset += 200) {
    const { data, error } = await db.from("work_item_provider_enrollment")
      .select("work_item_id,provider_key,enabled").eq("organization_id", identity.organization_id)
      .in("work_item_id", items.slice(offset, offset + 200).map((item) => item.id));
    if (error) throw error;
    enrollments.push(...(data ?? []));
  }
  const manifest = await buildDailySourceManifest(identity, items, enrollments);
  const { data, error } = await db.from("auto_sync_daily_ledger")
    .update({ metadata: { ...(current.data.metadata ?? {}), source_manifest: manifest } })
    .eq("id", identity.ledger_id).eq("run_id", identity.run_id)
    .is("metadata->source_manifest", null).select("metadata");
  if (error) throw error;
  if (data?.length === 1) return validateManifest(data[0].metadata.source_manifest, identity);
  const raced = await read();
  if (raced.error) throw raced.error;
  return validateManifest(raced.data?.metadata?.source_manifest, identity);
}

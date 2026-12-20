// Compare saved inventory metadata only. No portal calls, document requests,
// delivery acknowledgements, notifications, or caller-selected URLs.
import { compareWithoutRoutine } from "./ppStoredFallback.ts";
const endpoint = "https://andromeda-read-api-11974381924.us-central1.run.app";
const hex = (data: ArrayBuffer) => Array.from(new Uint8Array(data), (x) => x.toString(16).padStart(2, "0")).join("");
type Matter = { organization_id: string; id: string; radicado: string };
type Comparison = { result: string; verified: boolean; current: boolean; cursor: string; head_matches: boolean };
type PendingDelivery = { cursor: string; head: string };
const revision = /^(0|[1-9][0-9]{0,18})$/;

// While delivery is still blocked at the same frontier, a second inventory
// scan cannot certify that revision. Reuse only the existing pending result
// for the active enrollment. A different frontier follows the normal path.
async function existingPendingComparison(
  db: any, w: Matter, gap: PendingDelivery,
): Promise<Comparison | null> {
  if (!revision.test(gap.cursor) || !revision.test(gap.head) || BigInt(gap.cursor) >= BigInt(gap.head)) return null;
  try {
    const signal = AbortSignal.timeout(2500);
    const [scope, comparison] = await Promise.all([
      db.from("judicial_inventory_v1")
        .select("owner_id,enrollment_id,baseline,last_comparison,compared_at")
        .eq("work_item_id", w.id).eq("organization_id", w.organization_id)
        .eq("source", "publicaciones").abortSignal(signal).maybeSingle(),
      db.from("cron_state").select("value,updated_at").eq("key", "pp_comparison_v1:" + w.id)
        .abortSignal(signal).maybeSingle(),
    ]);
    const enrolled = scope.data;
    const saved = comparison.data?.value;
    if (scope.error || comparison.error || !enrolled?.compared_at ||
        enrolled.baseline !== "PENDING" || enrolled.last_comparison !== "DELTA_PENDING" ||
        enrolled.compared_at !== comparison.data?.updated_at ||
        !saved || saved.version !== 1 || saved.result !== "DELTA_PENDING" ||
        saved.organization_id !== w.organization_id || saved.owner !== enrolled.owner_id ||
        saved.enrollment !== enrolled.enrollment_id || saved.cursor !== gap.cursor ||
        saved.origin?.head !== gap.head) return null;
    const tag = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("v1/" + w.radicado)));
    if (saved.key !== tag || saved.origin?.key !== tag) return null;
    return { result: "DELTA_PENDING", verified: false, current: false, cursor: gap.cursor, head_matches: false };
  } catch {
    return null;
  }
}

export async function compareStoredPP(
  db: any, w: Matter, blockedDelivery?: PendingDelivery,
): Promise<Comparison | null> {
  if (typeof db?.rpc !== "function" || !w.organization_id || !w.id || !/^\d{23}$/.test(w.radicado)) return null;
  if (blockedDelivery) {
    const pending = await existingPendingComparison(db, w, blockedDelivery);
    if (pending) return pending;
  }
  const url = (Deno.env.get("ANDROMEDA_BASE_URL") || endpoint).replace(/\/+$/, "");
  const key = Deno.env.get("ANDROMEDA_API_KEY");
  if (!key || ![endpoint, "https://andromeda-read-api-zcrd2ua7xq-uc.a.run.app"].includes(url)) return null;
  const res = await fetch(url + "/v1/inventario-pp", {
    method:"POST", body:JSON.stringify({radicados:[w.radicado]}),
    headers:{"Content-Type":"application/json","X-API-Key":key},
    signal:AbortSignal.timeout(8000), redirect:"error", cache:"no-store",
  });
  if (res.status !== 200 || res.redirected || !res.body || Number(res.headers.get("content-length")) > 4096) {
    await res.body?.cancel();return null;
  }
  const bytes = new Uint8Array(4096);
  const reader = res.body.getReader();
  let n = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (n + next.value.length > bytes.length) return null;
      bytes.set(next.value,n);
      n += next.value.length;
    }
  } finally { await reader.cancel().catch(()=>{}); }
  const body = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,n)));
  const proof = body?.data?.[0];
  const tag = hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("v1/"+w.radicado)));
  if (body?.ok !== true || body.format !== "pp-inventory-1" || !Array.isArray(body.data) ||
      body.data.length !== 1 || proof?.key !== tag || proof.unavailable || typeof proof.head !== "string" ||
      !revision.test(proof.head) ||
      ["ids","roles","versions","dates"].some(k=>typeof proof[k] !== "string" || !/^[0-9a-f]{64}$/.test(proof[k])) ||
      ["total","unique","states","unknown","unbound","undated","held"].some(k=>!Number.isSafeInteger(proof[k])||proof[k]<0)) return null;
  const {data,error} = await Promise.resolve().then(() => db.rpc("pp_reconcile_stored_v1",{
    _item:w.id,_org:w.organization_id,_rad:w.radicado,_proof:proof,
  })).catch(() => {throw Error("DELTA_INVENTORY_COMMIT_UNKNOWN")});
  // PGRST202 means the routine did not execute. Never switch writers
  // on a timeout or a database error with an uncertain commit.
  if (error?.code==="PGRST202") return await compareWithoutRoutine(db,w,proof);
  if (error) throw Error("DELTA_INVENTORY_COMMIT_UNKNOWN");
  if (!data || typeof data.current !== "boolean" || typeof data.verified !== "boolean" ||
      typeof data.result !== "string" || typeof data.cursor !== "string" ||
      (data.current && (!data.verified || !data.head_matches || proof.head !== data.cursor ||
        !["EXACT","EMPTY_BOTH"].includes(data.result)))) return null;
  return data;
}

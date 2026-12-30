import { recheckStoredSamai, type SamaiRecheck } from "./samaiStoredBaseline.ts";
import { decideDelta, readDelta } from "./deltaClient.ts";
import { incompleteSource } from "./sourceFailure.ts";

declare const Deno: { env: { get(key: string): string | undefined } };

type Matter = { id: string; organization_id: string; radicado: string };
export type UnchangedReceipt = { observed: string; revision: string; run: string | null };

const defaultBase = "https://andromeda-read-api-11974381924.us-central1.run.app";
const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Bogota", year: "numeric", month: "2-digit", day: "2-digit",
});

/** A small local change detector, never an independent source certificate.
 * Only the exact previously verified application signature is reusable. */
// deno-lint-ignore no-explicit-any
export async function deltaSignature(db: any, w: Matter, source: string): Promise<string | null> {
  const { data, count, error } = await db.from("work_item_acts")
    .select("id,updated_at", { count: "exact" })
    .eq("work_item_id", w.id)
    .eq("organization_id", w.organization_id)
    .eq("source", source)
    .eq("is_archived", false)
    .order("updated_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1);
  // Only a separately audited CPNU baseline can ever authorize this value.
  // A missing row, a failed count or an empty change page is not a baseline.
  if (!error && source === "cpnu" && count === 0 && Array.isArray(data) && data.length === 0)
    return "0/cpnu/empty";
  if (error || !Number.isSafeInteger(count) || count < 1 ||
    !Array.isArray(data) || data.length !== 1) return null;
  const latest = data[0];
  if (typeof latest?.id !== "string" || !latest.id || typeof latest.updated_at !== "string") return null;
  const timestamp = Date.parse(latest.updated_at);
  return Number.isFinite(timestamp) ? count + "/" + latest.id + "/" + timestamp : null;
}

/** A failed delta request is not permission to retry with an entire inventory. */
export async function deltaStatus(
  // deno-lint-ignore no-explicit-any
  db: any,
  w: Matter,
  source: string,
  day: string,
  details: boolean | "probe" = false,
  allowSamaiRecheck = false,
) {
    if (!w?.id || !w.organization_id || !/^[0-9]{23}$/.test(w.radicado) ||
      (source !== "cpnu" && source !== "samai") || day !== calendar.format(Date.now())) return null;
    const key = Deno.env.get("ANDROMEDA_API_KEY");
    const { data, error } = await db.from("cron_state").select("value")
      .eq("key", "delta_verified_v1:" + w.id + ":" + source).maybeSingle();
    const v = data?.value;
    if (error) throw Error('DELTA_CURSOR_UNAVAILABLE');
    // An audited but unresolved base may receive new native rows. It may
    // never be used as evidence that the case is up to date.
    const pending = details && v?.verified === false && v?.mode === "pending_history";
    if ((!pending && v?.verified !== true) || v.organization_id !== w.organization_id ||
      v.source !== source || v.radicado !== w.radicado || typeof v.revision !== "string" ||
      !/^(?:0|[1-9][0-9]{0,63})$/.test(v.revision) ||
      typeof v.signature !== "string" || !v.signature) return null;

    if (v.signature === "0/cpnu/empty" &&
        (source !== "cpnu" || v.revision !== "0" || v.verified !== true ||
         v.verified_baseline?.reason !== "CPNU_FOUND_EMPTY" || v.verified_baseline?.n !== 0 ||
         !Number.isFinite(Date.parse(v.verified_baseline?.observed)))) return null;
    if(!key) throw Error("DELTA_KEY_UNAVAILABLE");
    const page = await readDelta(Deno.env.get("ANDROMEDA_BASE_URL") || defaultBase, key,
      w.radicado, source, v.revision,30,details===true?'details':undefined);
    const proof = page.proof;
    if (!proof?.complete || !proof.observed) throw incompleteSource(source, proof?.cause);
    const observedAt = Date.parse(proof.observed);
    if(v.signature === "0/cpnu/empty" && observedAt < Date.parse(v.verified_baseline.observed))
      throw Error("DELTA_CONFIRMATION_PENDING");
    const confirmedToday = observedAt <= Date.now() && calendar.format(observedAt) === day;
    if(page.changes.some(c=>c.op!=='UPSERT')) throw Error('DELTA_CHANGE_REVIEW_PENDING');
    if(!confirmedToday || (page.next!==page.head && (!details || !page.changes.length)))
      throw Error('DELTA_CONFIRMATION_PENDING');
    // Read the application signature after the network round trip so a local
    // edit during that request invalidates reuse instead of passing unnoticed.
    let rechecked:SamaiRecheck|null=null;
    if (!pending) {
      const current=await deltaSignature(db,w,source);
      if(v.signature!==current){
        if(!current || details!==true || source!=="samai" || !allowSamaiRecheck)throw Error('DELTA_LOCAL_BASELINE_CHANGED');
        rechecked=await recheckStoredSamai(db,w,v.signature,current,page);
        if(!rechecked || await deltaSignature(db,w,source)!==current)throw Error('DELTA_LOCAL_BASELINE_CHANGED');
      }
    }
    if(calendar.format(Date.now())!==day)throw Error('DELTA_LOCAL_BASELINE_CHANGED');
    return {page,prior:v,observed:proof.observed,run:proof.run,pending,rechecked};
}

export async function deltaGate(db:any,w:Matter,source:string,day:string):Promise<UnchangedReceipt|null>{
  try {
    const status=await deltaStatus(db,w,source,day);
    if(!status||decideDelta(status.page,true,true)!=='SIN_CAMBIOS')return null;
    return {observed:status.observed,revision:status.page.head,run:status.run};
  } catch {
    return null;
  }
}

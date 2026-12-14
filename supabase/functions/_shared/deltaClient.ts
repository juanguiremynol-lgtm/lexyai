/** Metadata only. Nothing here acknowledges a revision or writes a cursor. */
export type DeltaChange = {
  revision: string;
  entity: string;
  ref: string;
  op: "UPSERT" | "DEL" | "GAP";
};

export type DeltaProof = {
  inventory_empty?:boolean;
  recent?:boolean;
  cause?:string;
  observed: string | null;
  complete: boolean;
  run: string | null;
};

export type DeltaPage = {
  ok: true;
  radicado: string;
  source: string;
  after: string | null;
  head: string;
  next: string;
  changes: DeltaChange[];
  proof?: DeltaProof;
  records?: Record<string,unknown>[];
};

export type DeltaDecision = "INCOMPLETE" | "INITIAL" | "CHANGES" | "SIN_CAMBIOS";

const MAX_BYTES = 1024 * 1024;
const entities = new Map([
  ["cpnu", "cpnu_snapshots"],
  ["samai", "samai_actuaciones"],
  ["samai_estados", "samai_estados_actuaciones"],
  ["publicaciones", "pp_actuaciones"],
]);
const decimal = (v: unknown): v is string =>
  typeof v === "string" && /^(?:0|[1-9][0-9]{0,63})$/.test(v);
const text = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.trim() === v &&
  !Array.from(v).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function validInstant(value: unknown): value is string {
  if (!text(value) ||
    !/^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))) return false;
  const civilDay = value.slice(0, 10);
  // Date.parse normalizes invalid civil dates such as February 30.
  return new Date(civilDay + "T00:00:00Z").toISOString().slice(0, 10) === civilDay;
}

function checkRequest(radicado: string, source: string, after: string | null, limit: number) {
  if (typeof radicado !== "string" || !/^[0-9]{23}$/.test(radicado) ||
    !entities.has(source) ||
    (after !== null && !decimal(after)) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("DELTA_INVALID_REQUEST");
  }
}

function validate(
  value: unknown,
  radicado: string,
  source: string,
  after: string | null,
  limit: number,
): DeltaPage {
  checkRequest(radicado, source, after, limit);
  if (!record(value) || value.ok !== true || value.radicado !== radicado ||
    value.source !== source || value.after !== after || !decimal(value.head) ||
    !decimal(value.next) || !Array.isArray(value.changes) || value.changes.length > limit) {
    throw new Error("DELTA_INVALID_RESPONSE");
  }
  const { head, next } = value;
  if (after === null && (value.changes.length !== 0 || next !== head)) {
    throw new Error("DELTA_INVALID_BASELINE");
  }
  // Revision is unique within a source + radicado. A subsequent correction
  // or deletion of the same ref is a distinct event and must survive.
  const changes: DeltaChange[] = [];
  let position = BigInt(after ?? head);
  for (const change of value.changes) {
    if (!record(change) || !decimal(change.revision) || !text(change.entity) ||
      change.entity !== entities.get(source) || !text(change.ref) ||
      (change.op !== "UPSERT" && change.op !== "DEL" && change.op !== "GAP")) {
      throw new Error("DELTA_INVALID_CHANGE");
    }
    position++;
    if (BigInt(change.revision) !== position) throw new Error("DELTA_REVISION_GAP_OR_DUPLICATE");
    changes.push({
      revision: change.revision,
      entity: change.entity,
      ref: change.ref,
      op: change.op,
    });
  }
  if (next !== position.toString() || position > BigInt(head) ||
    (!changes.length && next !== head)) {
    throw new Error("DELTA_INVALID_CURSOR");
  }
  const page: DeltaPage = { ok: true, radicado, source, after, head, next, changes };
  if (Object.hasOwn(value, "proof")) {
    const p = value.proof;
    if (!record(p) || typeof p.complete !== "boolean" ||
      (p.observed !== null && !validInstant(p.observed)) || (p.run !== null && !text(p.run))) {
      throw new Error("DELTA_INVALID_PROOF");
    }
    page.proof = { observed: p.observed, complete: p.complete, run: p.run };
    if(typeof p.recent==='boolean')page.proof.recent=p.recent;
    if(source==='publicaciones'&&p.inventory_empty===true)page.proof.inventory_empty=true;
    if(typeof p.cause==='string'&&/^[A-Z0-9_]{1,90}$/.test(p.cause))page.proof.cause=p.cause;
  }
  return page;
}

async function readBody(response: Response): Promise<unknown> {
  if (response.status !== 200 || response.redirected || !response.body ||
    Number(response.headers.get("content-length")) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new Error(response.status !== 200 ? "DELTA_HTTP_" + response.status : "DELTA_INVALID_BODY");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let json = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error();
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } catch {
    throw new Error("DELTA_INVALID_BODY");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function readDelta(
  base: string,
  key: string,
  radicado: string,
  source: string,
  after: string | null,
  limit = 30,
  selection?: "details" | string[],
): Promise<DeltaPage> {
  checkRequest(radicado, source, after, limit);
  const url = new URL(base);
  if (!url || url.username || url.password || url.search || url.hash || !text(key) ||
    !(url.protocol === "https:" || (url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error("DELTA_INVALID_ENDPOINT");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/v1/cambios/" + radicado;
  url.searchParams.set("source", source);
  if (after !== null) url.searchParams.set("after", after);
  url.searchParams.set("limit", String(limit));
  if (selection === 'details') url.searchParams.set('details','1');
  else if (selection) {
    if(source!=='publicaciones'||!selection.length||selection.length>12||
       selection.some(id=>!/^[1-9][0-9]{0,17}$/.test(id)))throw Error('DELTA_SELECTION');
    url.searchParams.set('articles',selection.join(','));
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { "X-API-Key": key, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    throw new Error("DELTA_TRANSPORT_FAILED");
  }
  const raw=await readBody(response);
  const page=validate(raw,radicado,source,after,limit);
  if(selection) {
    if(!record(raw)||!Array.isArray(raw.records)||raw.records.length>100||
       raw.records.some(row=>!record(row)||!text(row.ref)))throw Error('DELTA_DETAILS');
    const records=raw.records as Record<string,unknown>[];
    const refs=new Set(records.map(row=>String(row.ref)));
    if(refs.size!==records.length)throw Error('DELTA_DUPLICATE');
    if(selection==='details'){
      const expected=new Set(page.changes.filter(e=>e.op==='UPSERT').map(e=>e.ref));
      if(refs.size!==expected.size||[...expected].some(k=>!refs.has(k))) throw Error('DELTA_ROW_SET');
    }else{
      const articles=new Set(records.map(row=>String((row.estado as {article_id?:unknown})?.article_id)));
      if(articles.size!==new Set(selection).size||selection.some(x=>!articles.has(x)))throw Error('DELTA_ARTICLES');
    }
    page.records=records;
  }
  return page;
}

/** previousVerified must bind the exact source + radicado + after to a
 * previously reconciled inventory. sourceConfirmedToday is a distinct,
 * complete observation from today's Bogotá cycle. Never advance from head
 * alone. A caller must verify persistence before acknowledging each change.
 * DEL and GAP are review events and can never authorize automatic closure. */
export function decideDelta(
  page: DeltaPage | null,
  previousVerified: boolean,
  sourceConfirmedToday: boolean,
): DeltaDecision {
  if (!page) return "INCOMPLETE";
  try {
    validate(page, page.radicado, page.source, page.after, Number.MAX_SAFE_INTEGER);
  } catch {
    return "INCOMPLETE";
  }
  if (page.after === null) return "INITIAL";
  if (page.changes.length) return "CHANGES";
  if (page.proof && (!page.proof.complete || !page.proof.observed)) return "INCOMPLETE";
  return previousVerified === true && sourceConfirmedToday === true ? "SIN_CAMBIOS" : "INCOMPLETE";
}

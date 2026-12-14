import type { DeltaPage } from "./deltaClient.ts";
import { normalizeSamaiEstadosResponse } from "./providerAdapters/samaiEstadosAdapter.ts";
import { samaiEstadosToProviderUnits } from "./samaiEstadosIngestion.ts";
import {
  type CanonicalPubRow,
  isStrictIsoDate,
  toCanonicalPubRow,
} from "./canonicalPublicacionMapper.ts";

export type Matter = {
  id: string;
  organization_id: string;
  radicado: string;
  expectedParties?: { demandantes?: string | null; demandados?: string | null };
};
type Baseline = {
  verified: boolean;
  signature: string;
  revision: string;
  organization_id: string;
  radicado: string;
  source: string;
};
const source = "samai_estados";
function requireProof(b: unknown, code: string): asserts b {
  if (!b) throw Error("DELTA_" + code);
}
const signature = (row: any) => row?.id + "/" + Date.parse(row?.updated_at);
const documentKey = (s: string) => s.replace(/[\s|]/g, "").toLowerCase();

export function planEstados(w: Matter, page: DeltaPage, day: string) {
  const p = page.proof;
  requireProof(
    p?.complete === true && p.run && p.observed &&
      Date.parse(p.observed) <= Date.now() &&
      new Date(Date.parse(p.observed) - 18000000).toISOString().slice(0, 10) ===
        day,
    "OBSERVATION_UNVERIFIED",
  );
  const records = page.records ?? [];
  const refs = new Set(page.changes.map((c) => c.ref));
  requireProof(
    page.source === source && page.radicado === w.radicado &&
      page.after !== null && records.length &&
      page.changes.every((c) =>
        c.op === "UPSERT" && c.entity === "samai_estados_actuaciones"
      ) &&
      refs.size === records.length,
    "SAMAI_GAP",
  );
  const docs = new Set<string>(), fingerprints = new Set<string>();
  return records.map((r) => {
    const proof = r.fecha_estado_procedencia as Record<string, unknown> | null;
    const ref = String(r.ref), native = "samai_estados_actuaciones:" + ref;
    requireProof(
      /^[1-9]\d{0,18}$/.test(ref) && refs.delete(ref) &&
        r.Radicacion === w.radicado &&
        r.source_act_id === native && r.categoria === "ESTADO" &&
        r.fuente === "estados" &&
        typeof r["Actuación"] === "string" && r["Actuación"].trim() &&
        proof?.fuente === "SAMAI_WESTADOS" &&
        proof.vinculo === "hash_documento" && proof.fijacion_id &&
        proof.despacho &&
        typeof r.hash_documento === "string" &&
        /^[a-f0-9]{32,128}$/.test(documentKey(r.hash_documento)) &&
        isStrictIsoDate(r.fecha_estado_iso) &&
        isStrictIsoDate(r.fecha_providencia_iso) &&
        r.fecha_estado_iso >= r.fecha_providencia_iso &&
        r.fecha_estado_iso <= day,
      "SAMAI_EVIDENCE",
    );
    const url = typeof r.pdf_url === "string" ? URL.parse(r.pdf_url) : null;
    requireProof(
      url?.origin ===
          "https://samai-estados-api-11974381924.us-central1.run.app" &&
        !url.username && !url.password && !url.hash,
      "SAMAI_DOCUMENT",
    );
    const [unit] = samaiEstadosToProviderUnits(
      normalizeSamaiEstadosResponse({ actuaciones: [r] }, {
        workItemId: w.id,
        expectedParties: w.expectedParties,
      }),
    );
    requireProof(
      unit && unit.key === native && unit.pdf_url === r.pdf_url,
      "SAMAI_IDENTITY",
    );
    const row = toCanonicalPubRow(unit, {
      work_item_id: w.id,
      organization_id: w.organization_id,
      source,
      source_radicado: w.radicado,
    });
    requireProof(
      row.source === source && row.source_radicado === w.radicado &&
        row.fecha_providencia?.slice(0, 10) === r.fecha_providencia_iso &&
        row.fecha_fijacion?.slice(0, 10) === r.fecha_estado_iso &&
        row.published_at?.slice(0, 10) === r.fecha_providencia_iso,
      "SAMAI_DATES",
    );
    const doc = documentKey(r.hash_documento);
    requireProof(
      !docs.has(doc) && !fingerprints.has(row.hash_fingerprint) &&
        /^[a-zA-Z0-9_-]+$/.test(row.hash_fingerprint),
      "SAMAI_COLLISION",
    );
    docs.add(doc);
    fingerprints.add(row.hash_fingerprint);
    return { row, ref, native, hash: r.hash_documento };
  });
}

function matches(old: any, row: CanonicalPubRow) {
  const raw = (row.raw_data as any).raw_data;
  return old?.is_archived === false && old.source === source &&
    old.source_radicado === row.source_radicado &&
    old.raw_data?.raw_data?.source_act_id === raw.source_act_id &&
    old.raw_data.raw_data.hash_documento === raw.hash_documento &&
    old.pdf_url === row.pdf_url &&
    old.hash_fingerprint === row.hash_fingerprint && old.title === row.title &&
    old.annotation === row.annotation &&
    ["fecha_providencia", "fecha_fijacion", "published_at"].every((k) =>
      old[k]?.slice(0, 10) === (row as any)[k].slice(0, 10)
    );
}

/** Never advance past a DEL/GAP, a correction needing review, or an unverified
 * insert. Partial delivery can resume after a crash without an overwrite. */
export async function persistEstados(
  db: any,
  w: Matter,
  page: DeltaPage,
  day: string,
  prior: { value: Baseline; updated_at: string },
) {
  const base = prior.value, key = "delta_scope_v1:" + w.id + ":" + source;
  requireProof(
    base.verified === true && base.signature &&
      base.organization_id === w.organization_id &&
      base.source === source && base.radicado === w.radicado &&
      base.revision === page.after && prior.updated_at,
    "SAMAI_BASELINE",
  );
  const entries = planEstados(w, page, day);
  const select = (fields: string) =>
    db.from("work_item_publicaciones").select(fields)
      .eq("work_item_id", w.id).eq("organization_id", w.organization_id).eq(
        "source",
        source,
      );
  const latest = async () => {
    const { data, error } = await select("id,updated_at").order("updated_at", {
      ascending: false,
    })
      .order("id", { ascending: false }).limit(entries.length + 1);
    requireProof(!error && data?.length, "SIGNATURE_UNAVAILABLE");
    return data as any[];
  };
  const lookup = async (e: typeof entries[number]) => {
    const f = [
      "raw_data->>key.eq." + e.native,
      "raw_data->>source_act_id.eq." + e.native,
      "raw_data->raw_data->>source_act_id.eq." + e.native,
      "hash_fingerprint.eq." + e.row.hash_fingerprint,
      "pdf_url.eq." + JSON.stringify(e.row.pdf_url),
      "raw_data->raw_data->>hash_documento.eq." + JSON.stringify(e.hash),
      "raw_data->>hash_documento.eq." + JSON.stringify(e.hash),
    ];
    const { data, error } = await select(
      "id,is_archived,raw_data,source,source_radicado,hash_fingerprint,title,annotation,pdf_url,pdf_storage_path,pdf_available,fecha_fijacion,fecha_providencia,published_at",
    )
      .or(f.join(",")).limit(2);
    requireProof(!error && Array.isArray(data), "SAMAI_LOOKUP");
    requireProof(
      !data.length || (data.length === 1 && matches(data[0], e.row)),
      "SAMAI_CONFLICT",
    );
    return data[0];
  };
  const known = new Set<string>(), pending: CanonicalPubRow[] = [];
  for (const e of entries) {
    const old = await lookup(e);
    if (old) known.add(old.id);
    else pending.push(e.row);
  }
  // Every local change newer than the enrolled baseline must itself be a verified replay.
  const bound = (rows: any[]) => {
    for (const row of rows) {
      if (signature(row) === base.signature) return true;
      if (!known.has(row.id)) return false;
    }
    return false;
  };
  requireProof(bound(await latest()), "LOCAL_BASELINE_CHANGED");
  let inserted = 0, queued = 0;
  if (pending.length) {
    const { error } = await db.from("work_item_publicaciones").insert(pending);
    requireProof(!error || error.code === "23505", "SAMAI_INSERT");
    if (!error) inserted = pending.length;
  }
  for (const e of entries) {
    const row = await lookup(e);
    requireProof(row, "SAMAI_READBACK");
    known.add(row.id);
    if (row.pdf_available === true && row.pdf_storage_path) continue;
    const job = await db.from("estado_attachment_queue").upsert({
      work_item_id: w.id,
      organization_id: w.organization_id,
      publicacion_id: row.id,
      remote_url: row.pdf_url,
      filename: "estado-samai-" + e.ref + ".pdf",
      status: "pending",
      attempt_count: 0,
      max_attempts: 5,
      next_retry_at: new Date().toISOString(),
    }, { onConflict: "publicacion_id,remote_url", ignoreDuplicates: true })
      .select("id");
    requireProof(!job.error, "ATTACHMENT_QUEUE");
    queued += job.data?.length ?? 0;
  }
  const last = await latest();
  requireProof(
    known.size === entries.length && bound(last),
    "LOCAL_BASELINE_CHANGED",
  );
  const stamp = {
    value: { ...base, revision: page.next, signature: signature(last[0]) },
    updated_at: new Date().toISOString(),
  };
  const written = await db.from("cron_state").update(stamp).eq("key", key).eq(
    "updated_at",
    prior.updated_at,
  )
    .eq("value->>revision", base.revision).select("key").maybeSingle();
  requireProof(!written.error && written.data?.key === key, "COMMIT_UNCERTAIN");
  const ok = page.next === page.head;
  return {
    ok,
    partial: !ok,
    source_complete: ok,
    persistencia_completa: true,
    source_observed_at: page.proof!.observed,
    source_run_id: page.proof!.run,
    changed_rows: entries.length,
    inserted_count: inserted,
    verified_count: known.size,
    skipped_count: entries.length - inserted,
    queued_count: queued,
    delta_revision: page.next,
    more: !ok,
    code: ok ? "SAMAI_ESTADOS_DELTA_VERIFIED" : "SAMAI_ESTADOS_DELTA_MORE",
    result_code: ok ? "SUCCESS_WITH_DATA" : "PENDING_UPSTREAM",
  };
}

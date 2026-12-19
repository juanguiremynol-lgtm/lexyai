import {
  attachedOnly,
  persistEstados,
  planEstados,
  publicationSeal,
  refreshAttached,
} from "./samaiEstadosDelta.ts";
import { responseCause } from "./syncTimelineVerdict.ts";
import { proveEmptyPP } from "./ppDeltaDelivery.ts";
import type { DeltaPage } from "./deltaClient.ts";
const day = "2026-10-08",
  w = {
    id: "aabbccdd-1122-4433-bbbb-000011112222",
    organization_id: "org",
    radicado: "1".repeat(23),
  };
function fixture(): DeltaPage {
  return {
    ok: true,
    after: "0",
    head: "2",
    next: "2",
    source: "samai_estados",
    radicado: w.radicado,
    proof: { observed: day + "T10:00:00Z", complete: true, run: "1" },
    changes: ["1", "2"].map((revision) => ({
      op: "UPSERT",
      entity: "samai_estados_actuaciones",
      ref: "42",
      revision,
    })),
    records: [{
      ref: "42",
      source_act_id: "samai_estados_actuaciones:42",
      Radicacion: w.radicado,
      categoria: "ESTADO",
      fuente: "estados",
      "Actuación": "Auto",
      "Docum. a notif.": "Acta",
      hash_documento: "A".repeat(64) + "|",
      pdf_url:
        "https://samai-estados-api-11974381924.us-central1.run.app/test.pdf",
      fecha_estado_iso: day,
      fecha_providencia_iso: "2026-10-06",
      fecha_estado_procedencia: {
        fijacion_id: 14,
        fuente: "SAMAI_WESTADOS",
        despacho: "1".repeat(12),
        vinculo: "hash_documento",
      },
    }],
  };
}
function check(v: unknown) {
  if (!v) throw Error("failed");
}
Deno.test("two revisions produce one publication with separate dates", () => {
  const rows = planEstados(w, fixture(), day);
  check(rows.length === 1);
  check(
    rows[0].row.fecha_fijacion?.slice(0, 10) === day &&
      rows[0].row.fecha_providencia?.slice(0, 10) === "2026-10-06",
  );
});
for (
  const [name, edit] of Object.entries<Record<string, unknown>>({
    instance: { Radicacion: "1".repeat(22) + "2" },
    date: { fecha_estado_iso: "2026-02-30" },
    doc: { pdf_url: "https://example.net/fake" },
    proof: { fecha_estado_procedencia: null },
    key: { source_act_id: "wrong" },
  })
) {
  Deno.test("reject " + name, () => {
    const p = fixture();
    Object.assign(p.records![0], edit);
    try {
      planEstados(w, p, day);
    } catch (e) {
      check(String(e).includes("DELTA_"));
      return;
    }
    throw Error("unexpected admission");
  });
}
for (const bad of ["DEL", "GAP", "stale", "partial", "empty"] as const) {
  Deno.test("no acknowledgement for " + bad, () => {
    const p = fixture();
    if (bad === "DEL" || bad === "GAP") p.changes[0].op = bad;
    if (bad === "partial") p.proof!.complete = false;
    if (bad === "stale") p.proof!.observed = "2026-10-08T01:00:00Z";
    if (bad === "empty") p.records = [];
    try {
      planEstados(w, p, day);
    } catch (e) {
      check(String(e).includes("DELTA_"));
      return;
    }
    throw Error("unexpected admission");
  });
}
Deno.test("replay after interrupted queue, stale cursor and conflicting local data", async () => {
  const prior = {
    value: {
      source: "samai_estados",
      radicado: w.radicado,
      organization_id: w.organization_id,
      revision: "0",
      verified: true,
      signature: "a/0",
    },
    updated_at: "initial",
  };
  const anchor = { id: "a", updated_at: new Date(0).toISOString() };
  let saved: any = null, fail = true, commits = 0, inserts = 0;
  const db = {
    from: (name: string) => {
      let filter = false, stamp: any;
      const q: any = {
        eq: () => q,
        select: () =>
          name === "estado_attachment_queue" ? { error: fail, data: [] } : q,
        order: () => q,
        or: () => {
          filter = true;
          return q;
        },
        limit: () => ({
          data: filter
            ? (saved ? [saved] : [])
            : (saved ? [saved, anchor] : [anchor]),
        }),
        insert: ([row]: any[]) => {
          inserts++;
          saved = {
            ...row,
            id: "b",
            is_archived: false,
            updated_at: new Date(1000).toISOString(),
          };
          return {};
        },
        upsert: () => q,
        update: (v: any) => {
          stamp = v;
          return q;
        },
        maybeSingle: () => {
          check(
            stamp.value.revision === "2" && stamp.value.signature === "b/1000",
          );
          commits++;
          return {
            data: {
              key:
                "delta_scope_v1:aabbccdd-1122-4433-bbbb-000011112222:samai_estados",
            },
          };
        },
      };
      return q;
    },
  };
  const run = () => persistEstados(db, w, fixture(), day, prior);
  const rejection = async (code: string) => {
    try {
      await run();
    } catch (e) {
      check(String(e).includes(code));
      return;
    }
    throw Error("accepted");
  };
  await rejection("ATTACHMENT_QUEUE");
  check(commits === 0 && inserts === 1);
  fail = false;
  const result = await run();
  check(
    responseCause({
      ...result,
      provider_used: "samai_estados",
      source_query_attempted: false,
    }) === null,
  );
  check(
    result.ok && result.inserted_count === 0 && inserts === 1 && commits === 1,
  );
  prior.value.signature = "x/1";
  await rejection("BASELINE_CHANGED");
  saved.fecha_fijacion = null;
  await rejection("CONFLICT");
  check(commits === 1 && inserts === 1);
});

Deno.test("Verified primary attachment preserves the baseline, changes to evidence never do", async () => {
  const original = {
    id: "b",
    raw_data: { raw_data: { hash_documento: "A".repeat(64) + "|" } },
    is_archived: false,
    fecha_fijacion: day,
    pdf_url: "https://example.org/test",
    updated_at: new Date(2).toISOString(),
    pdf_available: false,
  };
  const seal = await publicationSeal(original);
  const row = {
    ...original,
    pdf_available: true,
    pdf_storage_path: "object",
    updated_at: new Date(10).toISOString(),
  };
  const job = {
    publicacion_id: "b",
    status: "downloaded",
    storage_path: "object",
    remote_url: original.pdf_url,
    validation_evidence: { reading: { sha256: "a".repeat(64) } },
  };
  check(await attachedOnly(row, job, seal));
  for (
    const edit of [{ fecha_fijacion: "2026-10-05" }, { is_archived: true }, {
      title: "edited",
    }, { pdf_storage_path: "other" }]
  ) {
    check(!await attachedOnly({ ...row, ...edit }, job, seal));
  }
  check(!await attachedOnly(row, { ...job, status: "failed" }, seal));
  check(!await attachedOnly(row, { ...job, validation_evidence: {} }, seal));
  const prior = {
    updated_at: "t0",
    value: {
      verified: true,
      radicado: w.radicado,
      organization_id: w.organization_id,
      signature: "b/2",
      source: "samai_estados",
      revision: "2",
      pending_documents: { b: seal },
    },
  };
  let touched: any = null;
  const db = {
    from: (name: string) => {
      const q: any = {
        select: () => q,
        order: () => q,
        eq: () => q,
        gte: () => q,
        limit: () => ({ data: [row] }),
        update: (v: any) => {
          touched = v;
          return q;
        },
        maybeSingle: () => ({ data: name === "cron_state" ? touched : job }),
      };
      return q;
    },
  };
  const refreshed = await refreshAttached(db, w, prior);
  check(
    refreshed.value.signature === "b/10" && refreshed.value.revision === "2" &&
      Object.keys(refreshed.value.pending_documents!).length === 0,
  );
});

Deno.test("No PP baseline from silence, absent plan, prior events, mismatched scopes or competing local rows", async () => {
  const prior = {
    updated_at: "t0",
    value: {
      source: "publicaciones",
      organization_id: w.organization_id,
      radicado: w.radicado,
      verified: false,
      revision: "0",
      signature: null,
    },
  };
  const origin = {
    complete: true,
    recent: true,
    inventory_empty: true,
    observed: day + "T11:00:00Z",
    run: "run",
  };
  const result: any = {
    origin,
    ok: true,
    more: false,
    changed_rows: 0,
    acknowledged_revision: "0",
  };
  let conflict = true, commits = 0;
  const q: any = {
    select: () => q,
    eq: () => q,
    or: (expression:string) => {
      if(expression!=="source.eq.publicaciones,sources.cs.{publicaciones}")throw Error("missing shared scope");
      return q;
    },
    limit: () => ({ data: conflict ? [{ id: "x" }] : [] }),
    update: () => {
      commits++;
      return q;
    },
    maybeSingle: () => ({
      data: { key: "delta_scope_v1:" + w.id + ":publicaciones" },
    }),
  };
  const db = { from: () => q };
  check(!await proveEmptyPP(db, w, prior, result, day));
  conflict = false;
  for (
    const edit of [
      { complete: false },
      { recent: false },
      { inventory_empty: false },
      { run: null },
      { observed: "2026-10-08T02:00:00Z" },
    ]
  ) {
    check(
      !await proveEmptyPP(db, w, prior, {
        ...result,
        origin: { ...origin, ...edit },
      }, day),
    );
  }
  for (
    const edit of [{ ok: false }, { changed_rows: 1 }, {
      acknowledged_revision: "1",
    }, { more: true }]
  ) {
    check(!await proveEmptyPP(db, w, prior, { ...result, ...edit }, day));
  }
  check(
    !await proveEmptyPP(
      db,
      { ...w, organization_id: "other" },
      prior,
      result,
      day,
    ),
  );
  check(
    commits === 0 && await proveEmptyPP(db, w, prior, result, day) &&
      Number(commits) === 1,
  );
});

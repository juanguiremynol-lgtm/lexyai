import { persistEstados, planEstados } from "./samaiEstadosDelta.ts";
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
    result.ok && result.inserted_count === 0 && inserts === 1 && commits === 1,
  );
  prior.value.signature = "x/1";
  await rejection("BASELINE_CHANGED");
  saved.fecha_fijacion = null;
  await rejection("CONFLICT");
  check(commits === 1 && inserts === 1);
});

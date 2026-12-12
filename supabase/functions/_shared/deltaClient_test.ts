import { decideDelta, type DeltaPage, readDelta } from "./deltaClient.ts";

const base = "https://synthetic.invalid/";
const key = "synthetic-key";
const radicado = "05001000000020260000000";
const source = "cpnu";
const empty: DeltaPage = {
  ok: true, radicado, source, after: "3", head: "3", next: "3", changes: [],
};
const first = { ...empty, after: null };
const change = { revision: "4", entity: "cpnu_snapshots", ref: "103/34", op: "UPSERT" as const };
const page: DeltaPage = { ...empty, head: "8", next: "4", changes: [change] };

function eq(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("Unexpected value " + JSON.stringify(actual));
  }
}
async function rejects(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("DELTA_") && !e.message.includes(key)) return;
    throw e;
  }
  throw new Error("Expected safe rejection");
}
async function mock(reply: () => Response, body: (requests: Request[]) => Promise<void>) {
  const saved = globalThis.fetch;
  const requests: Request[] = [];
  try {
    globalThis.fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(reply());
    };
    await body(requests);
  } finally {
    globalThis.fetch = saved;
  }
}

Deno.test("cold start requests only the head and cannot certify coverage", async () => {
  await mock(() => Response.json(first), async (requests) => {
    const result = await readDelta(base, key, radicado, source, null);
    eq(requests.length, 1);
    eq(requests[0].method, "GET");
    eq(requests[0].url, base + "v1/cambios/" + radicado + "?source=cpnu&limit=30");
    eq(requests[0].headers.get("X-API-Key"), key);
    eq(requests[0].redirect, "error");
    eq(requests[0].signal.aborted, false);
    eq(result, first);
    eq(decideDelta(result, true, true), "INITIAL");
    eq(decideDelta(result, false, false), "INITIAL");
  });
});

Deno.test("equal head requires the original receipt and today's complete observation", async () => {
  await mock(() => Response.json(empty), async (requests) => {
    const result = await readDelta(base, key, radicado, source, "3");
    eq(requests.length, 1);
    eq(requests[0].url, base + "v1/cambios/" + radicado + "?source=cpnu&after=3&limit=30");
    eq(decideDelta(result, true, true), "SIN_CAMBIOS");
    eq(decideDelta(result, false, true), "INCOMPLETE");
    eq(decideDelta(result, true, false), "INCOMPLETE");
    eq(decideDelta(result, false, false), "INCOMPLETE");
    eq(decideDelta(null, true, true), "INCOMPLETE");
  });
});

Deno.test("page is bounded and stops exactly at its last revision", async () => {
  await mock(() => Response.json({ ...page, extra: "discard" }), async (requests) => {
    const result = await readDelta(base, key, radicado, source, "3", 1);
    eq(requests.length, 1);
    eq(requests[0].url, base + "v1/cambios/" + radicado + "?source=cpnu&after=3&limit=1");
    eq(result, page);
    eq(decideDelta(result, true, true), "CHANGES");
    eq(decideDelta(result, false, false), "CHANGES");
  });
});

Deno.test("preserves big revisions and distinct review events for one reference", async () => {
  const after = "9007199254740992";
  const head = "9007199254740995";
  for (const [channel, entity] of [
    ["samai", "samai_actuaciones"], ["samai_estados", "samai_estados_actuaciones"],
    ["publicaciones", "pp_actuaciones"], ["cpnu", "cpnu_snapshots"],
  ]) {
    const changes = ["UPSERT", "DEL", "GAP"].map((op, n) => ({
      ...change, entity, revision: String(BigInt(after) + BigInt(n + 1)), op,
    }));
    const expected = { ...empty, source: channel, after, head, next: head, changes };
    await mock(() => Response.json(expected), async () => {
      const result = await readDelta(base, key, radicado, channel, after);
      eq(result, expected);
      eq(decideDelta(result, true, true), "CHANGES");
    });
  }
  for (const op of ["DEL", "GAP"] as const) {
    eq(decideDelta({ ...page, changes: [{ ...change, op }] }, true, true), "CHANGES");
  }
});

Deno.test("invalid source, envelope, revision, regression, gap or duplicate never advances", async () => {
  const invalid: unknown[] = [
    null, false, [], {}, { ...page, ok: false }, { ...page, radicado: "0".repeat(23) },
    { ...page, source: "samai" }, { ...page, after: "2" }, { ...page, after: 3 },
    { ...page, head: "3" }, { ...page, head: "08" }, { ...page, head: 8 },
    { ...page, next: "8" }, { ...page, next: "04" }, { ...page, next: 4 },
    { ...empty, next: "2", head: "2" }, { ...empty, head: "4" },
    { ...page, changes: [change, change], next: "5" },
    { ...page, changes: [change, { ...change, revision: "6" }], next: "6" },
    { ...page, changes: [{ ...change, revision: "3" }], next: "3" },
    ...[4, -1, "04", "4.0", "4e0", "+4", " 4", "5", null].map((revision) =>
      ({ ...page, changes: [{ ...change, revision }] })),
    ...[{ entity: "samai_actuaciones" }, { ref: "" }, { ref: "a\nb" }, { op: "DROP" },
      { ref: 13 }, { op: null }].map((fields) => ({ ...page, changes: [{ ...change, ...fields }] })),
  ];
  for (const value of invalid) {
    await mock(() => Response.json(value), async () => {
      await rejects(() => readDelta(base, key, radicado, source, "3"));
    });
  }
  for (const value of [{ ...first, next: "2" }, { ...first, changes: [change] }]) {
    await mock(() => Response.json(value), async () => {
      await rejects(() => readDelta(base, key, radicado, source, null));
    });
  }
  await mock(() => Response.json({ ...page, next: "5", changes: [change, { ...change, revision: "5" }] }),
    async () => await rejects(() => readDelta(base, key, radicado, source, "3", 1)));
  eq(decideDelta({ ...empty, head: "44" }, true, true), "INCOMPLETE");
});

Deno.test("invalid parameters fail before issuing a request", async () => {
  await mock(() => Response.json(empty), async (requests) => {
    for (const after of ["", "01", "-1", "1.1", "3e3", " 3"]) {
      await rejects(() => readDelta(base, key, radicado, source, after));
    }
    for (const limit of [-1, 0, NaN, 1.2]) {
      await rejects(() => readDelta(base, key, radicado, source, "3", limit));
    }
    await rejects(() => readDelta(base, key, radicado.slice(1), source, "3"));
    await rejects(() => readDelta(base, key, radicado, "unknown", "3"));
    await rejects(() => readDelta(base, "", radicado, source, "3"));
    await rejects(() => readDelta("http://external.invalid", key, radicado, source, "3"));
    await rejects(() => readDelta("https://bad.invalid/?q=1", key, radicado, source, "3"));
    eq(requests.length, 0);
  });
});

Deno.test("HTTP, network, redirects, bad JSON and oversized bodies fail closed", async () => {
  for (const reply of [
    () => { throw new Error(key); },
    () => new Response(key, { status: 503 }),
    () => new Response(key, { status: 401 }),
    () => Response.redirect("https://other.invalid/"),
    () => new Response("not json"),
    () => Response.json(empty, { status: 206 }),
    () => Response.json(empty, { headers: { "Content-Length": "3000000" } }),
    () => Response.json({ ...empty, extra: "x".repeat(1024 * 1024) }),
  ]) {
    await mock(reply, async (requests) => {
      await rejects(() => readDelta(base, key, radicado, source, "3"));
      eq(requests.length, 1);
    });
  }
});

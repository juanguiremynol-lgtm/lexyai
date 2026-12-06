import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { PGlite } from "npm:@electric-sql/pglite@0.6.1";

const immutability = new URL(
  "../../migrations/20260221192905_fbba73f8-4c0b-4ca9-a2b2-01e25bebe145.sql",
  import.meta.url,
);

for (const [action, query] of Object.entries({
  UPDATE: "UPDATE public.document_signature_events SET event_type = 'fixture attempted update' WHERE id = 1",
  DELETE: "DELETE FROM public.document_signature_events WHERE id = 1",
})) {
  Deno.test(`signature audit rejects ${action} in isolated PostgreSQL`, async () => {
    const db = new PGlite();
    try {
      await db.exec("CREATE TABLE public.document_signature_events (id integer PRIMARY KEY, event_type text NOT NULL)");
      await db.exec(await Deno.readTextFile(immutability));
      await db.exec("INSERT INTO public.document_signature_events VALUES (1, 'fixture append')");
      await assertRejects(() => db.exec(query), Error, `append-only; ${action} is not permitted`);
      const result = await db.query("SELECT id, event_type FROM public.document_signature_events ORDER BY id");
      assertEquals(result.rows, [{ id: 1, event_type: "fixture append" }]);
    } finally {
      await db.close();
    }
  });
}

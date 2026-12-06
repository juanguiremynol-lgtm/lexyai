import { strict as assert } from 'node:assert';

Deno.test('estado worker rejects unauthenticated invocation before creating a service-role client', async () => {
  type Handler = (req: Request) => Promise<Response>;
  const registered: { handler?: Handler } = {};
  const serve = Deno.serve;
  (Deno as any).serve = (fn: Handler) => { registered.handler = fn; };
  try {
    await import('../process-estado-attachments-queue/index.ts');
    assert.ok(registered.handler);
    const response = await registered.handler(new Request('https://example.invalid/worker', { method: 'POST' }));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
  } finally {
    (Deno as any).serve = serve;
  }
});

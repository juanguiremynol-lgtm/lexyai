// Import the handler without opening a socket. All provider traffic is mocked.
import { certifiedStoredPPHistory } from '../_shared/storedPublicationRead.ts';

const originalServe = Deno.serve;
(Deno as unknown as {serve: unknown}).serve = () => ({ finished: Promise.resolve() });
const { tryProcesarFallback, fetchPublicaciones, readStoredDailyPublicaciones, followAdmittedRun } = await import('./index.ts');
(Deno as unknown as {serve: unknown}).serve = originalServe;

const id = '21e9c43b-f2fd-4bb3-9247-01169937cad8';
const trace = 'ce4e7809-70f7-4c13-b373-7cb6f0082e0c';
const headers = {'Content-Type':'application/json'};
function response(value: unknown, status = 200) {return new Response(JSON.stringify(value), {status, headers});}
function check(value: unknown, message: string) {if (!value) throw new Error(message);}
async function withMock(mock: typeof fetch, run: () => Promise<void>) {
  const previous = globalThis.fetch;
  globalThis.fetch = mock;
  try {await run();} finally {globalThis.fetch = previous;}
}
Deno.test('202 admission remains pending with IDs and one bounded status read', async () => {
  const calls: string[] = [];
  await withMock(async (input) => {
    calls.push(String(input));
    return calls.length === 1
      ? response({backend_run_id:id,trazabilidad_id:trace,estado:'ADMITIDA',consulta_completa:false},202)
      : response({backend_run_id:id,trazabilidad_id:trace,estado:'EN_CURSO',consulta_completa:false});
  }, async () => {
    const result = await tryProcesarFallback('https://pp.invalid','05001400300120250154400',headers);
    check(result?.resultCode === 'NO_DATA' && result.readIncomplete === true, 'admission was not pending');
    check(result?.procesarAck?.body?.backend_run_id === id && result?.procesarAck?.body?.trazabilidad_id === trace, 'IDs lost');
    check(calls.length === 2 && calls[1].endsWith(`/runs/${id}`), 'poll must be bounded');
  });
});
Deno.test('HTTP 409 remains an error, not PROCESSING_TRIGGERED', async () => {
  await withMock(async () => response({detail:'alcance incompatible'},409), async () => {
    const result = await tryProcesarFallback('https://pp.invalid','05001400300120250154400',headers);
    check(result?.ok === false && result.httpStatus === 409 && result.error?.includes('alcance incompatible'), '409 was hidden');
  });
});
Deno.test('completed job requires corresponding readable history', async () => {
  const body = {backend_run_id:id,trazabilidad_id:trace,estado:'COMPLETA',consulta_completa:true};
  const history = {radicado:'05001400300120250154400',backend_run_id:id,consulta_completa:true,run_status:'SUCCESS_EMPTY',actuaciones:[],
    busqueda:{fuente:'db',procesado:true,ultima_sync:new Date().toISOString()}};
  await withMock(async (input) => String(input).includes('/historico/') ? response(history) : response(body,202), async () => {
    const result = await tryProcesarFallback('https://pp.invalid','05001400300120250154400',headers);
    check(result?.durableCompleted === true && result.resultCode === 'SUCCESS', 'completed history was not read');
  });
  await withMock(async (input) => String(input).includes('/historico/') ? response({...history,backend_run_id:'other'}) : response(body,202), async () => {
    const result = await tryProcesarFallback('https://pp.invalid','05001400300120250154400',headers);
    check(result?.durableCompleted !== true && result?.readIncomplete === true, 'mismatched history was certified');
  });
});
Deno.test('admission timeout is error, never an invented accepted job', async () => {
  await withMock(async () => {throw new DOMException('timeout','AbortError');}, async () => {
    const result = await tryProcesarFallback('https://pp.invalid','05001400300120250154400',headers);
    check(result?.ok === false && result.error?.startsWith('PP_ADMISSION_TIMEOUT'), 'timeout was treated as accepted');
  });
});

Deno.test('historical empty never hides a rejected admission', async () => {
  const seen: string[] = [];
  await withMock(async (input) => {
    seen.push(String(input));
    return String(input).includes('/historico/')
      ? response({actuaciones:[],busqueda:{fuente:'db',procesado:false},consulta_completa:false})
      : response({detail:'alcance incompatible'},409);
  }, async () => {
    const result = await fetchPublicaciones('05001400300120250154400','https://pp.invalid','test', {allow:true});
    check(result.ok === false && result.httpStatus === 409 && result.error?.includes('alcance incompatible'), 'old empty hid rejection');
    check(seen.length === 2, 'unexpected request count');
  });
});
Deno.test('cached historical records are retained but do not turn pending into success', async () => {
  await withMock(async (input) => {
    if (String(input).includes('/historico/')) return response({actuaciones:[{descripcion:'estado',estado:{article_id:'1',titulo_original:'Estado 1',fecha_publicacion:'2026-10-28'}}],busqueda:{fuente:'db',procesado:true,ultima_sync:'2026-01-01T00:00:00Z'},consulta_completa:false});
    if (String(input).includes('/runs/')) return response({backend_run_id:id,trazabilidad_id:trace,estado:'EN_CURSO',consulta_completa:false});
    return response({backend_run_id:id,trazabilidad_id:trace,estado:'ADMITIDA',consulta_completa:false},202);
  }, async () => {
    const result = await fetchPublicaciones('05001400300120250154400','https://pp.invalid','test', {allow:true});
    check(result.readIncomplete === true && result.procesarAck?.body?.backend_run_id === id, 'pending ticket not preserved');
    check(result.publicaciones.length > 0, 'cached inventory was dropped');
  });
});

Deno.test('fresh-looking cached data without a durable certificate is pending', async () => {
  await withMock(async () => response({radicado:'05001400300120250154400',actuaciones:[{descripcion:'estado',estado:{article_id:'1',titulo_original:'Estado 1',fecha_publicacion:'2026-10-28'}}],run_status:'SUCCESS_WITH_DATA',busqueda:{fuente:'db',procesado:true,ultima_sync:new Date().toISOString()}}), async () => {
    const result = await fetchPublicaciones('05001400300120250154400','https://pp.invalid','test',{allow:false});
    check(result.publicaciones.length > 0 && result.readIncomplete === true, 'uncertified historical result treated as completed');
  });
});

Deno.test('an enrolled native daily plan owns the extraction even when the reader shows an older run', async () => {
  const radicado = '05001400300120250154400';
  const now = Date.now() - 5 * 3600_000;
  const day = new Date(now).toISOString().slice(0, 10);
  const floor = new Date(now - 14 * 86400_000).toISOString().slice(0, 10);
  const calls: string[] = [];
  const current = {radicado, backend_run_id: id, tipo_cobertura: 'RECIENTE', estado: 'EN_CURSO', consulta_completa: false,
    checkpoint: {desde: floor, hasta: day}};
  await withMock(async (input, init) => {
    calls.push(String(input));
    check(init?.method !== 'POST', 'a native plan must not launch a second extraction');
    if (String(input).endsWith(`/runs/${id}`)) return response(current);
    return response({radicado, backend_run_id:'older', actuaciones:[], consulta_completa:false,
      plan_diario:{dia_bogota:day, publica: current}});
  }, async () => {
    const result = await fetchPublicaciones(radicado, 'https://pp.invalid', 'test', {allow:true});
    check(result.nativeDailyRunId === id && result.readIncomplete && !result.procesarAck, 'known plan was not followed');
    check(calls.length === 2 && calls[1].endsWith(`/runs/${id}`), 'wrong receipt read');
  });
});

Deno.test('a matching completed native empty window is consumed without an extra request', async () => {
  const radicado = '05001400300120250154400';
  const now = Date.now() - 5 * 3600_000;
  const day = new Date(now).toISOString().slice(0, 10);
  const floor = new Date(now - 14 * 86400_000).toISOString().slice(0, 10);
  const current = {radicado, backend_run_id:id, tipo_cobertura:'RECIENTE', estado:'COMPLETA', consulta_completa:true,
    checkpoint:{desde:floor,hasta:day}};
  let calls = 0;
  await withMock(async () => {
    calls++;
    return response({...current, run_status:'SUCCESS_EMPTY', persistencia_completa:true, actuaciones:[],
      plan_diario:{dia_bogota:day, publica:current}});
  }, async () => {
    const result = await fetchPublicaciones(radicado, 'https://pp.invalid', 'test', {allow:true});
    check(calls === 1 && result.durableCompleted === true && result.nativeDailyRunId === id, 'daily empty receipt was fetched twice');
  });
});

Deno.test('closed app tickets follow the native daily certificate before their old run', async () => {
  const radicado = '05001400300120250154400';
  const observed = new Date();
  const bogota = observed.getTime() - 5 * 3600_000;
  const day = new Date(bogota).toISOString().slice(0, 10);
  const floor = new Date(bogota - 14 * 86400_000).toISOString().slice(0, 10);
  const old = '2820bee0-d289-4743-ba20-91e9589b4ec9';
  const current = {radicado, backend_run_id:id, tipo_cobertura:'RECIENTE', estado:'COMPLETA', consulta_completa:true,
    checkpoint:{desde:floor,hasta:day}, persistencia_completa:true};
  const base = 'https://pp.invalid';
  const history = `${base}/historico/${radicado}`;
  for (const run of [current, {...current, estado:'PARCIAL', consulta_completa:false, motivo_parcial:'PORTAL_HTTP_504'}]) {
    const calls: string[] = [];
    await withMock(async (input, init) => {
      const url = String(input);
      calls.push(url);
      check(init?.method === 'GET', 'terminal reconciliation must be read-only');
      if (url === history) return response({radicado, backend_run_id:old, consulta_completa:false, actuaciones:[],
        plan_diario:{dia_bogota:day, publica:run}});
      if (url === `${base}/runs/${id}`) return response(run);
      if (url === `${history}?backend_run_id=${id}`) return response({...current, run_status:'SUCCESS_EMPTY', actuaciones:[],
        ventana_solicitada:current.checkpoint, intento_observado_en:observed.toISOString()});
      throw new Error(`unexpected provider request ${url}`);
    }, async () => {
      const stored = await readStoredDailyPublicaciones(radicado, base, 'test', day, old);
      const certificate = certifiedStoredPPHistory(stored, radicado, day);
      const expected = run.consulta_completa ? [history, `${base}/runs/${id}`, `${history}?backend_run_id=${id}`]
        : [history, `${base}/runs/${id}`];
      check(stored.nativeDailyRunId === id, 'the old run displaced the native daily run');
      check(JSON.stringify(calls) === JSON.stringify(expected), `unexpected provider requests ${calls}`);
      if (run.consulta_completa) check(certificate?.backend_run_id === id, 'exact persisted daily certificate missing');
      else check(!certificate && stored.error === 'PP_RUN_PARCIAL: PORTAL_HTTP_504', 'partial daily run lost its verdict');
    });
  }
});

Deno.test('a closed legacy ticket remains readable when the provider has no native daily plan', async () => {
  const radicado = '05001400300120250154400';
  const day = new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10);
  const calls: string[] = [];
  await withMock(async (input, init) => {
    const url = String(input);
    calls.push(url);
    check(init?.method === 'GET', 'legacy reconciliation must be read-only');
    return url.endsWith(`/runs/${id}`)
      ? response({radicado, backend_run_id:id, estado:'PARCIAL', consulta_completa:false, motivo_parcial:'PORTAL_HTTP_504'})
      : response({radicado, actuaciones:[], consulta_completa:false});
  }, async () => {
    const stored = await readStoredDailyPublicaciones(radicado, 'https://pp.invalid', 'test', day, id);
    check(calls.length === 2 && calls[1].endsWith(`/runs/${id}`), 'the old run could not be recovered');
    check(!certifiedStoredPPHistory(stored, radicado, day), 'the old partial run certified coverage');
  });
});


Deno.test('admission and scheduled polling consume the same child of a partial historical run', async () => {
  const radicado = '05001400300120250154400';
  const base = 'https://pp.invalid';
  const childId = 'efe9829c-030b-43b0-be66-38b420d2490e';
  const observed = new Date();
  const day = new Date(+observed - 5 * 3600_000).toISOString().slice(0, 10);
  const desde = new Date(Date.parse(day) - 14 * 86400_000).toISOString().slice(0, 10);
  const checkpoint = { desde, hasta: day };
  const positive = { descripcion: 'Providencia', estado: { article_id: '123', fecha_publicacion: day },
    documento_atribucion: { radicado, paginas_fuente: [1] } };
  const child = { backend_run_id: childId, radicado, tipo_cobertura: 'RECIENTE',
    checkpoint, persistencia_completa: true, intento_observado_en: observed.toISOString(),
    eventos_detectados: 1, estado: 'PARCIAL', consulta_completa: false };
  const outer = { backend_run_id: id, radicado, estado: 'PARCIAL', consulta_completa: false,
    motivo_parcial: 'EXTRACCION_DOCUMENTO_NO_VERIFICADA', eventos_detectados: 0 };
  for (const complete of [true, false]) {
    const daily = complete ? { ...child, estado: 'COMPLETA', consulta_completa: true, alcance_efectivo_acreditado: true } : child;
    const status = { ...outer, consulta_diaria: daily };
    const actuaciones = complete ? [positive] : [positive, { ...positive, estado: { article_id: '456', fecha_publicacion: '2020-01-01' } },
      { ...positive, paquete: { radicado: '05001400300120250154401' } }];
    const history = { ...daily, ventana_solicitada: checkpoint,
      run_status: complete ? 'SUCCESS_WITH_DATA' : 'LECTURA_PARCIAL', actuaciones };
    for (const immediate of [true, false]) {
      const calls: string[] = [];
      await withMock(async (input, init) => {
        const url = String(input);
        calls.push((init?.method ?? 'GET') + ' ' + url);
        if (url === base + '/procesar-radicado') return response({ backend_run_id: id, estado: 'ADMITIDA', consulta_completa: false }, 202);
        if (url === base + '/runs/' + id) return response(status);
        if (url === base + '/historico/' + radicado + '?backend_run_id=' + childId) return response(history);
        throw new Error('Unexpected provider request ' + url);
      }, async () => {
        const result = immediate
          ? await tryProcesarFallback(base, radicado, headers)
          : await followAdmittedRun(radicado, base, 'test', id);
        check(result?.ok && result.publicaciones.length === 1, 'one attributable row must survive');
        check(result?.durableCompleted === complete, 'wrong completeness');
        check((result?.historicoRead?.body as any)?.backend_run_id === childId && result?.runStatusRead?.run_id === id,
          'status and source receipt identities lost');
        if (!complete) check(result?.readIncomplete && result.persistedPartial?.backendRunId === childId && result.persistedPartial.accepted === 1 &&
          JSON.stringify(result.persistedPartial.rejected) === '[1,2]', 'out-of-scope rows accepted');
        const expected = [...(immediate ? ['POST ' + base + '/procesar-radicado'] : []),
          'GET ' + base + '/runs/' + id, 'GET ' + base + '/historico/' + radicado + '?backend_run_id=' + childId];
        check(JSON.stringify(calls) === JSON.stringify(expected), 'wrong request count or identity');
      });
    }
  }

  for (const status of [
    { ...outer, backend_run_id: childId, consulta_diaria: child },
    { ...outer, consulta_diaria: { ...child, backend_run_id: id } },
    { ...outer, radicado: '05001400300120250154401', consulta_diaria: child },
    { ...outer, consulta_diaria: { ...child, eventos_detectados: 0 } },
    { ...outer, consulta_diaria: { ...child, checkpoint: { desde, hasta: desde } } },
    { ...outer, consulta_diaria: { ...child, persistencia_completa: false } },
  ]) {
    const calls: string[] = [];
    await withMock(async input => { calls.push(String(input)); return response(status); }, async () => {
      const r = await followAdmittedRun(radicado, base, 'test', id);
      check(!r.ok && calls.length === 1 && !r.publicaciones.length, 'unbound child permitted history read');
    });
  }
  for (const history of [
    { ...child, ventana_solicitada: { desde: day, hasta: day }, actuaciones: [positive] },
    { ...child, ventana_solicitada: checkpoint, intento_observado_en: '2000-01-01T12:00:00Z', actuaciones: [positive] },
    { ...child, ventana_solicitada: checkpoint, actuaciones: [], estados_sin_documento: [{ fecha: day }] },
  ]) {
    await withMock(async input => response(String(input).includes('/runs/') ? { ...outer, consulta_diaria: child } : history), async () => {
      const r = await followAdmittedRun(radicado, base, 'test', id);
      check(!r.durableCompleted && !r.persistedPartial && !r.publicaciones.length && r.resultCode !== 'PROVIDER_NO_DOCUMENT',
        'an unrelated or empty partial receipt produced evidence');
    });
  }
});

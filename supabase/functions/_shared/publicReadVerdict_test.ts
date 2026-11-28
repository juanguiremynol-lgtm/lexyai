import { publicReadVerdict } from "./publicReadVerdict.ts";
function assertEquals(a: unknown, b: unknown) { if (a !== b) throw new Error(`${a} !== ${b}`); }
function assert(value: unknown, message = "assertion failed") { if (!value) throw new Error(message); }
Deno.test("deferred, stale, partial and initiated reads cannot become successes", () => {
  for (const code of ["PENDING_UPSTREAM","STALE_SNAPSHOT","PARTIAL","SCRAPING_INITIATED","CONTRACT_MISMATCH"]) {
    const result = publicReadVerdict(true, { ok: true, result_code: code });
    assert(!result.success && result.retryable, code);
  }
  assert(!publicReadVerdict(true, {ok:true,cpnu_buscar_deferred:true}).success);
  assert(!publicReadVerdict(true, {ok:true,snapshot_stale:true}).success);
  assert(!publicReadVerdict(true, {ok:true,status:"not_applicable"}).success);
});
Deno.test("a successful-looking response cannot override source incompleteness or an error", () => {
  for (const extra of [
    {source_complete:false}, {error_code:'PROVIDER_UNRESOLVED'},
    {error:'PORTAL_TIMEOUT'}, {errors:[{code:'PERSIST_FAILED'}]}, {errors:['PERSIST_FAILED']},
    {status:'ERROR'}, {run_status:'FAILED'}, {status:'SKIPPED'},
  ]) {
    const verdict = publicReadVerdict(true, {ok:true,result_code:'SUCCESS_WITH_DATA',...extra});
    assert(!verdict.success, JSON.stringify(extra));
  }
  assertEquals(publicReadVerdict(true,{ok:true,result_code:'SUCCESS_EMPTY',error_code:'PROVIDER_UNRESOLVED'}).code,'PROVIDER_UNRESOLVED');
  assertEquals(publicReadVerdict(true,{ok:true,result_code:'SUCCESS_WITH_DATA',status:'ERROR'}).code,'ERROR');
  assertEquals(publicReadVerdict(true,{ok:true,result_code:'SUCCESS_WITH_DATA',source_complete:false}).code,'SOURCE_INCOMPLETE');
});
Deno.test("known source absence/access is not blindly retried or reclassified", () => {
  for (const status of [401,403,404]) {
    const result = publicReadVerdict(false, {ok:false}, status);
    assert(!result.success && !result.retryable);
  }
  assert(publicReadVerdict(false, {ok:false}, 429).retryable);
  assert(publicReadVerdict(false, {ok:false}, 503).retryable);
});
Deno.test("completed empty read and pending attachments are independent", () => {
  assert(publicReadVerdict(true,{ok:true,result_code:"SUCCESS_EMPTY"}).success);
  assert(publicReadVerdict(true,{ok:true,result_code:"SUCCESS_WITH_DATA",documentos_pendientes:6}).success);
});
Deno.test("explicit partial flag overrides successful HTTP and row accounting", () => {
  const partial = publicReadVerdict(true, {ok: true, partial: true, source_complete: true,
    result_code: 'SUCCESS_WITH_DATA'});
  assertEquals(partial.success, false);
  assertEquals(partial.retryable, true);
  assertEquals(partial.code, 'PARTIAL_SOURCE');
  assertEquals(publicReadVerdict(true, {ok: true, partial: false, result_code: 'SUCCESS_EMPTY'}).success, true);
});
Deno.test("SAMAI SUCCESS_EMPTY with legacy NO_DATA is a completed read", () => {
  const real = { ok: true, result_code: "SUCCESS_EMPTY", status: "NO_DATA", errors: [],
    samai_estados_summary: { called: true, http_status: 200, status: "EMPTY", raw_count: 0 } };
  const v = publicReadVerdict(true, real);
  assertEquals(v.success, true); assertEquals(v.retryable, false);
  for (const extra of [{ consulta_completa: false }, { stale: true }, { snapshot_stale: true }, { run_status: "PENDING" }]) {
    assertEquals(publicReadVerdict(true, { ...real, ...extra }).success, false);
  }
  assertEquals(publicReadVerdict(true, { ok: true, status: "NO_DATA" }).success, false);
});

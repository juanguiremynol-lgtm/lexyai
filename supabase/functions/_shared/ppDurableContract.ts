import { hasUnaccreditedAssociationFlag, parseDate, plausibleCivilDate } from './ppDateRoles.ts';
import { isPPArchivePacket, ppArchivePacket } from './ppArchivePacket.ts';

/** Semantics of the PP durable admission/status contract. Never infer success
 * from HTTP 202 or from a returned identifier alone. */
export type DurableVerdict =
  | { kind: 'pending'; runId: string; traceId: string | null; reason: string }
  | { kind: 'complete'; runId: string; traceId: string | null }
  | { kind: 'error'; runId: string | null; traceId: string | null; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function durableVerdict(httpStatus: number, value: unknown, expectedRunId?: string): DurableVerdict {
  const b = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const runId = typeof b.backend_run_id === 'string' && UUID.test(b.backend_run_id) ? b.backend_run_id : null;
  const traceId = typeof b.trazabilidad_id === 'string' ? b.trazabilidad_id : null;
  if (httpStatus < 200 || httpStatus >= 300) {
    const detail = typeof b.detail === 'string' ? `: ${b.detail.slice(0, 200)}` : '';
    return { kind: 'error', runId, traceId, reason: `HTTP ${httpStatus}${detail}` };
  }
  if (!runId || (expectedRunId && runId !== expectedRunId)) {
    return { kind: 'error', runId, traceId, reason: 'PP_RUN_ID_INVALID_OR_MISMATCH' };
  }
  const state = b.estado;
  if (state === 'ADMITIDA' || state === 'EN_CURSO') {
    if (b.consulta_completa === true) return { kind: 'error', runId, traceId, reason: 'PP_RUN_CONTRADICTORY_STATUS' };
    return { kind: 'pending', runId, traceId, reason: 'PP_RUN_PENDING' };
  }
  if (state === 'COMPLETA' && b.consulta_completa === true) return { kind: 'complete', runId, traceId };
  if (state === 'PARCIAL' || state === 'FALLIDA') {
    const cause = typeof b.motivo_parcial === 'string' ? b.motivo_parcial.slice(0, 200) : 'SIN_CAUSA';
    return { kind: 'error', runId, traceId, reason: `PP_RUN_${state}: ${cause}` };
  }
  return { kind: 'error', runId, traceId, reason: 'PP_RUN_INVALID_STATUS' };
}

/** A completed ticket only certifies this matching persisted reader result. */
export function matchingCompletedHistory(runId: string, data: unknown, radicado?: string): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const b = data as Record<string, unknown>;
  return (!radicado || b.radicado === radicado) && b.backend_run_id === runId && b.consulta_completa === true &&
    /^(SUCCESS_EMPTY|SUCCESS_WITH_DATA)$/.test(String(b.run_status ?? '')) &&
    b.persistencia_completa !== false;
}

/** A native current-day plan already owns the recent extraction. Follow its
 * run even if pending/partial or a different run is at the top of the feed. */
export function dailyPublicRunFromHistory(history: unknown, radicado: string, now = Date.now()): string | null {
  const body = history as { radicado?: unknown; plan_diario?: { dia_bogota?: unknown; publica?: Record<string, any> } } | null;
  const plan = body?.plan_diario;
  const run = plan?.publica;
  const day = new Date(now - 5 * 3600_000).toISOString().slice(0, 10);
  const floor = new Date(Date.parse(day + 'T00:00:00Z') - 14 * 86400_000).toISOString().slice(0, 10);
  const from = run?.checkpoint?.desde;
  if (body?.radicado !== radicado || plan?.dia_bogota !== day || run?.radicado !== radicado || run.tipo_cobertura !== 'RECIENTE' ||
      run.checkpoint?.hasta !== day || typeof from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(from) || from > floor ||
      !['ADMITIDA', 'EN_CURSO', 'COMPLETA', 'PARCIAL', 'FALLIDA'].includes(run.estado) ||
      typeof run.backend_run_id !== 'string' || !UUID.test(run.backend_run_id)) return null;
  return run.backend_run_id;
}

function currentDailyReference(data: unknown, radicado: string, now: number) {
  if (!data || typeof data !== 'object') return null;
  const parent = data as Record<string, any>;
  const daily = parent.consulta_diaria;
  if (parent.radicado !== radicado || daily?.radicado !== radicado || daily.tipo_cobertura !== 'RECIENTE' ||
      typeof daily.backend_run_id !== 'string' || !UUID.test(daily.backend_run_id) ||
      daily.backend_run_id === parent.backend_run_id) return null;
  const day = new Date(now - 5 * 3600_000).toISOString().slice(0, 10);
  const floor = new Date(Date.parse(day + 'T00:00:00Z') - 14 * 86400_000).toISOString().slice(0, 10);
  const from = daily.checkpoint?.desde;
  return daily.checkpoint?.hasta === day && typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from) &&
    plausibleCivilDate(from) === from && from <= floor ? daily : null;
}

/** An implicit historical caller may consume a separately certified daily
 * window. This never completes or erases the historical caller's own range. */
export function completedDailyReference(data: unknown, radicado: string, now = Date.now()): Record<string, unknown> | null {
  const daily = currentDailyReference(data, radicado, now);
  return daily?.alcance_efectivo_acreditado === true && durableVerdict(200, daily, daily.backend_run_id).kind === 'complete'
    ? daily : null;
}

type PartialDailyRead = { backend_run_id: string; desde: string; hasta: string; observed: number };

export function partialDailyReference(data: unknown, radicado: string, now = Date.now()): PartialDailyRead | null {
  const daily = currentDailyReference(data, radicado, now);
  if (!daily || daily.persistencia_completa !== true || !mayReadPartialHistory(daily, radicado, daily.backend_run_id)) return null;
  const observed = Date.parse(daily.intento_observado_en);
  if (new Date(observed - 5 * 3600_000).toISOString().slice(0, 10) !== daily.checkpoint.hasta) return null;
  return { backend_run_id: daily.backend_run_id, desde: daily.checkpoint.desde, hasta: daily.checkpoint.hasta, observed };
}

/** Partial source coverage may still deliver already persisted positive rows.
 * This permits a stored GET, never certifies coverage or starts a new scrape. */
export function mayReadPartialHistory(data: unknown, radicado: string, runId: string): boolean {
  if (!data || typeof data !== 'object' || !UUID.test(runId) || !/^\d{23}$/.test(radicado)) return false;
  const b = data as Record<string, unknown>;
  const observed = Date.parse(String(b.intento_observado_en ?? ''));
  return b.backend_run_id === runId && b.radicado === radicado && b.consulta_completa === false &&
    (b.estado === 'PARCIAL' || b.estado === 'ADMITIDA') && Number.isFinite(observed) && observed <= Date.now() + 60_000 &&
    (Number(b.backend_new_events ?? 0) > 0 || Number(b.eventos_detectados ?? 0) > 0);
}

/** Identity and persistence are mandatory even when no completeness is claimed.
 * Return the accepted native rows plus explicit rejected indices; the original
 * reader body stays in the trace. Historical rows retain their own dates. */
export function matchingPartialHistory(data: unknown, radicado: string, runId: string, daily: PartialDailyRead | null = null) {
  if (!data || typeof data !== 'object') return null;
  const b = data as Record<string, any>;
  if (b.backend_run_id !== runId || b.radicado !== radicado || b.consulta_completa !== false ||
      b.persistencia_completa !== true || !Number.isFinite(Date.parse(String(b.intento_observado_en ?? '')))) return null;
  if (daily && (b.tipo_cobertura !== 'RECIENTE' || b.ventana_solicitada?.desde !== daily.desde ||
      b.ventana_solicitada?.hasta !== daily.hasta || Date.parse(b.intento_observado_en) !== daily.observed)) return null;
  const rows = Array.isArray(b.actuaciones) ? b.actuaciones : Array.isArray(b.publicaciones) ? b.publicaciones : null;
  if (!rows) return null;
  const window = b.ventana_solicitada;
  const rejected: number[] = [];
  const accepted = rows.filter((row: any, i: number) => {
    if (isPPArchivePacket(row)) {
      const packet = ppArchivePacket(row, radicado);
      // A verified printed day scopes a positive document observation only.
      if (packet && plausibleCivilDate(window?.desde) === window?.desde &&
          plausibleCivilDate(window?.hasta) === window?.hasta &&
          packet.printed >= window.desde && packet.printed <= window.hasta) return true;
      rejected.push(i);
      return false;
    }
    const a = row?.documento_atribucion;
    const pages = a?.paginas_fuente ?? a?.paquete?.paginas_caso ?? row?.paquete?.paginas_caso;
    const validPages = (v: unknown): boolean => Array.isArray(v) && v.length > 0 &&
      v.every((x) => typeof x === 'number' ? Number.isInteger(x) && x > 0 :
        Array.isArray(x) && x.length === 2 && x.every((n) => Number.isInteger(n) && n > 0) && x[1] >= x[0]);
    // An attribution warning is never accepted for normal persistence.
    const exactRad = !hasUnaccreditedAssociationFlag(a?.asociacion_no_acreditada) && a?.radicado === radicado && (!a?.paquete?.radicado || a.paquete.radicado === radicado);
    const nativeArticle = /^\d+$/.test(String(row?.estado?.article_id ?? ''));
    const date = row?.estado?.fecha_publicacion_portal || row?.estado?.fecha_publicacion;
    const portalDay = daily && typeof date === 'string' ? plausibleCivilDate(parseDate(date)) : null;
    const inWindow = !daily || (portalDay !== null && portalDay >= daily.desde && portalDay <= daily.hasta);
    const ok = exactRad && nativeArticle && validPages(pages) && inWindow &&
      (!row?.paquete?.radicado || row.paquete.radicado === radicado) &&
      !hasUnaccreditedAssociationFlag(row?.asociacion_no_acreditada);
    if (!ok) rejected.push(i);
    return ok;
  });
  const body: Record<string, unknown> = { ...b, actuaciones: accepted,
    ...(Array.isArray(b.publicaciones) ? { publicaciones: accepted } : {}) };
  return { body,
    accepted: accepted.length, rejected, sourceObservedAt: String(b.intento_observado_en) };
}

/** Delivering partial positives does not keep a terminal extraction alive.
 * Closing follow-up is distinct from completing coverage or the daily job. */
export function terminalDurableRun(data: unknown, radicado: string, runId: string): boolean {
  if (!data || typeof data !== 'object') return false;
  const b=data as Record<string, unknown>;
  return b.backend_run_id===runId && b.radicado===radicado && b.consulta_completa===false &&
    (b.estado==='PARCIAL' || b.estado==='FALLIDA');
}

/** A separately admitted and completed attempt can recover documents without
 * certifying the main daily plan. Only the validated archive packets are read. */
export function storedArchivePartial(history: unknown, radicado: string) {
  if (!history || typeof history !== 'object') return null;
  const body = history as Record<string, any>;
  const attempt = body.ultimo_trabajo;
  const runId = attempt?.backend_run_id;
  if (typeof runId !== 'string' || attempt?.estado !== 'PARCIAL' || attempt?.persistencia_completa !== true ||
      !mayReadPartialHistory(attempt, radicado, runId) || body.backend_run_id !== runId ||
      body.intento_observado_en !== attempt.intento_observado_en ||
      body.ventana_solicitada?.desde !== attempt.checkpoint?.desde ||
      body.ventana_solicitada?.hasta !== attempt.checkpoint?.hasta) return null;
  const rows = Array.isArray(body.actuaciones) ? body.actuaciones : body.publicaciones;
  if (!Array.isArray(rows)) return null;
  const onlyArchive = rows.filter(isPPArchivePacket);
  const partial = matchingPartialHistory({ ...body, actuaciones: onlyArchive, publicaciones: onlyArchive }, radicado, runId);
  return partial?.accepted ? { ...partial, runId, attempt } : null;
}

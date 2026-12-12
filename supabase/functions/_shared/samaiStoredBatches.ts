export const SAMAI_BATCH_SIZE = 10;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SamaiBatchRequest =
  | { run: string; mode: 'prepare'; expected: number }
  | { run: string; mode: 'apply'; page: number }
  | { run: string; mode: 'recover'; observed_day: string; page: number }
  | { run: string; mode: 'finalize'; observed_day: string };

export function parseSamaiBatchRequest(value: unknown): SamaiBatchRequest | null {
  if (!value || typeof value !== 'object') return null;
  const { run, mode, expected, page, observed_day } = value as Record<string, unknown>;
  if (typeof run !== 'string' || !uuid.test(run)) return null;
  if (mode === 'prepare' && typeof expected === 'number' && Number.isInteger(expected) && expected >= 1 && expected <= 500) {
    return { run, mode, expected };
  }
  if (mode === 'apply' && typeof page === 'number' && Number.isInteger(page) && page >= 0 && page < 50) {
    return { run, mode, page };
  }
  if ((mode === 'finalize' || mode === 'recover') && typeof observed_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(observed_day)
      && Number.isFinite(Date.parse(observed_day + 'T00:00:00Z'))
      && new Date(observed_day + 'T00:00:00Z').toISOString().slice(0, 10) === observed_day) {
    if (mode === 'recover') {
      return typeof page === 'number' && Number.isInteger(page) && page >= 0 && page < 50
        ? { run, mode, observed_day, page } : null;
    }
    return { run, mode, observed_day };
  }
  return null;
}

export function samaiBatchPrefix(workItemId: string, run: string) {
  if (!uuid.test(workItemId) || !uuid.test(run)) throw new Error('Invalid stored batch identity');
  return `samai_replay:${workItemId}:${run}:`;
}

export function storedSamaiPages<T>(acts: readonly T[], expected: number) {
  if (acts.length !== expected) return null;
  return Array.from({ length: Math.ceil(expected / SAMAI_BATCH_SIZE) }, (_, page) =>
    acts.slice(page * SAMAI_BATCH_SIZE, (page + 1) * SAMAI_BATCH_SIZE));
}

export function observedTodayInBogota(observed: unknown, now = Date.now()) {
  const value = typeof observed === 'string' ? Date.parse(observed) : NaN;
  const day = (ms: number) => new Date(ms - 5 * 3600_000).toISOString().slice(0, 10);
  return Number.isFinite(value) && value <= now && day(value) === day(now);
}

const ACT_EVIDENCE_FIELDS = [
  'anotacion', 'anotacion_completa', 'detalle', 'descripcion', 'Anotación',
  'Anotacion', 'Docum. a notif.', 'docum_a_notif', 'parte', '_idProceso', 'idProceso',
  'run_type', 'previous_scan_at', 'provider_observed_at',
] as const;

/** The canonical ingest uses normalized attachment descriptors and a small
 * set of supplemental scalar fields. Leave the full source envelope in SAMAI. */
export function compactSamaiBatchAct<T extends Record<string, unknown>>(act: T) {
  const raw = (act.raw_data ?? {}) as Record<string, unknown>;
  const evidence: Record<string, unknown> = {};
  for (const field of ACT_EVIDENCE_FIELDS) {
    if (typeof raw[field] === 'string' || typeof raw[field] === 'number') evidence[field] = raw[field];
  }
  for (const field of ['source_act_id','source_row_version']) {
    if (typeof raw[field] === 'string') evidence[field]=raw[field];
  }
  if (raw.raw_inventory_ref && typeof raw.raw_inventory_ref === 'object') evidence.raw_inventory_ref=raw.raw_inventory_ref;
  return { ...act, raw_data: evidence };
}

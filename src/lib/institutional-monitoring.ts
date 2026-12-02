/** Monitoring read model shared by the matter view and institutional coordinator. */
export interface MonitoringConfiguration {
  monitoring_enabled?: boolean | null;
  scraping_enabled?: boolean | null;
  lifecycle_state?: string | null;
  status?: string | null;
}

interface SourceCheck {
  id?: string | null;
  provider?: string | null;
  state?: string | null;
  error_code?: string | null;
  finished_at?: string | null;
  verified_success?: boolean;
  evidencia_fuente?: { fuente_observada_en?: string | null };
}

export function latestMonitoringEvidence<T extends { provider?: string | null; operation?: string | null;
  status?: string | null; error_code?: string | null }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (row.status === "skipped" || (row.status === "deduplicated" && row.error_code !== "PP_STORED_READ_INCOMPLETE")) {
      return false;
    }
    const key = `${row.provider}:${row.operation}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function institutionalMonitoring(
  item: MonitoringConfiguration,
  configuredProviders: string[] | null,
  checks: SourceCheck[],
) {
  const lifecycle = item.lifecycle_state ?? item.status;
  const enabled = item.monitoring_enabled === true && item.scraping_enabled !== false &&
    (lifecycle == null || lifecycle === "ACTIVE");
  const providers = configuredProviders === null ? null : [...new Set(configuredProviders)].sort();
  const bySource = (providers ?? []).map((provider) => {
    const observed = checks.filter((check) => check.provider === provider && check.id);
    const verified = observed.filter((check) => check.verified_success === true && !check.error_code &&
      check.evidencia_fuente?.fuente_observada_en);
    const dates = observed
      .map((check) => check.evidencia_fuente?.fuente_observada_en ?? check.finished_at ?? "")
      .filter((value) => Number.isFinite(Date.parse(value)));
    dates.sort((first, second) => Date.parse(second) - Date.parse(first));
    const state = observed.length === 0 ? "SIN_COMPROBANTE" : verified.length === observed.length
      ? "VERIFICADA" : "PENDIENTE";
    return {
      proveedor: provider,
      estado: state,
      ultima_consulta: dates[0] ?? null,
      recibos: observed.map((check) => check.id),
      errores: [...new Set(observed.flatMap((check) => check.error_code ? [check.error_code] : []))],
    };
  });
  const completed = bySource.filter((source) => source.estado === "VERIFICADA").length;
  const state = !enabled ? "DESHABILITADA"
    : providers === null ? "CONFIGURACION_PENDIENTE"
    : providers.length === 0 ? "POR_CONFIGURAR"
    : completed === providers.length ? "ACTIVA_VERIFICADA"
    : completed > 0 ? "PARCIAL"
    : "POR_VERIFICAR";
  return {
    estado: state,
    habilitada: enabled,
    fuentes_aplicables: providers,
    por_fuente: bySource,
    proxima_consulta: null,
  };
}

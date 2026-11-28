/** Service-only, transaction-snapshot eligibility across every organization.
 * lifecycle ACTIVE is not permission to scrape a suspended enrollment.
 */
export const ELIGIBILITY_PROVIDERS = ["cpnu", "publicaciones", "samai", "samai_estados"] as const;
export type GlobalProviderEligibility = {
  version: 1; scope: "GLOBAL_RADICADO"; radicado: string; observed_at: string;
  evaluated_work_items: number; providers: Record<typeof ELIGIBILITY_PROVIDERS[number], boolean>;
};
export async function globalProviderEligibility(db: { rpc: (name: string, args: Record<string,string>) => PromiseLike<{data:unknown;error:unknown}> }, radicado: string): Promise<GlobalProviderEligibility> {
  if (!/^\d{23}$/.test(radicado)) throw new Error("PROVIDER_ELIGIBILITY_CASE_INVALID");
  const { data, error } = await db.rpc("gcp_provider_eligibility_snapshot", { p_radicado: radicado });
  if (error) throw new Error("PROVIDER_ELIGIBILITY_UNAVAILABLE");
  const value = data as GlobalProviderEligibility | null;
  if (!value || value.version !== 1 || value.scope !== "GLOBAL_RADICADO" || value.radicado !== radicado ||
      typeof value.observed_at !== "string" || !Number.isFinite(Date.parse(value.observed_at)) ||
      !Number.isInteger(value.evaluated_work_items) || value.evaluated_work_items < 0 ||
      !value.providers || Object.keys(value.providers).length !== ELIGIBILITY_PROVIDERS.length ||
      ELIGIBILITY_PROVIDERS.some((key) => typeof value.providers[key] !== "boolean")) {
    throw new Error("PROVIDER_ELIGIBILITY_CERTIFICATE_INVALID");
  }
  return value;
}
export function anyEligibleProvider(value: GlobalProviderEligibility): boolean {
  return ELIGIBILITY_PROVIDERS.some((provider) => value.providers[provider]);
}

/** An old native deployment may accept a JSON field without applying it. */
export function providerEligibilityReceiptMatches(receipt: unknown, expected: GlobalProviderEligibility): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  const value = receipt as {ok?:unknown;acciones?:{provider_eligibility?:GlobalProviderEligibility}};
  const got = value.acciones?.provider_eligibility;
  return value.ok === true && !!got && got.version === 1 && got.scope === "GLOBAL_RADICADO" &&
    got.radicado === expected.radicado && typeof got.observed_at === "string" &&
    Number.isFinite(Date.parse(got.observed_at)) &&
    Date.parse(got.observed_at) === Date.parse(expected.observed_at) &&
    got.evaluated_work_items === expected.evaluated_work_items &&
    !!got.providers && Object.keys(got.providers).length === ELIGIBILITY_PROVIDERS.length &&
    ELIGIBILITY_PROVIDERS.every((key) => got.providers?.[key] === expected.providers[key]);
}

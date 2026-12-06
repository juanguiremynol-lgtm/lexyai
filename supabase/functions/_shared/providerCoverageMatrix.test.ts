/**
 * providerCoverageMatrix_test.ts — Tests for the provider coverage matrix.
 *
 * Covers:
 *   1. CPACA: SAMAI→ACTUACIONES, SAMAI_ESTADOS→ESTADOS
 *   2. CGP: CPNU→ACTUACIONES, Publicaciones→ESTADOS
 *   3. Compatibility gating: incompatible providers are rejected
 *   4. Debug override bypasses compatibility
 *   5. routeScopeToDataKinds mapping
 *   6. Scope gating: ACTS-only never runs in ESTADOS; PUBS-only never runs in ACTS
 *   7. Cross-contamination prevention
 *   8. All radicado-sync workflows have deterministic provider order
 */

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  getProviderCoverage,
  isProviderCompatible,
  routeScopeToDataKinds,
} from "../_shared/providerCoverageMatrix.ts";

// ── 1. CPACA coverage ──

Deno.test("CPACA ACTUACIONES: primary is SAMAI", () => {
  const result = getProviderCoverage("CPACA", "ACTUACIONES");
  assertEquals(result.compatible, true);
  assertEquals(result.providers.length, 1);
  assertEquals(result.providers[0].key, "SAMAI");
  assertEquals(result.providers[0].role, "PRIMARY");
  assertEquals(result.providers[0].type, "BUILTIN");
});

Deno.test("CPACA ESTADOS: SAMAI_ESTADOS is exclusive", () => {
  const result = getProviderCoverage("CPACA", "ESTADOS");
  assertEquals(result.compatible, true);
  assertEquals(result.providers.length, 1);
  assertEquals(result.providers[0].key, "SAMAI_ESTADOS");
  assertEquals(result.providers[0].role, "PRIMARY");
  assertEquals(result.providers[0].type, "EXTERNAL");
});

// ── 2. CGP coverage ──

Deno.test("CGP ACTUACIONES: primary is CPNU", () => {
  const result = getProviderCoverage("CGP", "ACTUACIONES");
  assertEquals(result.compatible, true);
  assertEquals(result.providers[0].key, "CPNU");
  assertEquals(result.providers[0].role, "PRIMARY");
});

Deno.test("CGP ESTADOS: primary is publicaciones", () => {
  const result = getProviderCoverage("CGP", "ESTADOS");
  assertEquals(result.compatible, true);
  assertEquals(result.providers[0].key, "PUBLICACIONES");
});

// ── 3. TUTELA coverage ──

Deno.test("TUTELA ACTUACIONES: CPNU and SAMAI are both primary", () => {
  const result = getProviderCoverage("TUTELA", "ACTUACIONES");
  assertEquals(result.compatible, true);
  assertEquals(result.executionMode, "FANOUT");
  assertEquals(result.providers.map(p => [p.key, p.role]), [["CPNU", "PRIMARY"], ["SAMAI", "PRIMARY"]]);
});

Deno.test("TUTELA ESTADOS: has publicaciones provider", () => {
  const result = getProviderCoverage("TUTELA", "ESTADOS");
  assertEquals(result.providers.map(p => p.key), ["PUBLICACIONES", "SAMAI_ESTADOS"]);
  assertEquals(result.compatible, true);
});

// ── 4. Compatibility gating ──

Deno.test("SAMAI_ESTADOS is compatible with CPACA/ESTADOS", () => {
  const result = isProviderCompatible("SAMAI_ESTADOS", "CPACA", "ESTADOS");
  assertEquals(result.compatible, true);
});

Deno.test("SAMAI_ESTADOS is NOT compatible with CPACA/ACTUACIONES", () => {
  const result = isProviderCompatible("SAMAI_ESTADOS", "CPACA", "ACTUACIONES");
  assertEquals(result.compatible, false);
});

Deno.test("CPNU is compatible with CGP/ACTUACIONES", () => {
  const result = isProviderCompatible("cpnu", "CGP", "ACTUACIONES");
  assertEquals(result.compatible, true);
});

Deno.test("SAMAI is NOT compatible with CGP/ACTUACIONES", () => {
  const result = isProviderCompatible("samai", "CGP", "ACTUACIONES");
  assertEquals(result.compatible, false);
});

Deno.test("SAMAI_ESTADOS is NOT compatible with CGP/ESTADOS", () => {
  const result = isProviderCompatible("SAMAI_ESTADOS", "CGP", "ESTADOS");
  assertEquals(result.compatible, false);
});

// ── 5. Debug override ──

Deno.test("Debug override bypasses compatibility", () => {
  const result = isProviderCompatible("SAMAI_ESTADOS", "CGP", "ACTUACIONES", true);
  assertEquals(result.compatible, true);
  assertEquals(result.reason, "DEBUG_OVERRIDE: compatibility check bypassed");
});

// ── 6. Unknown workflow ──

Deno.test("Unknown workflow returns incompatible", () => {
  const result = getProviderCoverage("UNKNOWN_WF", "ACTUACIONES");
  assertEquals(result.compatible, false);
});

// ── 7. routeScopeToDataKinds ──

Deno.test("ACTS scope maps to ACTUACIONES", () => {
  assertEquals(routeScopeToDataKinds("ACTS"), ["ACTUACIONES"]);
});

Deno.test("PUBS scope maps to ESTADOS", () => {
  assertEquals(routeScopeToDataKinds("PUBS"), ["ESTADOS"]);
});

Deno.test("BOTH scope maps to both data kinds", () => {
  assertEquals(routeScopeToDataKinds("BOTH"), ["ACTUACIONES", "ESTADOS"]);
});

// ── 8. Connector key normalization (dashes, underscores, case) ──

Deno.test("samai-estados (dashes) matches SAMAI_ESTADOS compatibility", () => {
  const result = isProviderCompatible("samai-estados", "CPACA", "ESTADOS");
  assertEquals(result.compatible, true);
});

Deno.test("SAMAI_ESTADOS (uppercase underscores) matches compatibility", () => {
  const result = isProviderCompatible("SAMAI_ESTADOS", "CPACA", "ESTADOS");
  assertEquals(result.compatible, true);
});

// ── 9. Dual-chain acceptance criteria ──

Deno.test("CGP ACTS chain: CPNU is primary, no SAMAI_ESTADOS", () => {
  const actsResult = getProviderCoverage("CGP", "ACTUACIONES");
  assertEquals(actsResult.compatible, true);
  assertEquals(actsResult.providers[0].key, "CPNU");
  assertEquals(actsResult.providers[0].role, "PRIMARY");
  // SAMAI_ESTADOS must NOT appear in CGP ACTUACIONES
  const hasSamaiEstados = actsResult.providers.some(p => p.key === "SAMAI_ESTADOS");
  assertEquals(hasSamaiEstados, false);
});

Deno.test("CGP PUBS chain: Publicaciones is primary", () => {
  const pubsResult = getProviderCoverage("CGP", "ESTADOS");
  assertEquals(pubsResult.compatible, true);
  assertEquals(pubsResult.providers[0].key, "PUBLICACIONES");
  assertEquals(pubsResult.providers[0].role, "PRIMARY");
});

Deno.test("CPACA ACTS chain: SAMAI is primary, no Publicaciones", () => {
  const actsResult = getProviderCoverage("CPACA", "ACTUACIONES");
  assertEquals(actsResult.compatible, true);
  assertEquals(actsResult.providers[0].key, "SAMAI");
  const hasPubs = actsResult.providers.some(p => p.key === "PUBLICACIONES");
  assertEquals(hasPubs, false);
});

Deno.test("CPACA PUBS chain: only SAMAI_ESTADOS", () => {
  const pubsResult = getProviderCoverage("CPACA", "ESTADOS");
  assertEquals(pubsResult.compatible, true);
  assertEquals(pubsResult.providers[0].key, "SAMAI_ESTADOS");
  assertEquals(pubsResult.providers.length, 1);
  const hasCpnu = pubsResult.providers.some(p => p.key === "CPNU");
  assertEquals(hasCpnu, false);
});

Deno.test("BOTH-scope routes: routeScopeToDataKinds returns both data kinds", () => {
  const kinds = routeScopeToDataKinds("BOTH");
  assertEquals(kinds.length, 2);
  assertEquals(kinds.includes("ACTUACIONES"), true);
  assertEquals(kinds.includes("ESTADOS"), true);
});

Deno.test("ACTS-scope never maps to ESTADOS", () => {
  const kinds = routeScopeToDataKinds("ACTS");
  assertEquals(kinds.length, 1);
  assertEquals(kinds[0], "ACTUACIONES");
  assertEquals(kinds.includes("ESTADOS"), false);
});

Deno.test("PUBS-scope never maps to ACTUACIONES", () => {
  const kinds = routeScopeToDataKinds("PUBS");
  assertEquals(kinds.length, 1);
  assertEquals(kinds[0], "ESTADOS");
  assertEquals(kinds.includes("ACTUACIONES"), false);
});

// ── 10. Cross-contamination prevention ──

Deno.test("publicaciones provider is excluded from CPACA/ESTADOS", () => {
  const result = isProviderCompatible("publicaciones", "CPACA", "ESTADOS");
  assertEquals(result.compatible, false);
});

Deno.test("publicaciones provider IS compatible with CGP/ESTADOS", () => {
  const result = isProviderCompatible("publicaciones", "CGP", "ESTADOS");
  assertEquals(result.compatible, true);
});

Deno.test("PENAL_906 ACTUACIONES: CPNU is exclusive", () => {
  const result = getProviderCoverage("PENAL_906", "ACTUACIONES");
  assertEquals(result.compatible, true);
  assertEquals(result.providers[0].key, "CPNU");
  assertEquals(result.providers[0].role, "PRIMARY");
  assertEquals(result.providers.length, 1);
});

Deno.test("LABORAL mirrors CGP: CPNU for ACTS, publicaciones for ESTADOS", () => {
  const acts = getProviderCoverage("LABORAL", "ACTUACIONES");
  assertEquals(acts.providers[0].key, "CPNU");
  const pubs = getProviderCoverage("LABORAL", "ESTADOS");
  assertEquals(pubs.providers[0].key, "PUBLICACIONES");
});

// ── 11. Invariant: Required provider attempts per workflow/subchain ──
// These tests codify the acceptance criteria from the routing spec.

Deno.test("INVARIANT: CGP ACTUACIONES requires CPNU attempt", () => {
  const result = getProviderCoverage("CGP", "ACTUACIONES");
  assertEquals(result.compatible, true);
  const hasCpnu = result.providers.some(p => p.key === "CPNU");
  assertEquals(hasCpnu, true, "CGP ACTUACIONES must include CPNU");
});

Deno.test("INVARIANT: CGP ESTADOS requires publicaciones attempt", () => {
  const result = getProviderCoverage("CGP", "ESTADOS");
  assertEquals(result.compatible, true);
  const hasPubs = result.providers.some(p => p.key === "PUBLICACIONES");
  assertEquals(hasPubs, true, "CGP ESTADOS must include publicaciones");
});

Deno.test("INVARIANT: CPACA ACTUACIONES requires SAMAI attempt", () => {
  const result = getProviderCoverage("CPACA", "ACTUACIONES");
  assertEquals(result.compatible, true);
  const hasSamai = result.providers.some(p => p.key === "SAMAI");
  assertEquals(hasSamai, true, "CPACA ACTUACIONES must include SAMAI");
});

Deno.test("INVARIANT: CPACA ESTADOS requires SAMAI_ESTADOS and excludes publicaciones", () => {
  const result = getProviderCoverage("CPACA", "ESTADOS");
  assertEquals(result.compatible, true);
  const hasSamaiEstados = result.providers.some(p => p.key === "SAMAI_ESTADOS");
  const hasPubs = result.providers.some(p => p.key === "PUBLICACIONES");
  assertEquals(hasSamaiEstados, true, "CPACA ESTADOS must include SAMAI_ESTADOS");
  assertEquals(hasPubs, false, "CPACA ESTADOS must exclude publicaciones");
});

// ── 12. PUBS providers must NOT appear in ACTUACIONES compatibility ──

Deno.test("publicaciones is NOT compatible with CGP/ACTUACIONES", () => {
  const result = isProviderCompatible("publicaciones", "CGP", "ACTUACIONES");
  assertEquals(result.compatible, false);
});

Deno.test("publicaciones is NOT compatible with CPACA/ACTUACIONES", () => {
  const result = isProviderCompatible("publicaciones", "CPACA", "ACTUACIONES");
  assertEquals(result.compatible, false);
});

Deno.test("SAMAI_ESTADOS is NOT compatible with CGP/ACTUACIONES", () => {
  const result = isProviderCompatible("SAMAI_ESTADOS", "CGP", "ACTUACIONES");
  assertEquals(result.compatible, false);
});

// ── 13. ACTS providers must NOT appear in ESTADOS compatibility (where not configured) ──

Deno.test("CPNU is NOT compatible with CGP/ESTADOS", () => {
  const result = isProviderCompatible("cpnu", "CGP", "ESTADOS");
  assertEquals(result.compatible, false);
});

Deno.test("CPNU is NOT compatible with CPACA/ESTADOS", () => {
  const result = isProviderCompatible("cpnu", "CPACA", "ESTADOS");
  assertEquals(result.compatible, false);
});

// ── 14. PENAL_906 ESTADOS requires publicaciones ──

Deno.test("INVARIANT: PENAL_906 ESTADOS requires publicaciones", () => {
  const result = getProviderCoverage("PENAL_906", "ESTADOS");
  assertEquals(result.compatible, true);
  assertEquals(result.providers[0].key, "PUBLICACIONES");
});

// ── 15. PETICION and GOV_PROCEDURE have no providers ──

Deno.test("PETICION has no ACTUACIONES or ESTADOS providers", () => {
  const acts = getProviderCoverage("PETICION", "ACTUACIONES");
  const estados = getProviderCoverage("PETICION", "ESTADOS");
  assertEquals(acts.compatible, false);
  assertEquals(estados.compatible, false);
});

Deno.test("GOV_PROCEDURE has no ACTUACIONES or ESTADOS providers", () => {
  const acts = getProviderCoverage("GOV_PROCEDURE", "ACTUACIONES");
  const estados = getProviderCoverage("GOV_PROCEDURE", "ESTADOS");
  assertEquals(acts.compatible, false);
  assertEquals(estados.compatible, false);
});

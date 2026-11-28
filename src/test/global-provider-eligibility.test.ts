import { describe, it, expect } from "vitest";
import { globalProviderEligibility, anyEligibleProvider, providerEligibilityReceiptMatches } from "../../supabase/functions/_shared/globalProviderEligibility";
const rad = "1".repeat(12) + "2026" + "0".repeat(6) + "1";
const fixture = () => ({version:1,scope:"GLOBAL_RADICADO",radicado:rad,observed_at:"2026-01-01T00:00:00Z",evaluated_work_items:2,
 providers:{cpnu:false,publicaciones:false,samai:false,samai_estados:false}});
describe("global native provider eligibility", () => {
 it("uses a single authoritative global snapshot and preserves explicit suspension", async () => {
  const calls:unknown[]=[];
  const db={rpc:async (...args:unknown[])=>{calls.push(args);return {data:fixture(),error:null};}};
  const result=await globalProviderEligibility(db,rad);
  expect(calls).toEqual([["gcp_provider_eligibility_snapshot",{p_radicado:rad}]]);
  expect(anyEligibleProvider(result)).toBe(false);
 });
 it("preserves another organization/source still eligible", async()=>{
  const data=fixture();data.providers.samai=true;
  const result=await globalProviderEligibility({rpc:async()=>({data,error:null})},rad);
  expect(anyEligibleProvider(result)).toBe(true);expect(result.providers.publicaciones).toBe(false);
 });
 it("requires a native eligibility receipt instead of treating HTTP200 as proof",()=>{
  const data=fixture() as Awaited<ReturnType<typeof globalProviderEligibility>>;
  expect(providerEligibilityReceiptMatches({ok:true},data)).toBe(false);
  expect(providerEligibilityReceiptMatches({ok:true,acciones:{provider_eligibility:data}},data)).toBe(true);
  expect(providerEligibilityReceiptMatches({ok:true,acciones:{provider_eligibility:{...data,providers:{...data.providers,cpnu:true}}}},data)).toBe(false);
  expect(providerEligibilityReceiptMatches({ok:true,acciones:{provider_eligibility:{...data,observed_at:"2025-12-31T00:00:00Z"}}},data)).toBe(false);
  expect(providerEligibilityReceiptMatches({ok:true,acciones:{provider_eligibility:{...data,evaluated_work_items:1}}},data)).toBe(false);
  expect(providerEligibilityReceiptMatches({ok:true,acciones:{provider_eligibility:{...data,providers:{...data.providers,other:true}}}},data)).toBe(false);
 });
 it("fails closed for absent/mismatched/partial snapshots and RPC errors", async()=>{
  for(const data of [null,{}, {...fixture(),radicado:rad.slice(0,-1)+"2"}, {...fixture(),providers:{cpnu:false}}, {...fixture(),observed_at:"bad"}]){
   await expect(globalProviderEligibility({rpc:async()=>({data,error:null})},rad)).rejects.toThrow("CERTIFICATE_INVALID");
  }
  await expect(globalProviderEligibility({rpc:async()=>({data:null,error:{message:"offline"}})},rad)).rejects.toThrow("UNAVAILABLE");
 });
});

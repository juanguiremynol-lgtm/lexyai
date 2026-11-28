import { beforeEach, describe, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({supabase:{functions:{invoke}}}));
import { resyncPpActuaciones } from "./use-pp-actuaciones";

describe("manual PP synchronization uses the authenticated existing admission", () => {
  beforeEach(() => invoke.mockReset());
  it("invokes the app endpoint once using only the matter identity", async () => {
    invoke.mockResolvedValue({data:{ok:true,source_complete:true,pp_window:{daily_plan_complete:true}},error:null});
    expect(await resyncPpActuaciones("synthetic-matter")).toEqual({state:"complete",code:null});
    expect(invoke).toHaveBeenCalledExactlyOnceWith("sync-publicaciones-by-work-item",{body:{work_item_id:"synthetic-matter"}});
  });
  it("does not turn partial, pending or deduplicated replies into a complete query", async () => {
    for (const [data,state] of [
      [{ok:true,source_complete:true,pp_window:{daily_plan_complete:false}},"partial"],
      [{ok:true},"partial"],
      [{ok:false,result_code:"PENDING_UPSTREAM",pending_upstream:true},"pending"],
      [{ok:false,status:"DAILY_LIMIT",deduplicated:true,code:"DAILY_UPDATE_ALREADY_STARTED"},"deduplicated"],
    ] as const) {
      invoke.mockResolvedValue({data,error:null});
      expect((await resyncPpActuaciones("synthetic-matter")).state).toBe(state);
    }
  });
  it("fails explicitly on transport, refusal or absent response", async () => {
    for (const response of [{data:null,error:{message:"connection lost"}},
      {data:{ok:false,error_code:"FORBIDDEN"},error:null},{data:null,error:null}]) {
      invoke.mockResolvedValue(response);
      await expect(resyncPpActuaciones("synthetic-matter")).rejects.toThrow();
    }
    await expect(resyncPpActuaciones("")).rejects.toThrow("Falta identificar");
  });
});

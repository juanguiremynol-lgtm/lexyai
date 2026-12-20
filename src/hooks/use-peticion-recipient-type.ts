import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

export function usePeticionRecipientType(workItemId: string | undefined | null) {
  return useQuery({
    queryKey: ["peticion-recipient-type", workItemId],
    enabled: !!workItemId,
    queryFn: async () => {
      if (!workItemId) return null;
      const { data, error } = await supabase.from("v_peticion_recipient_type")
        .select("recipient_type").eq("work_item_id", workItemId).maybeSingle();
      if (error) throw error;
      return data?.recipient_type ?? null;
    },
    staleTime: 60_000,
  });
}

/**
 * Hook: useWorkItemDeadlines
 *
 * Reads calculated deadlines for a specific work item from the local
 * `work_item_deadlines` table (populated by the SQL term engine).
 * Ordered by deadline_date asc; PENDING first.
 */
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { usePeticionRecipientType } from "@/hooks/use-peticion-recipient-type";
import { privatePetitionDeadlineLabel } from "@/lib/deadline-labels";

export interface WorkItemDeadline {
  id: string;
  work_item_id: string;
  deadline_type: string;
  label: string;
  description: string | null;
  trigger_event: string;
  trigger_date: string; // ISO date
  deadline_date: string | null; // ISO date — NULL when the anchor is unknown
  business_days_count: number | null;
  status:
    | "PENDING"
    | "PENDING_REVIEW"
    | "HISTORICAL_BACKFILL"
    | "MET"
    | "MISSED"
    | "CANCELLED"
    | "REQUIERE_REVISION_MANUAL"
    | "SUGGESTED_BY_EMAIL"
    | "SUGGESTED_BY_PROVIDER"
    | "FULFILLED"
    | "FULFILLED_BY_EMAIL_EVIDENCE"
    | "INVALID_NO_TERM"
    | "VENCIDO_SIN_SUBSANAR"
    /** NN1 — expired with no subsequent actuación; drained out of the alerting
     *  surfaces after a 3 business-day grace. The row is kept in full. */
    | "VENCIDO_SIN_ACTUACION"
    | "PRESUNCION_DESCARTADA_POR_AVANCE"
    /** LV2 — an email closed it. Correspondence, not verified compliance. */
    | "CERRADO_POR_CORRESPONDENCIA_SIN_VERIFICAR"
    /** LV2 — expired before the term engine existed. Never closed by evidence. */
    | "VENCIDO_ANTES_DEL_MOTOR"
    /** LV2 — expiry found by back-detection, not by a reading of the day. */
    | "VENCIDO_RETRODETECTADO"
    | "DISMISSED"
    | "CANCELLED";
  /** ITER51 — materialised attribution: which party this term binds. */
  bound_party_role: string | null;
  /** ITER52 — how the bound party was established (rule, catalogue, manual). */
  bound_party_source?: string | null;
  is_judge_side: boolean | null;
  calculation_meta: {
    anchor_source?: string;
    anchor_date?: string;
    desfijacion_date?: string;
    desfijacion_source?: "DERIVED_NEXT_BUSINESS_DAY" | "PROVIDER";
    date_confidence?: "high" | "medium" | "low";
    providencia_type?: string;
    day_type?: "BUSINESS" | "CALENDAR" | "HOURS";
    days_amount?: number;
    norma?: string;
    requires_manual_review?: boolean;
    manual_review_reason?: string;
    workflow_type?: string;
    /** Provider hearing route (iter 7) */
    origin?: string;
    source?: string;
    source_kind?: string;
    source_ref_id?: string;
    hora?: string;
    fuente_texto?: string;
    /** ITER50 — which party the term binds, and how it was attributed. */
    bound_party_role?: string;
    client_party_role?: string | null;
    attribution?: "PROPIO" | "CONTRAPARTE" | "JUEZ" | "DESCONOCIDO";
    oral_en_audiencia?: boolean;
    /** LV2 — what the email was, carried onto the row so he can see it. */
    correspondence_closure?: {
      subject?: string | null;
      sent_at?: string | null;
      web_link?: string | null;
      link_id?: string | null;
      verified?: boolean;
      decision?: "CONFIRM" | "REOPEN";
      decided_at?: string | null;
    };
    email_evidence?: {
      internet_message_id?: string | null;
      subject?: string | null;
      web_link?: string | null;
      link_id?: string | null;
      evidence_subtype?: string | null;
    };
  } | null;
  created_at: string;
  updated_at: string;
}

/** Statuses that must never render in any deadlines surface. */
export const HIDDEN_DEADLINE_STATUSES = new Set(["DISMISSED", "CANCELLED"]);

export function useWorkItemDeadlines(workItemId: string | undefined | null) {
  const query = useQuery({
    queryKey: ["work-item-deadlines", workItemId],
    queryFn: async (): Promise<WorkItemDeadline[]> => {
      if (!workItemId) return [];
      const { data, error } = await supabase
        .from("work_item_deadlines")
        .select("*")
        .eq("work_item_id", workItemId)
        .not("status", "in", "(DISMISSED,CANCELLED)")
        .order("deadline_date", { ascending: true });
      if (error) {
        console.error("[use-work-item-deadlines]", error);
        throw error;
      }
      return ((data ?? []) as unknown as WorkItemDeadline[]).filter(
        (d) => !HIDDEN_DEADLINE_STATUSES.has(d.status),
      );
    },
    enabled: !!workItemId,
    staleTime: 60_000,
  });
  const hasPetitionTerms = query.data?.some((d) => d.bound_party_role === "AUTORIDAD_ADMINISTRATIVA");
  const { data: recipientType } = usePeticionRecipientType(hasPetitionTerms ? workItemId : null);
  if (recipientType !== "PARTICULAR") return query;
  return {
    ...query,
    data: query.data?.map((d) => d.bound_party_role === "AUTORIDAD_ADMINISTRATIVA"
      ? { ...d, label: privatePetitionDeadlineLabel(d.label), bound_party_role: "ENTIDAD_PRIVADA" }
      : d),
  };
}

/** Business-days-remaining helper mirroring add_business_days_sql (skips weekends only — cheap client approximation). */
export function businessDaysUntil(dateIso: string): number {
  const target = new Date(dateIso + "T00:00:00");
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (isNaN(target.getTime())) return 0;
  const sign = target < today ? -1 : 1;
  const [start, end] = sign > 0 ? [today, target] : [target, today];
  let count = 0;
  const cursor = new Date(start);
  while (cursor < end) {
    cursor.setDate(cursor.getDate() + 1);
    const dow = cursor.getDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count * sign;
}

import { inJudicialRecess } from "../_shared/judicialRecess.ts";
import { type TaskInput, taskNotificationArgs, taskOwnerNotificationArgs } from "./payloads.ts";

type Task = TaskInput & { updated_at: string; organization_id: string | null };
type RequestArgs = ReturnType<typeof taskNotificationArgs> | ReturnType<typeof taskOwnerNotificationArgs>;
type Notice = {
  user_id: string;
  org_id: string | null;
  work_item_id: string;
  title: string;
  severity: string;
  created_at: string;
  dedupe_key: string;
  metadata: { task_id: string; due_date: string; priority?: string | null; assigned_to?: string };
};

const key = (task: string, user: string) => JSON.stringify([task, user]);
const day = 86400000;

export function taskRequests(task: TaskInput, at: Date): RequestArgs[] {
  const days = Math.floor((at.getTime() - Date.parse(task.due_date)) / day);
  // Preserve the database's existing UTC dedupe key and escalation rule.
  const bucket = at.toISOString().slice(0, 10);
  const args: RequestArgs[] = [taskNotificationArgs(task, days, bucket)];
  if (task.assigned_to && task.assigned_to !== task.owner_id) {
    args.push(taskOwnerNotificationArgs(task, days, bucket));
  }
  return args;
}

function unchanged(t: Task, args: RequestArgs, n: Notice): boolean {
  const issued = Date.parse(n.created_at);
  const data = n.metadata;
  if (!n.user_id || n.user_id !== args.p_user_id || !t.work_item_id || n.work_item_id !== t.work_item_id ||
      (n.org_id != null && n.org_id !== t.organization_id) || !Number.isFinite(issued) ||
      !t.updated_at || !(Date.parse(t.updated_at) < issued) || n.severity !== args.p_severity ||
      n.title !== args.p_title || data?.task_id !== t.id ||
      Date.parse(data.due_date) !== Date.parse(t.due_date) ||
      n.dedupe_key !== "task_overdue:" + t.id + ":" + new Date(issued).toISOString().slice(0, 10)) return false;
  // Owner and assignee reminders carry different metadata and never
  // substitute for one another. A task edit also invalidates both.
  if ("assigned_to" in args.p_metadata) return data.assigned_to === args.p_metadata.assigned_to;
  return !("assigned_to" in data) && data.priority === args.p_metadata.priority;
}

// Only a confirmed, persisted notice can defer a reminder. Missing history,
// an incomplete page or a read failure keeps the normal notification route.
// Match by recipient, task and work item, never by title alone.
export async function weeklyReminders(
  // deno-lint-ignore no-explicit-any
  db: any, tasks: Task[], at: Date,
) {
  const skip = new Set<string>();
  let incompleteBatches = 0;
  if (inJudicialRecess(at)) {
    // Bogotá is UTC-05 throughout this period. A notice on the same
    // weekday last week is eligible again, regardless of cron jitter.
    const today = new Date(at.getTime() - 5 * 3600000).toISOString().slice(0, 10);
    const start = Date.parse(today + "T05:00:00Z") - 6 * day;
    const candidates = tasks.filter(t => t.updated_at && t.id && t.owner_id && t.work_item_id);
    for (let i = 0; i < candidates.length; i += 25) {
      const batch = candidates.slice(i, i + 25);
      const users = new Set(batch.flatMap(t => [t.owner_id, t.assigned_to].filter(Boolean)));
      try {
        const { data, count, error } = await db.from("notifications")
          .select("user_id,org_id,work_item_id,title,severity,created_at,dedupe_key,metadata", { count: "exact" })
          .eq("audience_scope", "USER").eq("category", "WORK_ITEM_ALERTS").eq("type", "TAREA_VENCIDA")
          .in("user_id", [...users]).in("metadata->>task_id", batch.map(t => t.id))
          .gte("created_at", new Date(start).toISOString()).lte("created_at", at.toISOString());
        if (error || !Array.isArray(data) || count !== data.length) throw Error("INCOMPLETE_TASK_HISTORY");
        const latest = new Map<string, Notice | null>();
        for (const n of data as Notice[]) {
          const issued = Date.parse(n.created_at);
          if (!(issued >= start && issued <= at.getTime()) || !n.metadata?.task_id) throw Error("INVALID_TASK_HISTORY");
          const id = key(n.metadata.task_id, n.user_id);
          const prev = latest.get(id);
          if (prev === null) continue;
          if (!prev || issued > Date.parse(prev.created_at)) latest.set(id, n);
          else if (issued === Date.parse(prev.created_at)) latest.set(id, null);
        }
        const verified: string[] = [];
        for (const t of batch) for (const args of taskRequests(t, at)) {
          const id = key(t.id, args.p_user_id);
          const n = latest.get(id);
          if (n && unchanged(t, args, n)) verified.push(id);
        }
        for (const id of verified) skip.add(id);
      } catch {
        incompleteBatches++;
      }
    }
  }
  return { incompleteBatches, deferred: (args: RequestArgs) => skip.has(key(args.p_metadata.task_id, args.p_user_id)) };
}

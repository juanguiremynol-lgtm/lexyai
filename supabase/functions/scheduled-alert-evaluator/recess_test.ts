import assert from "node:assert/strict";
import { createClient } from "npm:@supabase/supabase-js@2";
import { evaluateAlerts, newResults } from "./evaluate.ts";
import { taskRequests } from "./recess.ts";

const task = { id:"case-task", owner_id:"owner", assigned_to:null as string | null,
  work_item_id:"card", title:"Review", priority:"ALTA", due_date:"2026-12-01T10:00:00Z",
  organization_id:"org", updated_at:"2026-12-02T13:00:00Z" };

function prior(t = task, at = "2026-12-19T12:40:00Z") {
  return taskRequests(t, new Date(at)).map(a => ({
    metadata:a.p_metadata, user_id:a.p_user_id, org_id:null, work_item_id:a.p_work_item_id,
    created_at:at, severity:a.p_severity, title:a.p_title, dedupe_key:a.p_dedupe_key,
  }));
}

async function simulate(tasks: typeof task[], history: ReturnType<typeof prior>,
    time = "2026-12-20T12:40:00Z", issue = "") {
  const calls: Record<string, string>[] = [];
  let reads = 0;
  const db = createClient("https://example.invalid", "fixture", {
    auth: { persistSession:false, autoRefreshToken:false },
    global: { fetch(input, init) {
      const url = new URL(String(input)), p = url.searchParams;
      function ok(data: unknown[], count = data.length) {
        return Promise.resolve(new Response(JSON.stringify(data), { headers:{
          "Content-Range":"*/" + count, "Content-Type":"application/json" } }));
      }
      if (url.pathname.endsWith("/work_item_hearings")) return ok(issue === "hearing"
        ? [{id:"h1",created_by:"owner",scheduled_at:new Date(Date.now()+3600000).toISOString()}] : []);
      if (url.pathname.endsWith("/work_item_tasks")) return ok(tasks);
      if (url.pathname.endsWith("/notifications")) {
        reads++;
        assert.equal(p.get("type"), "eq.TAREA_VENCIDA");
        assert.equal(p.get("category"), "eq.WORK_ITEM_ALERTS");
        const ids = p.get("metadata->>task_id")!.slice(4,-1).split(",");
        assert.ok(ids.length <= 25);
        const users = p.get("user_id")!.slice(4,-1).split(",");
        const [from, until] = p.getAll("created_at").map(v => Date.parse(v.slice(4)));
        const rows = history.filter(n => ids.includes(n.metadata.task_id) && users.includes(n.user_id)
          && Date.parse(n.created_at) >= from && Date.parse(n.created_at) <= until);
        if (issue === "timeout") return Promise.resolve(new Response('{"message":"timeout"}',{status:504}));
        return ok(rows, rows.length + (issue === "partial" ? 1 : 0));
      }
      assert.ok(url.pathname.endsWith("/rpc/insert_notification"));
      calls.push(JSON.parse(String(init?.body)));
      return ok([]);
    }},
  });
  const stats = await evaluateAlerts(db, newResults(), new Date(time));
  assert.deepEqual(stats.errors, []);
  return { calls, stats, reads };
}

Deno.test("weekly in Bogotá only during the announced recess, including a pre-recess receipt", async () => {
  for (const [time, sent, reads] of [
    ["2026-12-20T04:59:59Z", 1, 0], ["2026-12-20T05:00:00Z", 0, 1],
    ["2026-12-26T04:59:59Z", 0, 1], ["2026-12-26T05:00:00Z", 1, 1],
    ["2027-01-11T04:59:59Z", 0, 1], ["2027-01-11T05:00:00Z", 1, 0],
  ] as const) {
    const r = await simulate([task], prior(task, time.startsWith("2027") ? "2027-01-09T12:40:00Z" : undefined), time);
    assert.equal(r.calls.length, sent, time);
    assert.equal(r.stats.task_reminders_deferred, 1 - sent);
    assert.equal(r.reads, reads);
  }
});

Deno.test("new, changed, escalated and uncertain tasks keep normal notifications", async () => {
  const [n] = prior();
  for (const history of [[], [{ ...n, severity:"warning" }], [{...n, user_id:"other"}],
    [{...n, work_item_id:"other"}], [{...n, title:"Other"}], [{...n, dedupe_key:"unknown"}],
    [n,n], [n, {...n, created_at:"2026-12-19T12:50:00Z", title:"Other"}]]) {
    assert.equal((await simulate([task], history)).calls.length,1);
  }
  for (const edit of [{updated_at:"2026-12-19T14:00:00Z"},{updated_at:""},{priority:"MEDIA"},
      {due_date:"2026-12-01T12:00:00Z"},{owner_id:"other"}]) {
    assert.equal((await simulate([{...task,...edit}], [n])).calls.length,1);
  }
  const escalates = {...task,due_date:"2026-12-17T12:30:00Z"};
  const r = await simulate([escalates],prior(escalates));
  assert.equal(r.calls[0].p_severity, "critical");
  for (const issue of ["timeout","partial"]) {
    const fallback = await simulate([task], [n], undefined, issue);
    assert.equal(fallback.calls.length,1);
    assert.equal(fallback.stats.task_history_fallback_batches,1);
  }
});

Deno.test("independent recipients, unchanged hearing path, rolling week without a fixed weekly bucket", async () => {
  const assigned = { ...task, assigned_to:"assignee" };
  const [a,o] = prior(assigned);
  assert.deepEqual((await simulate([assigned], [a])).calls.map(r=>r.p_user_id), ["owner"]);
  assert.deepEqual((await simulate([assigned], [o])).calls.map(r=>r.p_user_id), ["assignee"]);
  assert.equal((await simulate([assigned],prior())).calls.length,2);
  const r = await simulate([assigned],[a,o],undefined,"hearing");
  assert.deepEqual(r.calls.map(c=>c.p_type), ["AUDIENCIA_PROXIMA"]);
  assert.equal(r.stats.task_reminders_deferred,2);
  assert.equal(r.stats.notification_requests_accepted,1);
  const timeline = prior();
  const dates = [];
  for(let day = 1; day <= 23; day++) {
    const when = new Date(Date.parse("2026-12-19T12:40:00Z")+day*86400000).toISOString();
    if ((await simulate([task],timeline,when)).calls.length) {
      dates.push(when.slice(0,10));
      timeline.push(...prior(task,when));
    }
  }
  assert.deepEqual(dates,["2026-12-26","2027-01-02","2027-01-09","2027-01-11"]);
});

Deno.test("batch reads compare each task with only its own recipient history", async () => {
  const tasks = Array.from({length:70}, (_,i) => ({...task,id:"task-"+i}));
  const r = await simulate(tasks, tasks.slice(0,65).flatMap(t=>prior(t)));
  assert.equal(r.reads,3);
  assert.equal(r.calls.length,5);
  assert.equal(r.stats.task_reminders_deferred,65);
});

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

// Dates from the original national calendar. The new July holiday is
// deliberately absent to exercise the reminder-only supplement.
const holidays = new Set([
  "2026-12-25", "2027-01-01", "2027-01-11", "2027-03-22", "2027-03-25", "2027-03-26",
  "2027-05-01", "2027-05-10", "2027-05-31", "2027-06-07", "2027-07-05", "2027-07-20",
  "2027-08-07", "2027-08-16", "2027-10-18", "2027-11-01", "2027-11-15", "2027-12-08",
  "2027-12-25", "2028-01-01", "2028-01-10",
]);

async function simulate(tasks: typeof task[], history: ReturnType<typeof prior>,
    time = "2026-12-20T12:40:00Z", issue = "") {
  const calls: Record<string, string>[] = [];
  let reads = 0, calendarReads = 0;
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
      if (url.pathname.endsWith("/colombian_holidays")) {
        calendarReads++;
        assert.equal(p.get("is_judicial_vacation"), "eq.false");
        assert.equal(p.get("limit"), "1");
        if (issue === "calendar") return Promise.resolve(new Response('{"message":"offline"}',{status:400}));
        const holiday_date = p.get("holiday_date")!.slice(3);
        return ok(holidays.has(holiday_date) ? [{ holiday_date }] : []);
      }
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
  assert.equal(stats.task_calendar_unavailable, issue === "calendar");
  return { calls, stats, reads, calendarReads };
}

Deno.test("Bogotá midnight and the observed January holiday override weekly reminders", async () => {
  for (const [time, sent, reads] of [
    ["2026-12-20T04:59:59Z", 1, 0], ["2026-12-20T05:00:00Z", 0, 1],
    ["2026-12-26T04:59:59Z", 0, 1], ["2026-12-26T05:00:00Z", 1, 1],
    ["2027-01-11T04:59:59Z", 0, 1], ["2027-01-11T05:00:00Z", 0, 1],
    ["2027-01-12T05:00:00Z", 1, 0], ["2027-01-17T04:59:59Z", 1, 0],
    ["2027-01-17T05:00:00Z", 0, 1], ["2027-01-18T05:00:00Z", 1, 0],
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
  for(let day = 1; day <= 24; day++) {
    const when = new Date(Date.parse("2026-12-19T12:40:00Z")+day*86400000).toISOString();
    if ((await simulate([task],timeline,when)).calls.length) {
      dates.push(when.slice(0,10));
      timeline.push(...prior(task,when));
    }
  }
  assert.deepEqual(dates,["2026-12-26","2027-01-02","2027-01-09","2027-01-12"]);
});

Deno.test("batch reads compare each task with only its own recipient history", async () => {
  const tasks = Array.from({length:70}, (_,i) => ({...task,id:"task-"+i}));
  const r = await simulate(tasks, tasks.slice(0,65).flatMap(t=>prior(t)), "2026-12-25T12:40:00Z");
  assert.equal(r.calendarReads,1);
  assert.equal(r.reads,3);
  assert.equal(r.calls.length,5);
  assert.equal(r.stats.task_reminders_deferred,65);
});

Deno.test("all 365 local dates of 2027, including transferred holidays and both recesses", async () => {
  const counts = { quiet:0, weekly:0, daily:0 };
  for (let i = 0; i < 365; i++) {
    const at = new Date(Date.UTC(2027,0,1+i,12,40));
    const iso = at.toISOString().slice(0,10);
    const last = new Date(at.getTime() - 86400000).toISOString();
    const quiet = at.getUTCDay() === 0 || holidays.has(iso) || iso === "2027-07-12" ||
      (iso >= "2027-03-22" && iso <= "2027-03-28");
    const weekly = iso <= "2027-01-10" || iso >= "2027-12-20";
    const expected = quiet ? "quiet" : weekly ? "weekly" : "daily";
    const r = await simulate([task], prior(task, last), at.toISOString());
    assert.equal(r.stats.task_reminder_mode, expected, iso);
    assert.equal(r.calls.length, expected === "daily" ? 1 : 0, iso);
    assert.equal(r.stats.task_history_fallback_batches, 0, iso);
    counts[expected]++;
  }
  assert.deepEqual(counts, {quiet:74, weekly:17, daily:274});
});

Deno.test("verified repeats stay deferred across the entire break, including a Sunday anniversary", async () => {
  const weekly = prior(task, "2026-12-20T12:40:00Z");
  assert.equal((await simulate([task],weekly,"2026-12-27T12:40:00Z")).calls.length,0);
  assert.equal((await simulate([task],weekly,"2026-12-28T12:40:00Z")).calls.length,1);
  const before = prior(task,"2027-03-20T12:40:00Z");
  for (let n = 21; n <= 29; n++) {
    const time = "2027-03-" + n + "T12:40:00Z";
    assert.equal((await simulate([task],before,time)).calls.length, n === 29 ? 1 : 0);
    assert.equal((await simulate([task],[],time)).calls.length,1);
  }
});

Deno.test("the observed July holiday recurs, including when July 9 is already Monday", async () => {
  for (const time of ["2027-07-12T12:40:00Z", "2028-07-10T12:40:00Z", "2029-07-09T12:40:00Z"]) {
    const last = new Date(Date.parse(time)-86400000).toISOString();
    const r = await simulate([task],prior(task,last),time);
    assert.equal(r.stats.task_reminder_mode,"quiet");
    assert.equal(r.calls.length,0);
    assert.equal((await simulate([task],[],time)).calls.length,1);
  }
});

Deno.test("a calendar outage is recorded and keeps the normal daily or weekly route", async () => {
  for (const time of ["2026-12-21T12:40:00Z", "2027-01-11T12:40:00Z"]) {
    const last = new Date(Date.parse(time)-86400000).toISOString();
    const r = await simulate([task],prior(task,last),time,"calendar");
    assert.equal(r.calendarReads,1);
    assert.equal(r.calls.length, time.startsWith("2026") ? 0 : 1);
  }
});

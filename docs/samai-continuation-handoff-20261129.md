# Durable SAMAI continuation and daily-manifest reacquisition

## Scope and evidence

This change repairs three application-side breaks observed on 29 November 2026 against application commit `854988e4479264bc0153135300d2c54947c52e20`. It does not change extraction cadence, portal adapters, judicial records, source observations or coverage denominators. Production observations below are a read-only cut at approximately 12:50–12:58 America/Bogota, not a claim that this candidate has been released.

1. Thirteen CPACA recoveries had stored manifests and pages but no corresponding ACT retry task. Twelve still had every page ready; one had progressed by one page. `sync-by-work-item` returned `SAMAI_STORED_BATCH_PENDING` before any durable task handoff. A scheduler invocation alone could not drain these inventories.
2. The retry worker classified stored-page progress as `DEFERRED / SAMAI_STORED_BATCH_PENDING`, but the installed `finish_sync_retry` function did not accept that deferral. Its baseline definition MD5 is `9c2ff989e42d88feacfacf149ae33d4a`. The old function's rejection is reproduced in isolated SQL tests. No claim is made that production runtime error logs were retrieved.
3. Reacquiring the initial daily ledger rotated its execution `run_id`. The scheduler then attempted to replace its frozen `chain_id` and cutoff, ignored the resolved SQL error, and validated the original manifest against the new in-memory identity. The actual manifest-protection trigger and scheduler body reproduce `DAILY_SOURCE_MANIFEST_INVALID`. A continuation row having no manifest of its own is expected: it must use its root ledger's manifest.

The live cut separately recorded one successful current-day SAMAI recovery with 148 references across 15 pages, and one source-incomplete CPACA read. The thirteen pending recoveries therefore do not show that every stored reader fails, or that thirteen matters have missing judicial news. Individual evidence remains outside Git.

## Resulting behavior

### A prepared inventory receives a durable executor

`ensure_samai_stored_continuation` validates the existing matter, source enrollment, admitted cycle, original observation, snapshot and bounded page inventory. It links that run to the existing `ACT_SCRAPE_RETRY` queue through `continuation_task_id`. Queue creation and the pointer update commit together. The caller checks the RPC result before acknowledging pending work.

The same RPC can repair an unexpired prepared run that has no task when that run reaches the ordinary ingestion path again. It does not scan or schedule historical orphans itself. Replaying an existing task preserves its identity, lease, attempt count, backoff and preparation time. A terminal task cannot be silently replaced by another attempt budget.

The original six-hour preparation deadline remains authoritative. An expired implicit recovery stops before reading or ingesting another page and is classified as stalled. Explicit historical finalization retains its existing proof and fencing requirements; a committed finalization remains replayable. This release does not reset the preparation time of already expired runs.

### Stored-page progress can be committed without consuming another attempt

The guarded `finish_sync_retry` migration accepts the SAMAI deferral only when the response is attributable to the task's exact manifest, linked task id, work item, organization, radicado and original preparation time. It verifies page identities and a contiguous prefix of completed, verified page receipts. Concurrent progress can be ahead of the response; the response cannot invent progress.

A valid deferral releases the claimed lease, preserves the attempt count and caps its next due time at the original deadline. The existing PP deferrals, terminal outcome archive, lease fencing, owner, execution privileges and search path are preserved. The function reads the manifest and pages without taking a reverse-order manifest lock after its queue lock.

### Existing ACT slots can drain prepared work

The regular retry drain still has its existing two ACT slots and overall time budget. Recovery work retains priority in the recovery slot. Only when that claim succeeds with an explicitly empty pool may the otherwise idle slot claim another initial ACT task. A claim error, targeted invocation, publication slot or follow-up-only invocation cannot trigger that fallback. No attempt number, queue, cron entry or source admission is fabricated.

The capacity fixture compares 53 page units against the existing slots: two usable ACT slots can dispatch those units in 27 ideal drains. The existing handler normally finalizes inside the last page. A conservative fixture reserves fourteen separate finalization/replay calls, covering 67 units in 34 drains. These are fixture results, not observed production throughput or completion guarantees; failures, other ACT tasks, backoff, task availability and the time budget still matter.

### A new execution lease reuses its frozen daily identity

`bindDailySourceManifestIdentity` reads the ledger under its current `id + run_id`. A valid frozen manifest supplies its original chain and cutoff before candidate selection. Its hash, membership and metadata are preserved. A genuinely new ledger receives a checked conditional identity write. SQL errors, corrupt evidence or a lost execution lease stop dispatch.

The continuation enqueue also reads the actual ledger's chain under the current execution lease rather than using the request's new chain identifier. No new historical denominator is generated.

## Coordinated release

This document describes a candidate release. Repository publication, SQL installation, Edge publication and production acceptance are distinct events.

1. Verify the checked-out commit, baseline SQL definition and current function configuration. Use a quiet period outside the existing daily dispatch windows and check for active executions; do not change the schedules to create one.
2. Apply only `20261129180000_samai_stored_retry_handoff.sql` and `20261129180100_samai_stored_retry_deferral.sql`, in that order. Their guards reject unknown definitions. Record the resulting function definitions and execution privileges.
3. Publish the matching `sync-by-work-item`, `process-retry-queue` and `scheduled-daily-sync` functions, including their changed shared modules. Do not treat a frontend hosting publish or an unchanged health marker as proof that these Edge consumers were published. Record the actual submitted source hashes and effective deployment receipts that the deployment channel returns.
4. Confirm that the existing source finalizer and legacy identity functions remain installed. This candidate does not replace those already installed prerequisites.
5. Use stored evidence for acceptance. For an admitted, unexpired recovery, show the same run, preparation timestamp, source observation and `continuation_task_id` through prepare, fenced claim, page progress, committed deferral, finalization and terminal archive. Show that an expired run is not rejuvenated and that an already finalized run replays without insertion.
6. Confirm a reacquired daily ledger keeps its original manifest hash, chain and cutoff, and that a new continuation points to that same chain. Verify the ordinary scheduled path on the next admitted daily execution without a new portal sweep.

Do not install only one half of a producer/consumer contract and then declare the repair complete. This session exposes repository reads and SQL administration, but not selective Edge publication. Creating the proposed GitHub branch was rejected with HTTP 403, `Resource not accessible by integration`; no branch, commit or pull request was created. The complete reviewed change is therefore delivered as a patch against the recorded base. No production SQL installation or Edge deployment is represented by this patch.

## Rollback

Restore compatible Edge consumers during the same kind of quiet, verified deployment window, then use the guarded deferral and handoff rollback scripts. The handoff rollback removes only its RPC; it preserves prepared manifests, page evidence, queue tasks, pointers and terminal receipts. Preserve frozen daily manifests when restoring the scheduler. Record the actual rollback receipts and review any existing linked tasks before the next dispatch window. Reverting consumers can restore the original continuation defect and is not a recovery of already pending matters.

## Reproducible validation

| Suite | Checks passing in isolated review | Main evidence |
| --- | ---: | --- |
| Existing manifest/certification tests | 11 | Frozen membership, source clocks, empty results and conservative certification |
| New manifest identity regressions | 7 | Reacquisition, SQL errors, race with freeze, lost execution lease, corrupt evidence |
| Real SQL guard and actual scheduler/continuation bodies | 10 | Old failure reproduced; frozen chain, cutoff and JSONB/hash preserved |
| Real handler and SAMAI queue contracts | 21 | Preparation, preparation race, durable handoff, actual claim/finisher, cached apply, expiry, terminal archive protection, rollback and slots |
| SQL retry finisher | 38 | Baseline rejection, exact identity/receipt checks, fencing, deadlines, unchanged PP behavior, repeated install/rollback and ACL preservation |

The SAMAI integration loads the actual handler in an isolated JavaScript VM with synthetic stored source responses and a PostgreSQL-backed adapter. It executes the handoff RPC, the existing SQL claim and the new finisher in that same database. The previous finisher rejects the real prepared response; the candidate accepts it and releases the same task without incrementing its attempt. A real cached-apply response after page progress is also checked. Network calls are disabled in the fixture.

From a complete checkout with Node 24 and `@electric-sql/pglite` 0.5.14 installed:

```sh
node --experimental-vm-modules supabase/tests/samai_stored_continuation_test.mjs
node supabase/tests/samai_stored_retry_deferral_test.mjs
node supabase/tests/daily_source_manifest_reacquisition_20261129.mjs
```

An isolated dependency installation can be supplied through `PGLITE_MODULE`, `RETRY_SQL_PGLITE_MODULE` and `MANIFEST_PGLITE_MODULE`, respectively. The manifest SQL test obtains the baseline scheduler through `git show` at the recorded base commit, or through `MANIFEST_BASELINE_SCHEDULER` with an enforced baseline Git blob check.

The two TypeScript suites use Deno tests in the repository:

```sh
deno test --no-lock supabase/functions/_shared/dailySourceManifest_test.ts supabase/functions/_shared/dailySourceManifestIdentity_test.ts
```

In this review their callbacks were executed through a local Node/Deno-test adapter because Deno was unavailable. This command is supplied for the target toolchain; it is not reported as a completed Deno invocation. Candidate TypeScript syntax was parsed with Node 24.

## Remaining acceptance limits

- The tests use Node 24 and isolated PostgreSQL 18.6 through PGlite 0.5.14. Production is PostgreSQL 17.6. Baseline function serialization is checked against the live definition; this is not a multiple-session concurrency, production performance or deployment test. The full ingestion of judicial effects is not exercised by these fixtures.
- Full Deno entrypoint type-checking, authenticated visual verification, end-to-end production acceptance and seven comparable closed days are separate gates. No 99% statement follows from these tests.
- PP publisher resolution, historical scope, OCR/page extraction and source-incomplete SAMAI inventories remain separate producer or evidence problems. This change does not certify their coverage or reconcile missing judicial documents.
- The closed-day certification now runs, but missing historical manifests or missing source evidence remain unknown. The release does not reconstruct earlier denominators from today's portfolio.

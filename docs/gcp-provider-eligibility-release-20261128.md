# Coordinated source eligibility release

Status: coordinated activation required. SQL installation, source publication and
live Edge activation are separate operations; consult the private release receipts
for their current state. An additive reader alone does not activate this flow.

A native case key is global while application matters may belong to multiple
organizations. ACTIVE lifecycle does not imply permission to scrape. Native
eligibility must be the union of enabled source enrollments on ACTIVE,
monitoring-enabled, scraping-enabled, non-deleted application matters sharing
that exact 23-digit key. Never substitute ARCHIVED/CLOSED/PAUSED for a source
suspension.

The new service-only SQL reader returns this union in one statement snapshot.
Both lifecycle broadcaster and reconciler send it as `provider_eligibility` and
require the native receipt. Missing/failed aggregate reads do not disable or
re-enable sources. Reconciliation checks each source, not only global `activo`.
The existing lifecycle state and document/evidence records remain unchanged.

Both inspection and repair require the existing service/cron identity before any
global inventory read. Receipts must match the exact observation and evaluated
inventory count as well as case/source flags; a stale successful reply is not
proof of the current assertion.

## Activation order

1. Apply only `20261128170000_gcp_provider_eligibility_snapshot.sql`. Verify
   PUBLIC/anon/authenticated cannot execute; service_role can. Read a controlled
   aggregate and compare the four source booleans to exact enrollment evidence.
2. Stage the matching native `andromeda-read-api` change. Native code validates
   assertions, takes a per-case transaction lock, rejects old/conflicting
   observations, and retains the latest explicit assertion against legacy
   ACTIVE deliveries. All changes use the existing lifecycle transaction and
   audit table; no extra queue, scheduler or portal request is created.
3. Deploy only `gcp-lifecycle-broadcaster` and
   `reconcile-upstream-lifecycle`, including the new shared module. Preserve
   existing runtime secrets/configuration. Repair mode requires the existing
   service/cron authentication mechanism.
4. Verify both live handlers and native receipt compatibility before enabling
   any new explicit eligibility assertion. A producer-only release must not
   activate assertions while a legacy application may legitimately resume
   scraping without sending the updated aggregate.
5. For a proven mismatch, use the existing lifecycle endpoint or reconciler's
   explicit allow-list with the real lifecycle and a fresh global assertion.
   Preserve original native scheduling flags privately for rollback. Verify
   all four native source flags, stored records, and source-free replay.

## Rollback

Application functions can return to their previous revisions while the new
native code stays deployed, but explicit eligibility assertions must not remain
active without a compatible way to deliver legitimate reactivation. Prefer a
coordinated forward fix. A native rollback to legacy lifecycle routing is unsafe
while old reconcilers can re-enable suspended matters: first suspend that repair
path through its supported control, retain the app's real lifecycle, and review
private native flag backups. The SQL reader is additive/read-only and can remain;
never delete stored judicial evidence or change lifecycle to perform rollback.

## Reproduction

- `python3 scripts/test-global-provider-eligibility.py`
- `vitest run src/test/global-provider-eligibility.test.ts`
- `deno test --allow-env --allow-read --allow-net supabase/functions/_shared/globalProviderEligibility_handlers_test.ts`
- `deno check supabase/functions/gcp-lifecycle-broadcaster/index.ts supabase/functions/reconcile-upstream-lifecycle/index.ts`

SQL and handler fixtures are synthetic. They cover global ANY across organizations,
explicit suspension, exact instance, disabled enrollment, stale/conflicting
assertions, concurrency, rollback, legacy replay, and rejection of HTTP200 without
an eligibility receipt. No production source query is part of these tests.

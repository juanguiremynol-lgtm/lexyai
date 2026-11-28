# Negative PP monitor reconciliation

`finish_daily_update` accepts a fenced terminal status. Legacy publication
handlers can finish a recent window as `DONE` before the monitor rejects the
incomplete daily plan. This leaves contradictory aggregate evidence.

The migration adds a negative reconciliation at the existing authoritative
`finish_public_monitor_item` boundary. It does not create a positive completion
protocol, queue, table, extraction or scheduler.

The helper accepts only the exact stored monitor result and its accepted
lease, for a PP monitor and an enabled `publicaciones`/`PUBS` enrollment. It
requires all of the following:

- The monitor result names the same work item and the cycle's exact nonempty
  daily trace, with no SAMAI-only scope.
- Both the PP window and native run explicitly report an incomplete daily
  plan, while the recent observation is complete.
- The native daily run UUID matches the reported native run, both windows
  agree and cover the required recent floor through the monitor day.
- The original source observation is identical in both evidence paths and
  belongs to that Bogotá day.
- The original cycle fence is present. Its admission and completion cannot
  be newer than the monitor receipt being reconciled.

A valid negative receipt calls the existing token-fenced `finish_daily_update`
with `PARTIAL/PP_DAILY_PLAN_UNVERIFIED` and appends a bounded audit of the prior
gate and original observation. No judicial rows, source clocks, fingerprints,
retry attempts are changed. Replaying an existing terminal receipt does not
edit its monitor result. Future accepted PP monitor finishes add a reserved
operational receipt to that result; the hook reconstructs its immutable
acceptance time and hashes, ignoring any caller-supplied reserved metadata.
A PENDING replay must match those stored body/lease hashes and fixed time;
it cannot lower a later completion by renewing a clock. Exact replay does not advance
the reconciliation timestamp. Missing, stale, contradictory, deduplicated or
unrelated receipts produce no change.

The helper never certifies a complete plan or persistence. A complete-plan
result follows the existing path unchanged. ACTS and monitors/enrollments from
other providers are unchanged. This patch resolves negative contradictions;
it is not an independent source or incorporation verification.

The ordinary caller awaits the Edge handler's timeline/gate write before
finishing the monitor item. The hook relies on that established ordering;
it does not redesign `finish_daily_update` or authorize arbitrary later
service-role overwrites. The native and monitor evidence remain authoritative
when later positive certification is reviewed.

Installation checks the exact deployed monitor and canonical daily finisher
definition MD5 before adding the hook. Reinstallation also requires the exact
tested hooked definition; a retained marker alone is insufficient. An unexpected
concurrent function revision fails installation instead of replacing it.
Installation is repeatable. Existing function ACLs
and signature are preserved; the new helper is executable only by service role.

The matching rollback removes only the verified hook. It retains corrected
negative evidence and does not manufacture historical `DONE` states.

Regression tests use an isolated PostgreSQL database and synthetic matters:
`supabase/tests/pp_monitor_daily_plan_reconciliation_test.py`. Production reads
and any reviewed canonical replay belong in private evidence, never this
public repository.

`supabase/release/pp_negative_monitor_reconciliation_acceptance.sql` provides
an opt-in replay and read-back transaction fragment. Run it in the same reviewed
REPEATABLE READ transaction as installation and migration registration, with
service-role authority and an explicit expected target count. It checks exact
traces, snapshots protected evidence, reconciles stored terminal receipts,
and verifies a second replay changes nothing. Fence values remain in temporary
tables inside the database. A separate temporary aggregate receipt survives
COMMIT so the caller can then read `pp_negative_receipt.receipt`; no work item,
radicado, token or document content is exported. The default is a dry run.

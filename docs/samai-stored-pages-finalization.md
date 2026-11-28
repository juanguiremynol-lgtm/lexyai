# Stored SAMAI ingestion and finalization

This release changes stored ingestion only. It creates no scraper, queue,
schedule, source credential or AI call. Fixtures contain synthetic identities.

## Deployment order

1. Publish the read API implementing `samai-stored-act-pages/v1`.
2. Apply only `20261128183000_samai_stored_recovery_finalize.sql` and
   `20261128183100_samai_stored_existing_confirmation.sql` after schema review.
   Both RPCs are service-role-only; existing RLS and provider controls remain.
3. Publish `sync-by-work-item` and `process-retry-queue` with their changed
   shared modules. Include the `syncTimeline` guard that skips a response only
   when both `stored_recovery_finalized` and `timeline_recorded` are true.
4. Verify the stored reader first, then a bounded existing ingestion. Do not
   start a judicial source query for acceptance of this release.

## Ordinary processing

A scheduled CPACA call verifies eligibility and the existing daily admission.
The first stored GET obtains at most ten act projections and a certified global
inventory of native IDs and row versions. It stores a recovery manifest and
page placeholders in the existing `cron_state` namespace. The inventory count
comes from that response, never from a historical audit or a manually supplied
expected count.

The existing ACT retry queue executes one page per invocation. Each next page
is bound to the same case, snapshot version, native source run, observation,
offset, inventory and SHA-256 body. A missing or repeated page, partial source,
connection loss or snapshot change cannot finalize the set. A response larger
than 4 MiB fails explicitly before JSON parsing. The reader's native inventory
reference preserves metadata externalized by the bounded projection.

Intermediate receipts return `SAMAI_STORED_BATCH_PENDING`. The retry queue
defers that existing ingestion without consuming another source attempt. Six
hours from the original preparation is a fixed recovery deadline; expiration
is `SAMAI_STORED_RECOVERY_STALLED`, not success or an automatically renewed
budget. An expired page claim can be taken after three minutes using a
compare-and-set over its original state and update timestamp. A late worker
cannot overwrite the replacement's receipt.

`confirm_samai_stored_act` confirms an existing act only after exact case,
organization, source, fingerprint, date, description and index checks, plus a
JSONB subset check for all incoming document descriptors. It is read-only:
all document variants and the act row version remain unchanged. A mismatch
falls back to canonical enrichment and must not count as a duplicate. Native
inventory references remain in page receipts, avoiding provenance-only updates
that could activate legal-effect triggers.

## Canonical finalization

The last page invokes `finalize_samai_stored_recovery`. A separate authenticated
`_samai_stored_batch: {mode: "finalize", run: "<recovery-uuid>", observed_day:
"<original-Bogota-day>"}` can reconcile existing verified receipts without
reapplying their pages. The normal stored-only envelope still requires
`_scheduled: true`, `_stored_acts_only: true`, `allow_buscar: false` and
`force_refresh: false`.

The RPC locks the matter, manifest, original day's cycle, source attempt and
page receipts; validates the exact contiguous page set, source inventory,
unique references/fingerprints and every active persisted act; and commits all
projections plus the final receipt and timeline entry atomically. It rotates
the old completion tokens, preserves the prior failure privately inside the
manifest, retains the original observation and never creates a current-day
source success from an older observation. Replay returns the same committed
timeline identity without a second insertion. A lost response therefore does
not require reprocessing.

Unresolved hearing reviews leave overall status partial, retain their specific
references and cause, and separately certify source/persistence. They do not
trigger another extraction. Existing retry review handling prevents pointless
retries while keeping the professional review visible.

## Validation and rollback

Targeted Deno tests cover page identity/hash/version, incomplete and oversized
responses, interrupted connections, retry deferral, original observations,
existing identity resolution and persistence uncertainty. The disposable
PostgreSQL suite covers legacy multi-page receipts, replay, forced concurrent
finalization, incomplete sets, duplicate references, changed fingerprints,
fencing, transaction rollback, empty certified sources, pending effects and
pure confirmation of a synthetic 4 MiB inventory with byte hash and row-version
preservation. These are isolated tests, not evidence of productive recovery.

Rollback functions to the previous verified source revisions together. Keep
both additive RPCs and all `cron_state` manifests/receipts while in-flight
recoveries remain. A read-only deployment rollback needs no data restoration.
Do not delete receipts, reverse legal records, reset retry budgets or rewrite
observation dates. Finalization retains its prior projections for a separate,
reviewed reconciliation if a data-level reversal is ever required.

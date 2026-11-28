# Application evidence verdict repair

Base: `6dd1463ef70552ada27a5146cb58360cddb76659`. This change contains no case inventory, judicial identifiers or source documents.

## Corrected defects

- `scheduled-alert-evaluator` previously returned `ok:true` after notification RPC/read errors. It now reports `ok:false`, `status:PARTIAL`, HTTP 207 and the existing separate error counters. Successful RPC calls remain accepted requests, not proven notification inserts; no emails are claimed.
- Its cheap precheck previously coerced PostgREST's resolved `{error,count:null}` to zero and could return a false successful no-op. Only two successful, explicit zero counts can skip evaluation.
- The synchronization wrapper previously sealed PP's daily channel as DONE after a complete recent-window response even when the required daily plan was partial or unknown. The recorder and fenced daily completion now use the same PP-aware verdict: `PP_DAILY_WINDOW_UNVERIFIED` or `PP_DAILY_PLAN_UNVERIFIED`, preserving window evidence, counts, source observation and source-query status.
- PP's sanitized native `plan_diario.motivo_parcial` is propagated as `pp_window.daily_plan_reason`; arbitrary text and URLs are rejected.
- The detail banner, timeline and MCP matter reader previously treated a complete recent PP window as daily success. They now retain the scoped result while requiring a complete daily plan. The integrated candidate was MCP 0.8.5. The audit follow-up uses marker `mcp-rev-0-8-6` and regenerates the artifact through the project SDK.
- The incremental MCP feed now uses the issues reader's PP completeness criteria for row status, counts and history. Both show qualified checks across their historical window. The detail's `verified_success` additionally checks current source observation. The original observation remains independent of submission and completion times.
- PP display dates now label fixation, ruling and portal publication separately. A ruling or detection date cannot fill an unknown fixation. Canonical NULL values cannot be revived from older raw metadata. This is a presentation change and does not rewrite judicial records.
- The MCP matter summary uses the newest dated active actuación in the stored list and shows the ficha's summary separately. The ficha remains the fallback for matters without a dated actuación.

## Validation

All provider/database calls in regression tests are simulated; no judicial portal was queried and no production notification was emitted.

```sh
vitest run src/test/scheduled-alert-evaluator-counters.test.ts src/test/scheduled-alert-evaluator-payloads.test.ts src/components/work-items/MonitoringEvidenceBanner.test.tsx src/components/work-items/SyncTimelineTab.test.tsx src/lib/mcp/__tests__/sync-check-state.test.ts src/lib/pp-publication-dates.test.ts src/pages/WorkItemDetail/tabs/EstadosTable.test.tsx src/lib/mcp/__tests__/freshness-issues-sql.test.ts
deno test --no-lock --allow-env --allow-net supabase/functions/_shared/syncTimelineVerdict_test.ts supabase/functions/_shared/samaiFreshnessRegression_test.ts supabase/functions/_shared/storedPublicationRead_test.ts
tsc --noEmit -p tsconfig.app.json
tsc --noEmit -p tsconfig.mcp.json
node scripts/build-mcp.mjs
deno run --no-check --allow-all scripts/check-mcp-artifact.ts
npm run build
```

The wrapper regression exercises actual timeline insertion and token-fenced `finish_daily_update` calls with a mocked HTTP database. Complete empty windows with partial/missing plans remain PARTIAL; a complete plan reaches DONE; a claimed complete plan cannot override an incomplete source window. Original observation times remain unchanged. GET-only follow-ups cannot seal a guessed admission.

## Coordinated release

1. Verify installed SQL against the release prerequisites. The SAMAI reader and its three database dependencies are listed in [Stored SAMAI ingestion](samai-stored-pages-finalization.md). Run the guarded [feed freshness install](../supabase/release/mcp_feed_freshness_alignment_install_20261128.sql) and verify the immutable source-manifest migration before publishing their consumers. Preserve migrations already installed with the expected definitions.
2. Publish `sync-by-work-item`, `process-retry-queue`, `sync-publicaciones-by-work-item` and `scheduled-alert-evaluator` from the accepted commit, including their changed shared modules. Record an effective revision or an artifact hash for each function.
3. Publish `gcp-lifecycle-broadcaster` and `reconcile-upstream-lifecycle` after checking the lifecycle SQL prerequisites. Publish `scheduled-daily-sync` and `scheduled-daily-digest` after checking the source-manifest prerequisites.
4. Publish regenerated `mcp`. Verify its public resource marker reports `mcp-rev-0-8-6`, then check the three authenticated freshness surfaces on the same evidence.
5. Publish the matching frontend build. Record the deployed asset revision and verify the portal publication date and separately unknown fixation on Estado 154 in the authenticated work-item UI.
6. Use stored SAMAI inventories first. Reconcile native identities, document evidence and eventual persistence, preserving the original Bogotá observation. Then observe ordinary PP continuation from a complete source plan through application incorporation. Use frozen daily denominators for the seven-day acceptance described in [Seven comparable closed days](seven-day-certification-design-20261128.md).

Keep current authentication, secrets, cron schedules and database ACLs. Coordinate with any concurrent `sync-by-work-item` work. The earlier SUCCESS/DONE database rows are not rewritten by this patch; reconcile them only through verified source evidence and the canonical recovery flow.

Rollback uses the prior compatible function and asset revisions and the guarded [feed freshness rollback](../supabase/release/mcp_feed_freshness_alignment_rollback_20261128.sql). Preserve already frozen daily manifests when reverting the scheduler. If reverting MCP source, regenerate the artifact through the SDK. The deploy and rollback preserve judicial data and record identities. Frontend compilation and source tests do not prove production deployment, signed-in rendering or historical reconciliation.

## Production release evidence — 28 November 2026

- Source correction `4b4b8406329814c1706c9a6e31140be507238fe4`. Published revision `f29ec0e0fcf23eef4c0bf53ca4c324596e3af601` includes Lovable's regenerated manifest and database types. Both have function tree `0c1520dfa7bd358fa1982bd4293c7cfb7519c31d`. The published revision was integrated into `main`.
- Feed SQL verified in production at definition MD5 `a691ef49547c2166c43a3f9d2fe1882c`. The issues reader remains at `a0d73e5dab9bf4a2440b30a5b0ec9a59`. Both run as invoker, with authenticated execute and no anonymous execute.
- App publication receipt `4ea21950-b281-4831-98cb-ed6d88ef53a6`. The custom domain served `/assets/main-eLwmerXX.js`. The live MCP resource advertised `mcp-rev-0-8-6`; authenticated calls confirmed that the partial PP plan stayed pending across detail, issues and feed. The Cornare detail returned the stored actuación of 17 November and separately retained the ficha date of 29 October.
- In the signed-in Publicaciones tab, the Estado 154 and its linked ruling showed a ruling date of 14 October, publication on 24 November and fixation date unavailable.
- Lovable reported the following eight functions deployed in one operation from the verified tree at 19:50:28–19:50:54 UTC (14:50:28–14:50:54 Bogotá). The reported SHA-256 values identify the submitted source and settings. The tool returned no per-function effective revision or deployment ID.

| Function | Submitted source SHA-256 |
| --- | --- |
| `sync-by-work-item` | `664e9c67096c8a4aeae3e3d7cc06848466e9738f35b2fe4ece6f43e3d5f82512` |
| `process-retry-queue` | `8deb2fb6468ab898481d28d387cc102bf6e08a7e3f6f59c9902da3f31d5998f0` |
| `sync-publicaciones-by-work-item` | `990e51bd7dcf63c203a5cd84404e9531d4bdb362e3738fb19fb5e36c2b81ef46` |
| `scheduled-alert-evaluator` | `491bba3ec9bbc6f8abb7513021dd247abb72f3d4ca752769bd1dd8f484c82d88` |
| `gcp-lifecycle-broadcaster` | `3c0fb1f586833fd79698d13a97b7d185789c1e345162ce0ce496ca1e781127f8` |
| `reconcile-upstream-lifecycle` | `ab0fc33a71503b41230da28b7e4aff0646c3961f272a259364bc910b9ad66946` |
| `scheduled-daily-sync` | `30d5bf83ffa2ce1f26523ac01f3a40602ea223439b9cf91788c86bf6959e18d8` |
| `scheduled-daily-digest` | `628bd7b436e93427d84d9c82de296306072d65a2083cb6cc40fc1752b60e7d2e` |

The deployment came after the ordinary retry windows of 28 November. Cornare and EDU were still pending with `WORKER_RESOURCE_LIMIT`; Policía Nacional had a failed current-day attempt with the same cause. Cornare's older 148-reference replay from 20 November has all 15 page rows marked done, but no canonical final receipt, daily source attempt, or native inventory manifest for that older run. It cannot provide today's acceptance evidence. The PP source cut at 12:25 Bogotá had 26 of 58 recent windows complete and zero complete daily plans. The closed application dates from 21–27 November contained zero frozen source manifests. Acceptance still requires new canonical receipts from the scheduled path after publication.

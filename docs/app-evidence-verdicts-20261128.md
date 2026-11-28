# Application evidence verdict repair

Base: `6dd1463ef70552ada27a5146cb58360cddb76659`. This change contains no case inventory, judicial identifiers or source documents.

## Corrected defects

- `scheduled-alert-evaluator` previously returned `ok:true` after notification RPC/read errors. It now reports `ok:false`, `status:PARTIAL`, HTTP 207 and the existing separate error counters. Successful RPC calls remain accepted requests, not proven notification inserts; no emails are claimed.
- Its cheap precheck previously coerced PostgREST's resolved `{error,count:null}` to zero and could return a false successful no-op. Only two successful, explicit zero counts can skip evaluation.
- The synchronization wrapper previously sealed PP's daily channel as DONE after a complete recent-window response even when the required daily plan was partial or unknown. The recorder and fenced daily completion now use the same PP-aware verdict: `PP_DAILY_WINDOW_UNVERIFIED` or `PP_DAILY_PLAN_UNVERIFIED`, preserving window evidence, counts, source observation and source-query status.
- PP's sanitized native `plan_diario.motivo_parcial` is propagated as `pp_window.daily_plan_reason`; arbitrary text and URLs are rejected.
- The detail banner, timeline and MCP matter reader previously treated a complete recent PP window as daily success. They now retain the scoped result while requiring a complete daily plan. The generated MCP artifact was regenerated through the project SDK, with public marker `mcp-rev-0-8-4`; it was not edited manually.
- PP display dates now label fixation, ruling and portal publication separately. A ruling or detection date cannot fill an unknown fixation. Canonical NULL values cannot be revived from older raw metadata. This is a presentation change and does not rewrite judicial records.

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

## Selective release

No deployment or production data repair is performed by this patch. There are no migrations.

1. Publish `sync-publicaciones-by-work-item` with its shared module dependencies.
2. Publish `sync-by-work-item` if deploying the updated shared timeline wrapper with the related batch repair; its SAMAI verdict is unchanged by this PP-only rule.
3. Publish `scheduled-alert-evaluator` with `evaluate.ts` and `payloads.ts`.
4. Publish regenerated `mcp`, then verify its unauthenticated resource metadata reports `mcp-rev-0-8-4` before claiming deployment.
5. Publish the frontend build through its existing supported channel.

Keep current authentication, secrets, cron schedules and database ACLs. Coordinate with any concurrent `sync-by-work-item` work. The earlier SUCCESS/DONE database rows are not rewritten by this patch; reconcile them only through verified source evidence and the canonical recovery flow.

Rollback is the prior deployed function/asset revisions. If reverting source, revert this patch and regenerate the MCP artifact through the SDK. Neither release nor rollback requires deleting or re-keying records. Frontend compilation and source tests do not prove production deployment, signed-in rendering or historical reconciliation.

# MCP daily-plan projection release

Read-only inspection of the actual function returned definition MD5 `91452c517bfcb222155553f7db4d5129`, SECURITY INVOKER, existing ACL and `search_path=public`. This is newer than the older release artifact; the repair preserves the newer expected-source and daily-gap logic.

Prepared, **not applied**:

- `supabase/release/mcp_freshness_plan_install_20261128.sql`
- `supabase/release/mcp_freshness_plan_rollback_20261128.sql`

The install requires that exact input definition and verifies output MD5 `81b5ecf77f67fdf29bce7f85a982d3a9`. It refuses unknown versions, preserves owner, ACL, invoker mode and function config, and is idempotent at the exact target. No data rows are modified. The rollback accepts only the exact target and restores the captured original definition.

The defect was reproduced against a local database: a PP success-shaped row with a complete recent source window and a partial daily plan reported `successful_check=true`. The patch changes the public status to unverified and `successful_check=false`, excludes it from last-success selection, and retains the independently complete recent window and its original observation. A complete empty PP window is successful only when the source and required daily plan are both certified. The sanitized plan blocker remains visible. Existing behavior for other providers is preserved.

Regression invocation:

```sh
python3 supabase/tests/mcp_freshness_plan_projection_20261128.py --port 55439
```

The test creates and removes its own temporary database on a local Unix socket. It verifies baseline reproduction, partial/missing plan rejection, source-partial rejection, valid empty acceptance, RLS visibility, caller rejection, unchanged observation, ACL/owner/config/invoker preservation, replay, rollback and rejection of unknown versions. The fixture contains only the captured generic function definition; no case rows or judicial documents. Base64 preserves the original definition's mixed LF/CRLF bytes so that rollback can reproduce its exact hash; decode the fixture to review that SQL.

The authenticated PP refresh control also now calls the existing `sync-publicaciones-by-work-item` application endpoint with only `work_item_id`, through the user's normal session. It sends no force, scheduled/internal flags, credentials or provider URL. The server owns authorization and daily admission. Partial, pending, deduplicated and error replies are not shown as a complete query. No function was invoked during tests.

Apply the release SQL only through the authorized database channel, rechecking the live input hash immediately beforehand. Source merge or frontend publication does not apply this SQL or publish Edge Functions.

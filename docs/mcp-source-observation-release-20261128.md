# Original observation in MCP freshness

The previous PP-plan repair leaves `last_success_at` using the timeline ingestion clock. A stored recovery completed later can therefore display a recent successful check although its source observation is older. This patch changes only that aggregate to a valid, timezone-qualified, non-future `metadata.source_observed_at`. Missing or invalid evidence remains null; no ingestion-time fallback is allowed.

Apply `supabase/release/mcp_freshness_source_observation_install_20261128.sql` only after the PP-plan patch. The exact accepted definition MD5 is `81b5ecf77f67fdf29bce7f85a982d3a9`; the resulting MD5 must be `a0d73e5dab9bf4a2440b30a5b0ec9a59`. Both scripts are idempotent and reject other definitions. They preserve ACL, owner, search path and SECURITY INVOKER and change no judicial rows.

Rollback: `supabase/release/mcp_freshness_source_observation_rollback_20261128.sql`, which returns exactly to the previous plan-aware definition without undoing that repair.

Validation: `python3 supabase/tests/mcp_freshness_plan_projection_20261128.py --port 55439` passed against an isolated PostgreSQL 16 database. It covers historical recovery, invalid/impossible/future/missing observation, partial plans, certified empty results, ACL/RLS and idempotent install/rollback. Production application is performed separately by the authorized operator.

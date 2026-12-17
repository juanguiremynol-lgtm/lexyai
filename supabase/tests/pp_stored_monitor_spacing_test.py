"""Run with PP_PLAN_TEST_DSN pointing at a fresh disposable local database.
The fixture refuses remote hosts and blocks any write to legal records.
"""
import unittest
import pp_monitor_daily_plan_reconciliation_test as fixture

ROOT = fixture.ROOT / "supabase"
sql = fixture.sql
INSTALL = (ROOT / "release/pp_stored_monitor_spacing_20261217.sql").read_text()
ROLLBACK = (ROOT / "release/pp_stored_monitor_spacing_rollback_20261217.sql").read_text()
SIGNATURE = "public.finish_public_monitor_item(uuid,uuid,uuid,boolean,boolean,text,jsonb)"
CODE = "PP_DAILY_WINDOW_UNVERIFIED"
DELTA = {
    "work_item_id": fixture.WI, "provider_used": "publicaciones", "delta": True,
    "source_query_attempted": False, "ok": False, "partial": True, "source_complete": False,
    "persistencia_completa": True, "pp_window_confirmed": False, "code": CODE, "error_code": CODE,
    "result_code": "PENDING_UPSTREAM", "inserted_count": 0, "changed_rows": 0, "verified_count": 0,
    "withheld_count": 0, "errors": [],
    "monitor_evidence": {"channel": "publicaciones", "attributed": True,
                         "daily_plan_verified": False, "recent_window_verified": False},
}


def definition():
    return sql(f"SELECT pg_get_functiondef('{SIGNATURE}'::regprocedure)").stdout


class StoredMonitorSpacing(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixture.PpPlanReconciliation.setUpClass()
        sql((ROOT / "migrations/20261130231000_pp_monitor_rate_limit_receipt.sql").read_text())
        sql("CREATE SCHEMA cron; CREATE TABLE cron.job(jobname text,schedule text,active boolean);"
            "INSERT INTO cron.job VALUES ('andromeda-public-estados-resume','1-59/5 12-17 * * *',true)")
        cls.original = definition()

    def setUp(self):
        self.row = fixture.PpPlanReconciliation()
        self.row.setUp()
        sql(self.original)
        self.admission = self.row.cycle()

    def claim(self, attempts=1):
        sql(f"UPDATE estados_monitor_run_items SET status='CLAIMED',claimed_at=now(),"
            f"attempts={attempts},finished_at=null")

    def deliver(self, attempts=1, expected="PENDING", **changes):
        self.claim(attempts)
        result = DELTA | changes
        self.assertEqual(self.row.hook(result=result, retryable=True, code=CODE).stdout.strip(), 't')
        status, delay, count = sql("SELECT status,round(extract(epoch from next_attempt_at-now())),"
                                   "attempts FROM estados_monitor_run_items").stdout.strip().split('|')
        self.assertEqual((status, int(count)), (expected, attempts))
        self.assertEqual(self.row.cycle(), self.admission)
        return int(delay)

    def install(self):
        sql("SET cron.timezone='UTC';" + INSTALL)

    def simulate_clock(self, clock):
        # Control only the time of day in the test definition, preserving
        # transaction clocks and real lease checks. Never applied at release.
        sql(self.patched.replace("(now() AT TIME ZONE 'America/Bogota')::time", f"time '{clock}'"))

    def test_preserves_budget_and_makes_a_late_receipt_reachable(self):
        self.assertAlmostEqual(self.deliver(), 30, delta=2)
        self.assertAlmostEqual(self.deliver(2), 60, delta=2)
        self.install()
        self.patched = definition()
        self.simulate_clock("07:20")
        self.assertAlmostEqual(self.deliver(), 1200, delta=2)
        self.assertAlmostEqual(self.deliver(2), 7200, delta=2)
        self.deliver(3, "FAILED")
        self.simulate_clock("12:30")
        self.assertAlmostEqual(self.deliver(2), 900, delta=2)
        self.simulate_clock("12:40")
        self.assertAlmostEqual(self.deliver(2), 60, delta=2)

    def test_excludes_real_partial_reads_conflicts_and_uncertain_commits(self):
        self.install()
        self.patched = definition()
        self.simulate_clock("07:20")
        for change in [dict(source_query_attempted=True), dict(withheld_count=1), dict(persistencia_completa=False),
                       dict(errors=["incomplete"]), dict(commit_uncertain=True), dict(work_item_id="other"),
                       dict(provider_used="samai_estados"), dict(changed_rows=1), dict(trace_source="CLOUD_DELTA")]:
            self.assertAlmostEqual(self.deliver(**change), 30, delta=2)
        self.claim()
        self.assertEqual(self.row.hook(result=DELTA, retryable=True, lease=fixture.TOKEN, code=CODE).stdout.strip(), 'f')
        self.assertEqual(sql("SELECT status FROM estados_monitor_run_items").stdout.strip(), "CLAIMED")

    def test_same_monitor_can_claim_and_seal_a_later_verified_receipt_once(self):
        self.install()
        self.patched = definition()
        self.simulate_clock("07:20")
        self.deliver()
        claim = f"SELECT lease_token FROM public.claim_public_monitor_items('{fixture.RUN}','publicaciones',1)"
        self.assertEqual(sql(claim).stdout.strip(), "")
        # Advance the local fixture, without changing its run, attempts or admission.
        sql("UPDATE public.estados_monitor_run_items SET next_attempt_at=now()-interval '1 second'")
        token = sql(claim).stdout.strip()
        self.assertTrue(token and token != fixture.LEASE)
        observed = self.row.observed
        accepted = {
            **DELTA, "ok": True, "partial": False, "error_code": None, "source_complete": True,
            "source_observed_at": observed, "code": "PP_DELTA_CONFIRMED", "result_code": "SUCCESS_EMPTY",
            "trace_source": "CLOUD_DELTA", "pp_window_confirmed": True,
            "pp_window": {"to": self.row.day, "daily_plan_complete": True, "outcome": "SUCCESS_EMPTY"},
            "backend_trace": {"backend_run_id": fixture.BACKEND, "intento_observado_en": observed,
                              "consulta_completa": True, "consulta_completa_plan_diario": True},
            "monitor_evidence": {"channel": "publicaciones", "attributed": True,
                                 "daily_plan_verified": True, "recent_window_verified": True},
        }
        seal = f"SELECT public.finish_public_monitor_item('{fixture.RUN}','{fixture.WI}','{token}'," \
               f"true,false,NULL,{fixture.literal(accepted)})"
        self.assertEqual(sql(seal).stdout.strip(), "t")
        self.assertEqual(sql(seal).stdout.strip(), "f")
        self.assertEqual(sql("SELECT status,attempts,result->>'source_observed_at' FROM estados_monitor_run_items")
                         .stdout.strip(), f"SUCCESS|2|{observed}")
        self.assertEqual(self.row.cycle(), self.admission)

    def test_guard_idempotence_and_exact_rollback(self):
        self.assertIn("PP_SPACING_VERIFY_RESUME_WINDOW", sql("SET cron.timezone='Other';"+INSTALL, False).stderr)
        self.install()
        before = definition()
        self.install()
        self.assertEqual(before, definition())
        sql(ROLLBACK)
        sql(ROLLBACK)
        self.assertEqual(self.original, definition())
        self.assertEqual(self.row.cycle(), self.admission)
        self.assertEqual(fixture.PpPlanReconciliation.original_monitor_acl,
                         sql(f"SELECT proacl::text FROM pg_proc WHERE oid='{SIGNATURE}'::regprocedure").stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)

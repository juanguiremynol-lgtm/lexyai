"""Run with Python 3 + psycopg2 + PostgreSQL binaries, as an unprivileged user.

Isolated PostgreSQL on a fresh private socket. No project credentials or network.
"""
from datetime import datetime, timezone
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
import uuid

import psycopg2
from psycopg2.extras import Json

RELEASE = Path(__file__).resolve().parents[1] / "release"
INSTALL = (RELEASE / "act_delta_clock_guard_20261217.sql").read_text()
REMOVE = (RELEASE / "act_delta_clock_guard_rollback_20261217.sql").read_text()
SCHEMA = """
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE TABLE work_items (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, radicado text,
  lifecycle_state text DEFAULT 'ACTIVE', deleted_at timestamptz,
  scraping_enabled boolean DEFAULT true, monitoring_enabled boolean DEFAULT true
);
CREATE TABLE work_item_acts (
  id uuid PRIMARY KEY, work_item_id uuid REFERENCES work_items, organization_id uuid,
  source text, source_radicado text, is_archived boolean DEFAULT false,
  last_seen_at timestamptz DEFAULT now(), updated_at timestamptz,
  act_date date, description text, raw_data jsonb, documentos jsonb, hash_fingerprint text
);
CREATE TABLE cron_state (key text PRIMARY KEY, value jsonb, updated_at timestamptz DEFAULT now());
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
CREATE TRIGGER touch BEFORE UPDATE ON work_item_acts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER touch BEFORE UPDATE ON cron_state FOR EACH ROW EXECUTE FUNCTION set_updated_at();
GRANT SELECT, UPDATE ON work_item_acts TO authenticated, service_role;
GRANT SELECT, UPDATE ON cron_state TO service_role;
GRANT SELECT ON work_items TO service_role;
"""


def uid():
    return str(uuid.uuid4())


class ClockGuard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pg = Path(subprocess.check_output(["pg_config", "--bindir"], text=True).strip())
        folder = TemporaryDirectory(prefix="delta-pg-")
        cls.addClassCleanup(folder.cleanup)
        sock = folder.name
        data = sock + "/db"

        def run(*cmd):
            subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)

        run(pg / "initdb", "-D", data, "-U", "postgres", "-A", "trust", "--no-sync")
        ctl = (pg / "pg_ctl", "-D", data)
        run(*ctl, "-l", sock + "/pg.log", "-o", f"-h '' -k {sock} -p 55471 -F", "start")
        cls.addClassCleanup(run, *ctl, "-m", "fast", "stop")
        cls.conn = dict(host=sock, user="postgres", port=55471, dbname="postgres")
        cls.db = psycopg2.connect(**cls.conn)
        cls.addClassCleanup(cls.db.close)
        cls.db.autocommit = True
        cls.cur = cls.db.cursor()
        cls.cur.execute(SCHEMA + INSTALL)

    def setUp(self):
        self.cur.execute("ROLLBACK; RESET ROLE; TRUNCATE cron_state,work_item_acts,work_items")
        self.seed()

    def seed(self, source="cpnu"):
        self.w, self.o, self.a, self.b = uid(), uid(), *sorted([uid(), uid()])
        self.cur.execute("INSERT INTO work_items(id,organization_id,radicado) VALUES (%s,%s,repeat('0',23))",
                         (self.w, self.o))
        for i in (self.a, self.b):
            self.cur.execute("""
                INSERT INTO work_item_acts(id,work_item_id,organization_id,source,source_radicado,
                  updated_at,act_date,description,raw_data,documentos,hash_fingerprint)
                VALUES (%s,%s,%s,%s,repeat('0',23),'2020-01-01 00:00:00.999999Z',
                '2020-01-01','test','{}','[]',%s)""", (i, self.w, self.o, source, uid()))
        self.key = f"delta_verified_v1:{self.w}:{source}"
        self.base = dict(organization_id=self.o, radicado="0"*23, source=source, verified=True,
                         revision="14", observed="2020-01-02T10:00:00Z", run=uid(), signature=self.signature())
        self.cur.execute("INSERT INTO cron_state(key,value) VALUES (%s,%s)", (self.key, Json(self.base)))

    def signature(self):
        self.cur.execute("SELECT id,updated_at FROM work_item_acts WHERE work_item_id=%s "
                         "AND NOT is_archived ORDER BY updated_at DESC,id DESC", (self.w,))
        rows = self.cur.fetchall()
        i, stamp = rows[0]
        millis = (stamp-datetime(1970,1,1,tzinfo=timezone.utc)) // datetime.resolution // 1000
        return f"{len(rows)}/{i}/{millis}"

    def value(self):
        self.cur.execute("SELECT value FROM cron_state WHERE key=%s", (self.key,))
        return self.cur.fetchone()[0]

    def touch(self, changes="last_seen_at=now()"):
        self.cur.execute("UPDATE work_item_acts SET "+changes+" WHERE id=%s", (self.a,))

    def test_before_and_after_rollback(self):
        self.cur.execute(REMOVE)
        try:
            self.touch()
            self.assertEqual(self.value(), self.base)
            self.assertNotEqual(self.signature(), self.base["signature"])
        finally:
            self.cur.execute(INSTALL)
        self.touch()
        self.assertEqual(self.value(), self.base, "must never promote a stale cursor")

    def test_service_clock_only_replay_keeps_evidence(self):
        for source in ("cpnu", "samai"):
            self.seed(source)
            self.cur.execute("SET ROLE service_role")
            for _ in range(2):
                self.cur.execute("SELECT pg_sleep(0.003)")
                self.touch()
                self.assertNotEqual(self.signature(), self.base["signature"])
                self.assertEqual(self.value(), dict(self.base, signature=self.signature()))
            self.cur.execute("RESET ROLE")

    def test_client_without_cron_access_can_update(self):
        self.cur.execute("SET ROLE authenticated")
        self.touch()
        self.cur.execute("RESET ROLE")
        self.assertNotEqual(self.signature(), self.base["signature"])
        self.assertEqual(self.value(), self.base)

    def test_row_content_must_match_exactly(self):
        for change in ("act_date=act_date+1", "raw_data='[1]'", "documentos='[1]'",
                       "hash_fingerprint='changed'", "description=NULL", "is_archived=true",
                       "source_radicado=repeat('1',23)", "source='manual'"):
            with self.subTest(change=change):
                self.seed()
                self.touch(change)
                self.assertEqual(self.value(), self.base)

    def test_other_edits_in_same_transaction(self):
        for change in ("description='changed'", "raw_data='[1]'", "is_archived=true"):
            for other in (True, False):
                self.seed()
                self.cur.execute("BEGIN")
                self.touch()
                self.cur.execute("UPDATE work_item_acts SET "+change+" WHERE id=%s",
                                 (self.b if other else self.a,))
                self.cur.execute("COMMIT")
                self.assertEqual(self.value(), self.base)

    def test_bad_evidence(self):
        for patch in (dict(revision="1.5"), dict(verified=False), dict(signature="stale"),
                      dict(organization_id=uid()), dict(radicado="1"*23), dict(source="samai")):
            self.seed()
            original = dict(self.base, **patch)
            self.cur.execute("UPDATE cron_state SET value=%s WHERE key=%s", (Json(original), self.key))
            self.touch()
            self.assertEqual(self.value(), original)

    def test_same_millisecond_fails_closed(self):
        self.a, self.b = self.b, self.a  # the touched UUID wins an updated_at tie
        self.cur.execute("BEGIN")
        self.cur.execute("UPDATE work_item_acts SET description='changed' WHERE id=%s", (self.b,))
        # A previous writer saw the same millisecond and already moved the signature.
        self.cur.execute("UPDATE cron_state SET value=value||%s WHERE key=%s",
                         (Json(dict(signature=self.signature())), self.key))
        proof = self.value()
        self.touch()
        self.cur.execute("COMMIT")
        self.assertNotEqual(self.signature(), proof["signature"])
        self.assertEqual(self.value(), proof)

    def test_multiple_touches_of_same_scope_are_not_independent(self):
        self.cur.execute("UPDATE work_item_acts SET last_seen_at=now()")
        self.assertEqual(self.value(), self.base)

    def test_disabled_matter(self):
        self.cur.execute("UPDATE work_items SET scraping_enabled=false")
        self.touch()
        self.assertEqual(self.value(), self.base)

    def test_inflight_judicial_writer_prevents_signature_renewal(self):
        other = psycopg2.connect(**self.conn)
        self.addCleanup(other.close)
        other.cursor().execute("UPDATE work_item_acts SET description='changed' WHERE id=%s", (self.b,))
        self.cur.execute("SET lock_timeout='250ms'")
        self.touch()
        other.commit()
        self.assertEqual(self.value(), self.base)

    def test_concurrent_baseline_writer_is_not_blocked_or_overwritten(self):
        other = psycopg2.connect(**self.conn)
        self.addCleanup(other.close)
        other.cursor().execute("UPDATE cron_state SET value=value||'{\"revision\":\"99\"}'::jsonb")
        self.cur.execute("SET lock_timeout='250ms'")
        self.touch()
        other.commit()
        self.assertEqual(self.value(), dict(self.base, revision="99"))


if __name__ == "__main__":
    unittest.main()

import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from staudy import db
from staudy.accounts import FEEDBACK_WITH_TEST, feedback_record, password_hash


class FeedbackWithdrawalMigrationTest(unittest.TestCase):
    def test_v12_and_v13_records_remain_submitted_after_v14(self):
        settings = db.database_settings()
        if settings["host"] != "127.0.0.1" or not settings["database"].startswith("staudy_python_test"):
            self.skipTest("Use an isolated staudy_python_test database on 127.0.0.1")
        history = """SELECT installed_rank,version,script,checksum,success FROM flyway_schema_history
            ORDER BY installed_rank"""
        for previous in (12, 13):
            with self.subTest(previous=previous):
                schema = f"staudy_python_test_feedback_v{previous}_{uuid4().hex[:10]}"
                with db.transaction() as session:
                    session.run(f"CREATE DATABASE {schema}")
                try:
                    with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
                        "STAUDY_DB_URL": f"mysql://127.0.0.1:{settings['port']}/{schema}",
                        "STAUDY_DB_USER": settings["user"], "STAUDY_DB_PASSWORD": settings["password"],
                    }):
                        target = Path(root) / "migrations"
                        target.mkdir()
                        for version in range(1, previous + 1):
                            migration = next((db.BASE / "migrations").glob(f"V{version}__*.sql"))
                            shutil.copyfile(migration, target / migration.name)
                        with patch.object(db, "BASE", Path(root)):
                            db.migrate()
                        owner, general_id, report_id, test_id, question_id, round_id = (db.uid() for _ in range(6))
                        with db.transaction() as session:
                            session.run("INSERT INTO users(id,account,password_hash,role) VALUES(%s,%s,%s,'USER')",
                                        owner, "feedback-migration", password_hash("Fixture!Migration9"))
                            session.run("""INSERT INTO user_feedback(id,submitter_id,request_key,content)
                                VALUES(%s,%s,%s,%s)""", general_id, owner, db.uid(), "Legacy feedback")
                            session.run("""INSERT INTO user_feedback(id,submitter_id,request_key,content,report_category,
                                report_description,report_test_id,report_question_id,report_round_id,report_round_no,
                                report_position) VALUES(%s,%s,%s,%s,'SOURCE',%s,%s,%s,%s,3,4)""",
                                        report_id, owner, db.uid(), "Legacy report", "Legacy report", test_id, question_id, round_id)
                            before = session.all(history)
                        db.migrate()
                        db.migrate()
                        with db.transaction() as session:
                            after = session.all(history)
                            self.assertEqual(after[:previous], before)
                            self.assertEqual([row["version"] for row in after[previous:]],
                                             [str(i) for i in range(previous + 1, 16)])
                            self.assertTrue(all(row["success"] for row in after))
                            rows = [feedback_record(row) for row in session.all(
                                "SELECT f.*,t.id active_test_id " + FEEDBACK_WITH_TEST + " WHERE f.submitter_id=%s", owner)]
                        self.assertEqual({row["kind"] for row in rows}, {"GENERAL", "QUESTION_REPORT"})
                        self.assertTrue(all(row["status"] == "SUBMITTED" and row["withdrawnAt"] is None for row in rows))
                        general = next(row for row in rows if row["kind"] == "GENERAL")
                        report = next(row for row in rows if row["kind"] == "QUESTION_REPORT")
                        self.assertEqual(general["content"], "Legacy feedback")
                        self.assertEqual((report["content"], report["questionReport"]["description"],
                                          report["questionReport"]["testId"], report["questionReport"]["originalPosition"]),
                                         ("Legacy report", "Legacy report", db.uuid_text(test_id), 4))
                finally:
                    with db.transaction() as session:
                        session.run(f"DROP DATABASE {schema}")

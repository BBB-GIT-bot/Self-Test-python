import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from staudy import db
from staudy.accounts import FEEDBACK_WITH_TEST, feedback_record, password_hash


class QuestionReportMigrationTest(unittest.TestCase):
    def test_v10_feedback_is_read_as_general_after_v11(self):
        settings = db.database_settings()
        if not settings["database"].startswith("staudy_python_test"):
            self.skipTest("Set STAUDY_DB_URL to an isolated database prefixed with staudy_python_test")
        name = "staudy_python_test_v10_" + uuid4().hex[:12]
        with db.transaction() as session:
            session.run(f"CREATE DATABASE {name}")
        source = db.BASE / "migrations"
        try:
            with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
                "STAUDY_DB_URL": f"mysql://{settings['host']}:{settings['port']}/{name}",
                "STAUDY_DB_USER": settings["user"], "STAUDY_DB_PASSWORD": settings["password"],
            }):
                migrations = Path(root) / "migrations"
                migrations.mkdir()
                for version in range(1, 11):
                    script = next(source.glob(f"V{version}__*.sql"))
                    shutil.copyfile(script, migrations / script.name)
                with patch.object(db, "BASE", Path(root)):
                    db.migrate()
                owner, feedback = db.uid(), db.uid()
                history = """SELECT version,script,checksum,success FROM flyway_schema_history
                    ORDER BY installed_rank"""
                with db.transaction() as session:
                    original_history = session.all(history)
                    session.run("INSERT INTO users(id,account,password_hash,role) VALUES(%s,%s,%s,'USER')",
                                owner, "old-fixture", password_hash("Synthetic!V10"))
                    session.run("INSERT INTO user_feedback(id,submitter_id,request_key,content) VALUES(%s,%s,%s,%s)",
                                feedback, owner, db.uid(), "V10 合成反馈")
                db.migrate()
                db.migrate()
                with db.transaction() as session:
                    upgraded = session.all(history)
                    self.assertEqual(upgraded[:len(original_history)], original_history)
                    self.assertEqual((upgraded[10]["version"], upgraded[10]["success"]), ("11", 1))
                    record = feedback_record(session.one(
                        "SELECT f.*,t.id active_test_id " + FEEDBACK_WITH_TEST + " WHERE f.id=%s", feedback))
                self.assertEqual((record["id"], record["content"], record["kind"], record["questionReport"]),
                                 (db.uuid_text(feedback), "V10 合成反馈", "GENERAL", None))
        finally:
            with db.transaction() as session:
                session.run(f"DROP DATABASE {name}")

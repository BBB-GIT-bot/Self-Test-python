import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import UUID, uuid4

import pymysql

import test_application
from staudy.db import database_settings, fingerprint, transaction
from staudy.operations import INCOMPLETE, backup, verify_file


class AccountDeletionRecoveryTest(unittest.TestCase):
    def create_schema(self, label):
        name = f"staudy_python_test_u3_{label}_{uuid4().hex[:10]}"
        with transaction() as db:
            db.run(f"CREATE DATABASE {name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin")
        settings = database_settings()
        self.addCleanup(self.drop_schema, settings, name)
        return f"mysql://{settings['host']}:{settings['port']}/{name}", name

    def drop_schema(self, settings, name):
        with pymysql.connect(**settings, autocommit=True) as connection, connection.cursor() as cursor:
            cursor.execute(f"DROP DATABASE {name}")

    def restore(self, root, label, manifest, journal, error=None):
        url, schema = self.create_schema(label)
        originals = root / (label + "-originals")
        environment = dict(os.environ, STAUDY_DB_URL=url, STAUDY_STORAGE_DIR=str(originals),
                           STAUDY_DELETION_JOURNAL_DIR=str(journal), STAUDY_API_ADDRESS="127.0.0.1", STAUDY_API_PORT="0")
        command = [sys.executable, "-m", "staudy"]
        completed = subprocess.run([*command, "restore", manifest["batchId"]], env=environment,
                                   capture_output=True, text=True, timeout=90)
        if error:
            self.assertNotEqual(completed.returncode, 0)
            self.assertIn(error, completed.stderr)
            self.assertTrue((originals / INCOMPLETE).is_file())
            startup = subprocess.run([*command, "serve"], env=environment, capture_output=True, text=True, timeout=20)
            self.assertIn("Restore incomplete", startup.stderr)
            self.assertNotEqual(startup.returncode, 0)
        else:
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertFalse((originals / INCOMPLETE).exists())
        return originals, environment, schema

    def assert_no_relogin(self, environment, target, code, deleted_at):
        script = """
import sys
from test_application import TabClient, ApplicationTest, model_stub
from staudy.app import create_app

account, target, expected, deleted_at = sys.argv[1:]
case = ApplicationTest()
app = create_app(model_stub)
case.app = app
with TabClient(app) as case.admin:
    case.csrf(case.admin, "python_fixture_admin", "Ready!Python9")
    matches = [u for u in case.send(case.admin, "GET", "/admin/users")["items"] if u["id"] == target]
    assert len(matches) == 1 and matches[0]["accountStatus"] == "DELETED"
    assert matches[0]["deletedAt"] == deleted_at
    assert case.send(case.admin, "DELETE", "/admin/users/" + target)["deletedAt"] == deleted_at
    tab = TabClient(app)
    try:
        login = case.send(tab, "POST", "/auth/login", 401, {"account": account, "password": "Learner!Python8"})
        assert login["code"] == expected
        new = case.send(case.admin, "POST", "/admin/invitations", 201, keyed=True)
        registration = case.send(tab, "POST", "/auth/register", 409, {
            "account": account, "password": "Learner!Python8", "passwordConfirmation": "Learner!Python8",
            "invitationCode": new["code"]})
        assert registration["code"] == "ACCOUNT_EXISTS"
    finally:
        tab.close()
"""
        paths = os.pathsep.join((str(Path.cwd()), str(Path(__file__).resolve().parent)))
        check = subprocess.run([sys.executable, "-c", script, target["account"], target["id"], code, deleted_at],
                               env=dict(environment, PYTHONPATH=paths),
                               capture_output=True, text=True, timeout=40)
        self.assertEqual(check.returncode, 0, check.stderr)

    def test_u3_account_and_test_deletion_replay_and_restore_fail_closed(self):
        settings = database_settings()
        if settings["host"] != "127.0.0.1" or not settings["database"].startswith("staudy_python_test"):
            self.skipTest("Use an isolated staudy_python_test schema on 127.0.0.1")
        url, _ = self.create_schema("source")
        database = patch.dict(os.environ, {"STAUDY_DB_URL": url})
        database.start()
        self.addCleanup(database.stop)
        case = test_application.ApplicationTest()
        self.addCleanup(case.doCleanups)
        case.setUp()
        root = Path(os.environ["STAUDY_STORAGE_DIR"]).parent
        journal = Path(os.environ["STAUDY_DELETION_JOURNAL_DIR"])
        before_registration = backup()
        target_tab, target = case.learner("recover-removed")
        other, other_user = case.learner("recover-kept")
        retained = case.file_fixture(target_tab, "Keep original for deleted account")
        removed = case.file_fixture(other, "Remove an unrelated test")
        case.send(target_tab, "POST", "/feedback", 201, {"content": "Archived account feedback"}, keyed=True)
        before_deletion = backup()
        deleted = case.delete_user_fixture(target)
        removed_test = case.send(other, "DELETE", f"/tests/{removed['id']}", 202)
        case.wait_for(other, f"/jobs/{removed_test['jobId']}", lambda job: job["status"] == "SUCCEEDED")
        after_deletion = backup()
        records = {item["path"]: item for item in before_deletion["originals"]}
        kept = next(item for key, item in records.items() if key.startswith(target["id"] + "/"))
        dropped = next(item for key, item in records.items() if key.startswith(other_user["id"] + "/"))

        originals, environment, schema = self.restore(root, "before", before_deletion, journal)
        verify_file(originals / kept["path"], kept["size"], kept["sha256"])
        self.assertFalse((originals / dropped["path"]).exists())
        self.assert_no_relogin(environment, target, "ACCOUNT_UNAVAILABLE", deleted["deletedAt"])
        with pymysql.connect(**dict(database_settings(), database=schema), binary_prefix=True) as connection:
            with connection.cursor() as cursor:
                cursor.execute("SELECT id FROM tests WHERE id=%s AND user_id=%s",
                               (UUID(retained["id"]).bytes, UUID(target["id"]).bytes))
                self.assertEqual(cursor.fetchone()[0], UUID(retained["id"]).bytes)
                cursor.execute("SELECT used_by FROM invitations WHERE used_by=%s", (UUID(target["id"]).bytes,))
                self.assertEqual(cursor.fetchone()[0], UUID(target["id"]).bytes)
                cursor.execute("SELECT content FROM user_feedback WHERE submitter_id=%s", (UUID(target["id"]).bytes,))
                self.assertEqual(cursor.fetchone()[0], "Archived account feedback")
                cursor.execute("SELECT cleaned_at FROM test_deletions WHERE test_id=%s", (UUID(removed["id"]).bytes,))
                self.assertIsNotNone(cursor.fetchone()[0])

        _, old_environment, _ = self.restore(root, "early", before_registration, journal)
        self.assert_no_relogin(old_environment, target, "BAD_CREDENTIALS", deleted["deletedAt"])
        self.restore(root, "confirmed", after_deletion, journal)

        name = f"account-{target['id']}.json"
        for label, error, snapshot in (
            ("corrupt", "Invalid account deletion journal entry", before_deletion),
            ("missing", "Account deletion journal is missing entries", after_deletion),
            ("conflict", "Account deletion journal conflicts", before_deletion),
        ):
            with self.subTest(label=label):
                altered = root / f"{label}-journal"
                shutil.copytree(journal, altered)
                if label == "corrupt":
                    (altered / name).write_text("{broken", encoding="utf-8")
                elif label == "missing":
                    (altered / name).unlink()
                else:
                    record = json.loads((altered / name).read_text(encoding="utf-8"))
                    record["account"] += "-different"
                    record["signature"] = fingerprint("ACCOUNT_DELETION_JOURNAL_V1", os.environ["STAUDY_ARCHIVE_ID"],
                                                      record["userId"], record["account"], record["deletedBy"],
                                                      record["deletedAt"]).hex()
                    (altered / name).write_text(json.dumps(record), encoding="utf-8")
                self.restore(root, label, snapshot, altered, error)

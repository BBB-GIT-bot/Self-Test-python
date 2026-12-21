import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from threading import Event, current_thread
from unittest.mock import patch
from uuid import UUID, uuid4

import httpx
import pymysql
from fastapi.testclient import TestClient

from staudy.accounts import TAB_HEADER, cookie_name
from staudy import followup_stream, grading, models, rounds, uploads
from staudy.app import create_app, recover_background_work
from staudy.db import Transaction, database_settings, date_text, now, transaction, uuid_text
from staudy.operations import INSTANCE, backup
from staudy.models import ModelError
from staudy.uploads import storage_path
from question_sources_fixture import EXCERPTS, arrange_sources
from history_fixture import seed_history
from scheduled_review_fixture import seed_review


def model_stub(selection, credential, system, content):
    if not system:
        return {"status": "OK"}
    payload = json.loads(content)
    if "neededSingle" in payload:
        source = payload["chunks"][0]["id"]
        questions = []
        for kind, key in (("SINGLE", "neededSingle"), ("MULTI", "neededMultiple"), ("SUBJECTIVE", "neededSubjective")):
            for index in range(payload[key]):
                item = dict(kind=kind, stem=f"{kind} synthetic question {index}", explanation="Synthetic explanation",
                            sourceIds=[source])
                if kind == "SUBJECTIVE":
                    item.update(referenceAnswer="Index and query", requiredPoints=["Index", "Query"])
                else:
                    item.update(options=["A choice", "B choice", "C choice", "D choice"],
                                correctIndices=[0] if kind == "SINGLE" else [0, 1])
                questions.append(item)
        return {"questions": questions}
    if "answerText" in payload and "stem" in payload:
        if selection[1] == "fixture-fail":
            raise ModelError("MODEL_TIMEOUT")
        return {"correct": "Index and query" == payload["answerText"], "reason": "Required points comparison"}
    return {"reply": "Synthetic reply"}


FIXTURE_MODEL = {"provider": "OPENAI", "model": "fixture-study"}
FIXTURE_KEY = "synthetic-credential-for-model-test"


class TabClient(TestClient):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.headers[TAB_HEADER] = str(uuid4())


class ApplicationTest(unittest.TestCase):
    def setUp(self):
        if not database_settings()["database"].startswith("staudy_python_test"):
            self.skipTest("Set STAUDY_DB_URL to an isolated database prefixed with staudy_python_test")
        root = Path(self.enter_temp())
        for folder in ("journal", "paired"):
            (root / folder).mkdir()
            (root / folder / ".staudy-archive-id").write_text("python-test-archive", encoding="utf-8")
        overrides = patch.dict(os.environ, dict(
            STAUDY_INITIAL_ADMIN="python_fixture_admin",
            STAUDY_INITIAL_PASSWORD="Init!Python8",
            STAUDY_INVITATION_KEY=base64.b64encode(b"a" * 32).decode(),
            STAUDY_FINGERPRINT_KEY=base64.b64encode(b"b" * 32).decode(),
            STAUDY_BACKUP_DIR=str(root / "paired"),
            STAUDY_BACKUP_DAILY_AT="23:59:59",
            STAUDY_STORAGE_DIR=str(root / "originals"),
            STAUDY_DELETION_JOURNAL_DIR=str(root / "journal"),
            STAUDY_ARCHIVE_ID="python-test-archive",
            STAUDY_UPLOAD_POLL_MS="50",
            STAUDY_ROUND_DEADLINE_POLL_MS="50",
            STAUDY_AUTH_SOURCE_LIMIT="0",
            STAUDY_AUTH_ACCOUNT_LIMIT="0",
        ))
        overrides.start()
        self.addCleanup(overrides.stop)
        self.app = create_app(model_stub)
        self.admin = TabClient(self.app)
        self.admin.__enter__()
        self.addCleanup(self.admin.__exit__, None, None, None)
        self.csrf(self.admin, "python_fixture_admin", "Init!Python8", "Ready!Python9")

    def enter_temp(self):
        directory = tempfile.TemporaryDirectory(prefix="staudy-python-test-")
        self.addCleanup(directory.cleanup)
        return directory.name

    def send(self, client, method, path, expected=200, payload=None, *, keyed=False, request_key=None, model=False, files=None, form=None):
        headers = {}
        if method != "GET":
            response = client.get("/api/v1/auth/session")
            headers["X-CSRF-TOKEN"] = response.json()["data"]["csrfToken"]
        if keyed or request_key:
            headers["Idempotency-Key"] = request_key or str(uuid4())
        if model:
            headers["X-Model-Api-Key"] = FIXTURE_KEY
        kwargs = {"files": files, "data": form} if files else {"json": payload} if payload is not None else {}
        response = client.request(method, "/api/v1" + path, headers=headers, **kwargs)
        self.assertEqual(expected, response.status_code, (method, path, response.text))
        return response.json().get("data", response.json().get("error")) if expected != 204 else None

    def csrf(self, client, account, initial, changed=None):
        response = self.send(client, "POST", "/auth/login", 200 if not changed else self.login_expected(account),
                             dict(account=account, password=initial))
        if changed:
            if response.get("user", {}).get("mustChangePassword"):
                self.send(client, "POST", "/auth/change-password", 200,
                          dict(newPassword=changed, newPasswordConfirmation=changed))
            elif response.get("code") == "BAD_CREDENTIALS":
                self.send(client, "POST", "/auth/login", 200, dict(account=account, password=changed))

    def login_expected(self, account):
        with transaction() as db:
            user = db.one("SELECT must_change_password FROM users WHERE account=%s", account)
        return 200 if user["must_change_password"] else 401

    def learner(self, label):
        client = TabClient(self.app)
        self.addCleanup(client.close)
        invitation = self.send(self.admin, "POST", "/admin/invitations", 201, keyed=True)
        code = self.send(self.admin, "GET", f"/admin/invitations/{invitation['invitation']['id']}/code")["code"]
        self.assertEqual(invitation["code"], code)
        account = label + uuid4().hex[:12]
        password = "Learner!Python8"
        user = self.send(client, "POST", "/auth/register", 201, dict(invitationCode=code, account=account,
                         password=password, passwordConfirmation=password))["user"]
        self.csrf(client, account, password)
        return client, user

    def wait_for(self, client, url, predicate):
        for _ in range(150):
            value = self.send(client, "GET", url)
            if predicate(value):
                return value
            time.sleep(0.05)
        self.fail(f"Unfinished: {url} ({value})")

    def file_fixture(self, client, name="事务索引练习", *, two_files=False):
        draft = self.send(client, "POST", "/upload-batches", 201, dict(name=name), keyed=True)
        data = b"An index can improve a database query. A transaction commits or rolls back."
        path = f"/upload-batches/{draft['id']}"
        upload_key = str(uuid4())
        args = dict(files={"file": ("fixture.txt", data, "text/plain")}, form={"relativePath": "study/fixture.txt"})
        file = self.send(client, "POST", path + "/files", 202, request_key=upload_key, **args)
        repeat = self.send(client, "POST", path + "/files", request_key=upload_key, **args)
        self.assertEqual(file["id"], repeat["id"])
        file_ids = [file["id"]]
        if two_files:
            other = self.send(client, "POST", path + "/files", 202, keyed=True,
                              files=args["files"], form={"relativePath": "second/fixture.txt"})
            file_ids.append(other["id"])
        self.wait_for(client, path, lambda row: all(file["status"] == "READY" for file in row["files"]))
        value = self.send(client, "POST", "/tests", 201,
                          dict(name=name, batchId=draft["id"], fileIds=file_ids), keyed=True)
        self.assertIn("study/fixture.txt", [file["relativePath"] for file in value["files"]])
        return value

    def test_deepseek_probe_rejects_status_echo(self):
        client, _ = self.learner("probe-echo")
        self.app.state.complete = lambda *args: {"status": "OK"}
        error = self.send(client, "POST", "/models/probe", 502,
                          {"provider": "DEEPSEEK", "model": "deepseek-flash"}, model=True)
        self.assertEqual(error["code"], "MODEL_GENERATION_UNSUPPORTED")

    def test_deepseek_probe_corrects_missing_question_text_after_slow_response(self):
        from deepseek_fixture import completion_stream

        client, _ = self.learner("probe-actual-shape")
        self.app.state.complete = models.complete
        attempts = []

        @contextmanager
        def upstream(method, url, **options):
            system = options["json"]["messages"][0]["content"]
            attempts.append(system)
            if options["timeout"].read < 12:
                raise httpx.ReadTimeout("controlled upstream takes twelve seconds")
            with completion_stream(method, url, **options) as response:
                if len(attempts) == 1 or "重新输出完整的三题" not in system:
                    payload = response.json()
                    answer = payload["choices"][0]["message"]
                    content = json.loads(answer["content"])
                    content["questions"][2].pop("explanation")
                    answer["content"] = json.dumps(content)
                    yield httpx.Response(200, json=payload)
                else:
                    yield response

        with patch.object(models.httpx, "stream", upstream):
            result = self.send(client, "POST", "/models/probe", 200,
                               dict(provider="DEEPSEEK", model="deepseek-v4-pro"), model=True)
        self.assertTrue(result["generationValidated"])
        self.assertEqual(len(attempts), 2)

    def test_deepseek_probe_controls_and_no_learning_writes(self):
        from deepseek_fixture import completion_stream

        client, user = self.learner("probe-controls")
        self.app.state.complete = models.complete

        def learning_counts():
            with transaction() as db:
                return tuple(
                    db.one(f"SELECT COUNT(*) n FROM {table}")["n"] for table in ("rounds", "questions", "jobs"))

        with patch.object(models.httpx, "stream", wraps=completion_stream) as upstream:
            before = learning_counts()
            for name in ("deepseek-flash", "deepseek-v4-pro", "fixture-manual"):
                self.assertEqual(self.send(client, "POST", "/models/probe", 200,
                                           dict(provider="DEEPSEEK", model=name), model=True),
                                 dict(provider="DEEPSEEK", model=name, reachable=True, generationValidated=True))
            self.assertEqual(self.send(client, "POST", "/models/probe", 200, FIXTURE_MODEL, model=True),
                             dict(FIXTURE_MODEL, reachable=True))
            for name in ("echo", "empty", "non-json", "truncated", "partial", "wrong-kind", "bad-source",
                         "format", "duplicate", "invalid-subjective"):
                with self.subTest(name=name), self.assertLogs(level="INFO") as events:
                    calls = upstream.call_count
                    failure = self.send(client, "POST", "/models/probe", 502,
                                        dict(provider="DEEPSEEK", model=f"fixture-{name}"), model=True)
                    self.assertEqual(failure["code"], "MODEL_GENERATION_UNSUPPORTED")
                    self.assertEqual(upstream.call_count - calls, 2)
                    log = "\n".join(events.output)
                    self.assertIn("validation=incomplete_or_invalid", log)
                    self.assertIn("thinking=disabled format=json_object max_tokens=2048", log)
                    self.assertNotIn(FIXTURE_KEY, log)
                    self.assertNotIn("synthetic-upstream-id", log)
                    self.assertNotIn("合成资料", log)
                    if name == "truncated":
                        self.assertIn("finish=length", log)
            for name, status, code in (
                    ("permission", 502, "MODEL_PERMISSION_DENIED"), ("balance", 502, "MODEL_PROVIDER_RATE_LIMITED"),
                    ("throttle", 502, "MODEL_PROVIDER_RATE_LIMITED"), ("missing", 502, "MODEL_NOT_AVAILABLE"),
                    ("timeout", 504, "MODEL_TIMEOUT"), ("network", 502, "MODEL_UNREACHABLE")):
                with self.subTest(name=name):
                    calls = upstream.call_count
                    failure = self.send(client, "POST", "/models/probe", status,
                                        dict(provider="DEEPSEEK", model=f"fixture-{name}"), model=True)
                    self.assertEqual(failure["code"], code)
                    self.assertEqual(upstream.call_count - calls, 1)
            csrf = self.send(client, "GET", "/auth/session")["csrfToken"]
            response = client.post("/api/v1/models/probe", json=dict(provider="DEEPSEEK", model="deepseek-flash"),
                                   headers={"X-CSRF-TOKEN": csrf, "X-Model-Api-Key": "synthetic-denied-auth"})
            self.assertEqual((response.status_code, response.json()["error"]["code"]), (502, "MODEL_AUTH_FAILED"))
            self.assertEqual(learning_counts(), before)
            with transaction() as db:
                self.assertIsNone(db.one("SELECT 1 FROM provider_consents WHERE user_id=UUID_TO_BIN(%s)", user["id"]))

    def test_u3_model_deepseek_generation_confirmed_failure_and_saved_round_retry(self):
        from deepseek_fixture import completion_stream

        client, _ = self.learner("generation-controls")
        self.app.state.complete = models.complete
        selection = dict(provider="DEEPSEEK", model="deepseek-v4-pro")
        self.send(client, "PUT", "/models/consents/DEEPSEEK", 200,
                  dict(consentVersion=models.VERSION, accepted=True))
        csrf = self.send(client, "GET", "/auth/session")["csrfToken"]

        def counts(test_id):
            with transaction() as db:
                return tuple(db.one(f"SELECT COUNT(*) n FROM {table} WHERE test_id=UUID_TO_BIN(%s)", test_id)["n"]
                             for table in ("rounds", "questions", "round_items", "question_sources"))

        def start(path, body, key_suffix="", expected=202):
            response = client.post("/api/v1" + path + "/rounds", json=body, headers={
                "X-CSRF-TOKEN": csrf, "X-Model-Api-Key": FIXTURE_KEY + key_suffix, "Idempotency-Key": str(uuid4()),
            })
            self.assertEqual(response.status_code, expected, response.text)
            return response.json()["data" if expected < 400 else "error"]

        with patch.object(models.httpx, "stream", wraps=completion_stream):
            for index, (suffix, code) in enumerate((("-unsupported", "MODEL_GENERATION_UNSUPPORTED"),
                                                    ("-insufficient", "QUESTION_SET_INCOMPLETE"))):
                test_id = self.file_fixture(client, f"Synthetic model generation {index}")["id"]
                path = f"/tests/{test_id}"
                body = dict(selection, difficulty="ADVANCED", mode="SUBJECTIVE_ONLY", subjectiveCount=2)
                with patch.object(self.app.state.generation, "reserve", return_value=False):
                    self.assertEqual(start(path, body, expected=429)["code"], "TASK_QUEUE_FULL")
                self.assertEqual(counts(test_id), (0, 0, 0, 0))
                accepted = start(path, body, suffix)
                round_id = accepted["round"]["id"]
                job_id = accepted["jobId"]
                self.assertEqual(accepted["generationVersion"], accepted["round"]["progressVersion"])
                failed = self.wait_for(client, f"/jobs/{job_id}", lambda job: job["status"] == "FAILED")
                self.assertEqual(failed["failure"]["code"], code)
                resumed = self.send(client, "GET", path + "/resume?mode=normal")
                self.assertEqual(resumed["generationFailure"], {"jobId": job_id, "failure": failed["failure"]})
                self.assertEqual(counts(test_id), (1, 0, 0, 0))
                retry = start(path, dict(provider="DEEPSEEK", model="deepseek-flash", retryRoundId=round_id))
                self.assertEqual((retry["jobId"], retry["round"]["id"], retry["round"]["settings"]),
                                 (job_id, round_id, accepted["round"]["settings"]))
                self.assertGreater(retry["generationVersion"], accepted["generationVersion"])
                self.wait_for(client, f"/jobs/{job_id}", lambda job: job["status"] == "SUCCEEDED")
                self.assertEqual(counts(test_id), (1, 2, 2, 2))
                replay = start(path, body, expected=200)
                self.assertNotIn("generationVersion", replay)
                deleted = self.send(client, "DELETE", path, 202)
                self.wait_for(client, f"/jobs/{deleted['jobId']}", lambda job: job["status"] == "SUCCEEDED")

    def test_feedback_privacy_persistence_and_admin(self):
        first, user = self.learner("feedback-a")
        second, _ = self.learner("feedback-b")
        self.assertEqual(self.send(first, "GET", "/feedback")["items"], [])
        request_key = str(uuid4())
        body = {"content": "  第一行\n第二行  "}
        receipt = self.send(first, "POST", "/feedback", 201, body, request_key=request_key)
        self.assertEqual(receipt, self.send(first, "POST", "/feedback", 201, body, request_key=request_key))
        self.assertEqual(self.send(first, "POST", "/feedback", 409, {"content": "Changed"}, request_key=request_key)["code"],
                         "IDEMPOTENCY_CONFLICT")
        self.send(second, "POST", "/feedback", 201, {"content": "Other account"}, keyed=True)
        own = self.send(first, "GET", "/feedback?pageSize=1")
        self.assertEqual(own["total"], 1)
        self.assertEqual(own["items"], [dict(receipt, content="第一行\n第二行", kind="GENERAL", questionReport=None,
                                             status="SUBMITTED", withdrawnAt=None)])
        self.assertEqual(self.send(first, "GET", "/feedback?page=2&pageSize=1")["items"], [])
        self.assertEqual(self.send(second, "GET", "/feedback?submitterId=" + user["id"])["items"][0]["content"], "Other account")
        self.send(first, "GET", f"/admin/feedback/{receipt['id']}", 403)
        self.send(self.admin, "GET", "/feedback", 403)
        self.assertEqual(self.send(self.admin, "GET", f"/admin/feedback/{receipt['id']}")["submitterId"], user["id"])
        self.send(first, "POST", "/auth/logout", 204)
        self.send(first, "GET", "/feedback", 401)
        self.csrf(first, user["account"], "Learner!Python8")
        self.assertEqual(self.send(first, "GET", "/feedback")["total"], 1)

    def test_u3_withdrawn_feedback_redacts_reads_and_keeps_original_receipt(self):
        client, _ = self.learner("u3-withdraw")
        original = {"content": "Original synthetic feedback"}
        request_key = str(uuid4())
        feedback = self.send(client, "POST", "/feedback", 201, original, request_key=request_key)
        feedback_id = feedback["id"]
        endpoint = f"/feedback/{feedback_id}/withdraw"
        withdrawn = self.send(client, "POST", endpoint)
        self.assertEqual((withdrawn["id"], withdrawn["status"]), (feedback_id, "WITHDRAWN"))
        self.assertTrue(withdrawn["withdrawnAt"].endswith("Z"))
        self.assertGreaterEqual(withdrawn["withdrawnAt"], feedback["createdAt"])
        self.assertEqual(self.send(client, "POST", endpoint), withdrawn)
        self.assertEqual(self.send(client, "POST", "/feedback", 201, original, request_key=request_key), feedback)
        self.assertEqual(self.send(client, "POST", "/feedback", 409, {"content": "Changed"},
                                   request_key=request_key)["code"], "IDEMPOTENCY_CONFLICT")
        records = self.send(client, "GET", "/feedback")
        self.assertEqual(records["total"], 1)
        admin = self.send(self.admin, "GET", f"/admin/feedback/{feedback_id}")
        for item in (records["items"][0], admin):
            self.assertEqual(item["content"], "反馈已由用户撤回")
            self.assertEqual(item["createdAt"], feedback["createdAt"])
            self.assertEqual(item["status"], "WITHDRAWN")
            self.assertEqual(item["withdrawnAt"], withdrawn["withdrawnAt"])

    def test_u3_report_withdrawal_permission_concurrency_order_and_deleted_source(self):
        first, owner = self.learner("u3-report-withdraw")
        other, _ = self.learner("u3-report-unrelated")
        second, anonymous = TabClient(self.app), TabClient(self.app)
        self.addCleanup(second.close)
        self.addCleanup(anonymous.close)
        self.csrf(second, owner["account"], "Learner!Python8")
        study, base, _, question, _, _ = self.settled_question_fixture(first, two_files=False)
        report_route = f"{base}/questions/{question['questionId']}/reports"
        body = {"category": "SOURCE", "description": "Synthetic original report"}
        original_key = str(uuid4())
        active = self.send(first, "POST", report_route, 201, body, request_key=original_key)
        retained = self.send(first, "POST", report_route, 201, {"category": "STEM", "description": "Retained report"},
                             keyed=True)
        tie = self.send(first, "POST", "/feedback", 201, {"content": "Ordering control"}, keyed=True)
        with transaction() as db:
            db.run("UPDATE user_feedback SET created_at=%s WHERE id IN (%s,%s)",
                   datetime(2025, 1, 2, 3, 4, 5), UUID(retained["id"]).bytes, UUID(tie["id"]).bytes)

        def order(client, route):
            pages = [self.send(client, "GET", f"{route}?page={page}&pageSize=1") for page in (1, 2, 3)]
            return [page["items"][0]["id"] for page in pages], [page["total"] for page in pages]

        before_order = order(first, "/feedback")
        self.assertEqual(before_order, ([active["id"], *sorted([tie["id"], retained["id"]], reverse=True)], [3] * 3))
        admin_before = self.send(self.admin, "GET", "/admin/feedback?pageSize=100")
        path = f"/feedback/{active['id']}/withdraw"
        for tab, status, code in (
            (anonymous, 401, "AUTH_REQUIRED"), (self.admin, 403, "FORBIDDEN"), (other, 404, "RESOURCE_NOT_FOUND"),
        ):
            self.assertEqual(self.send(tab, "POST", path, status)["code"], code)
        bad = first.post("/api/v1" + path, headers={"X-CSRF-TOKEN": "invalid-csrf"})
        self.assertEqual((bad.status_code, bad.json()["error"]["code"]), (403, "CSRF_INVALID"))
        self.send(first, "POST", f"/feedback/{uuid4()}/withdraw", 404)
        untouched = self.send(self.admin, "GET", f"/admin/feedback/{active['id']}")
        self.assertEqual((untouched["status"], untouched["withdrawnAt"], untouched["content"]),
                         ("SUBMITTED", None, body["description"]))

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(self.send, tab, "POST", path) for tab in (first, second)]
            one, two = [result.result(timeout=15) for result in results]
        self.assertEqual(one, two)
        self.assertEqual(self.send(second, "POST", path), one)
        report = self.send(self.admin, "GET", f"/admin/feedback/{active['id']}")
        self.assertEqual((report["status"], report["withdrawnAt"], report["content"], report["createdAt"]),
                         ("WITHDRAWN", one["withdrawnAt"], "反馈已由用户撤回", active["createdAt"]))
        self.assertEqual(report["questionReport"], untouched["questionReport"] | {"description": None})
        self.assertEqual(self.send(first, "POST", report_route, 201, body, request_key=original_key), active)
        self.assertEqual(self.send(first, "POST", report_route, 409, body | {"description": "Changed"},
                                   request_key=original_key)["code"], "IDEMPOTENCY_CONFLICT")
        self.assertEqual(order(first, "/feedback"), before_order)
        admin_after = self.send(self.admin, "GET", "/admin/feedback?pageSize=100")
        self.assertEqual((admin_after["total"], [item["id"] for item in admin_after["items"]]),
                         (admin_before["total"], [item["id"] for item in admin_before["items"]]))

        deleted = self.send(first, "DELETE", f"/tests/{study['id']}", 202)
        self.wait_for(first, f"/jobs/{deleted['jobId']}", lambda job: job["status"] == "SUCCEEDED")
        removed = self.send(first, "POST", f"/feedback/{retained['id']}/withdraw")
        self.assertEqual(removed["status"], "WITHDRAWN")
        self.assertEqual(self.send(first, "POST", report_route, 404, body, request_key=original_key)["code"],
                         "RESOURCE_NOT_FOUND")
        items = {row["id"]: row for row in self.send(first, "GET", "/feedback")["items"]}
        for feedback in (active, retained):
            row = items[feedback["id"]]
            self.assertEqual(row["questionReport"]["resourceState"], "DELETED")
            self.assertEqual(row["questionReport"]["questionId"], question["questionId"])
            self.assertIsNone(row["questionReport"]["description"])
        with transaction() as db:
            stored = db.one("""SELECT content,report_description,withdrawn_at,request_key FROM user_feedback
                WHERE id=%s""", UUID(active["id"]).bytes)
        self.assertEqual((stored["content"], stored["report_description"], date_text(stored["withdrawn_at"]),
                          stored["request_key"]), (body["description"], body["description"],
                                                   one["withdrawnAt"], UUID(original_key).bytes))

    def settled_question_fixture(self, client, *, two_files=True):
        test = self.file_fixture(client, two_files=two_files)
        base = "/tests/" + test["id"]
        self.send(client, "PUT", "/models/consents/OPENAI",
                  payload=dict(consentVersion="optimization-1", accepted=True))
        created = self.send(client, "POST", base + "/rounds", 202, FIXTURE_MODEL, keyed=True, model=True)
        route = "/rounds/" + created["round"]["id"]
        ready = self.wait_for(client, route, lambda row: row["state"] == "ANSWERING")

        def activate(current):
            return self.send(client, "POST", route + "/activate", payload=dict(
                position=current["currentPosition"], progressVersion=current["progressVersion"]))["round"]["question"]

        first = activate(ready)
        reviewed = self.send(client, "POST", route + "/answers",
                             payload=dict(itemId=first["itemId"], selectedOptionIds=["D"]))
        self.assertEqual(reviewed["attempt"]["status"], "GRADED")
        next_round = self.send(client, "POST", route + "/advance", payload=dict(
            itemId=first["itemId"], progressVersion=reviewed["round"]["progressVersion"]))
        second = activate(next_round)
        with transaction() as db:
            db.run("UPDATE round_items SET deadline_at=%s WHERE id=%s", now() - timedelta(seconds=1),
                   UUID(second["itemId"]).bytes)
        timed = self.send(client, "POST", route + "/answers",
                          payload=dict(itemId=second["itemId"], selectedOptionIds=["D"]))
        self.assertEqual(timed["attempt"]["status"], "TIMED_OUT")
        next_round = self.send(client, "POST", route + "/advance", payload=dict(
            itemId=second["itemId"], progressVersion=timed["round"]["progressVersion"]))
        third = activate(next_round)
        return test, base, route, first, second, third

    def test_u2_a01_source_pages_are_ordered_bounded_and_read_only(self):
        client, _ = self.learner("u2-source")
        test, base, round_path, first, second, _ = self.settled_question_fixture(client)
        files = {file["relativePath"]: UUID(file["id"]).bytes for file in test["files"]}
        chunk_ids = arrange_sources(test["id"], first["questionId"], second["questionId"])
        url = f"{base}/questions/{first['questionId']}/sources"
        before = self.send(client, "GET", round_path)
        page = self.send(client, "GET", url)
        self.assertEqual((page["page"], page["pageSize"], page["total"]), (1, 20, 3))
        self.assertEqual([item["chunkId"] for item in page["items"]], [uuid_text(chunk) for chunk in chunk_ids])
        self.assertEqual([item["excerpt"] for item in page["items"]], [*EXCERPTS[:2], EXCERPTS[2][:2000]])
        self.assertEqual([item["truncated"] for item in page["items"]], [False, False, True])
        self.assertEqual(page["items"][0], dict(
            fileId=uuid_text(files["second/fixture.txt"]), fileName="fixture.txt", relativePath="second/fixture.txt",
            chunkId=uuid_text(chunk_ids[0]), excerpt=EXCERPTS[0], truncated=False, pageNumber=7,
            sectionTitle="小节", lineStart=3, lineEnd=4))
        self.assertIsNone(page["items"][1]["pageNumber"])
        for number, item in enumerate(page["items"], 1):
            self.assertEqual(self.send(client, "GET", f"{url}?pageSize=1&page={number}")["items"], [item])
        self.assertEqual(self.send(client, "GET", url + "?page=2&pageSize=100")["items"], [])
        for query, field in (("page=0", "page"), ("page=1.5", "page"), ("pageSize=0", "pageSize"),
                             ("pageSize=101", "pageSize")):
            self.assertEqual(self.send(client, "GET", url + "?" + query, 400)["field"], field)
        empty = self.send(client, "GET", f"{base}/questions/{second['questionId']}/sources")
        self.assertEqual((empty["items"], empty["total"]), ([], 0))
        after = self.send(client, "GET", round_path)
        self.assertEqual((after["question"], after["progressVersion"]), (before["question"], before["progressVersion"]))

    def test_u2_a02_report_normalization_replay_and_feedback(self):
        client, user = self.learner("u2-report")
        other, _ = self.learner("u2-other")
        _, base, round_path, first, second, _ = self.settled_question_fixture(client)
        report = f"{base}/questions/{first['questionId']}/reports"
        second_report = f"{base}/questions/{second['questionId']}/reports"
        long_text = "😀" * 500
        for payload, field in (({}, "category"), ({"category": []}, "category"),
                               ({"category": "UNKNOWN"}, "category"), ({"category": "OTHER"}, "description"),
                               ({"category": "OTHER", "description": " "}, "description"),
                               ({"category": "SOURCE", "description": None}, "description"),
                               ({"category": "SOURCE", "description": long_text + "尾"}, "description")):
            self.assertEqual(self.send(client, "POST", report, 400, payload, keyed=True)["field"], field)
        request_key = str(uuid4())
        payload = dict(category="OTHER", description="  " + long_text + "\n")
        duplicate = TabClient(self.app)
        self.addCleanup(duplicate.close)
        self.csrf(duplicate, user["account"], "Learner!Python8")
        with ThreadPoolExecutor(max_workers=2) as executor:
            pending = executor.submit(self.send, duplicate, "POST", report, 201, payload, request_key=request_key)
            result = self.send(client, "POST", report, 201, payload, request_key=request_key)
            self.assertEqual(pending.result(), result)
        self.assertEqual(self.send(client, "POST", report, 201, dict(category="OTHER", description=long_text),
                                   request_key=request_key), result)
        for url, changed in ((report, dict(category="OTHER", description=long_text[:-1])),
                             (second_report, payload), ("/feedback", dict(content=long_text))):
            self.assertEqual(self.send(client, "POST", url, 409, changed, request_key=request_key)["code"],
                             "IDEMPOTENCY_CONFLICT")
        ordinary_key = str(uuid4())
        self.send(client, "POST", "/feedback", 201, {"content": "题干有误"}, request_key=ordinary_key)
        self.assertEqual(self.send(client, "POST", report, 409, {"category": "STEM"}, request_key=ordinary_key)["code"],
                         "IDEMPOTENCY_CONFLICT")
        for category in ("STEM", "ANSWER", "EXPLANATION", "SOURCE"):
            self.send(client, "POST", second_report, 201, {"category": category}, keyed=True)
        own = self.send(client, "GET", "/feedback")
        self.assertEqual(own["total"], 6)
        record = next(entry for entry in own["items"] if entry["id"] == result["id"])
        self.assertEqual(record["content"], long_text)
        self.assertEqual(record["kind"], "QUESTION_REPORT")
        self.assertEqual(record["questionReport"], dict(category="OTHER", description=long_text,
                         testId=base.split("/")[-1], questionId=first["questionId"], originalRoundId=round_path.split("/")[-1],
                         originalRoundNo=1, originalPosition=1, resourceState="ACTIVE"))
        self.assertTrue(any(entry["questionReport"] and entry["questionReport"]["description"] is None
                            and entry["content"] == "出处有误" for entry in own["items"]))
        self.assertEqual(self.send(other, "GET", "/feedback")["items"], [])
        admin = self.send(self.admin, "GET", "/admin/feedback/" + result["id"])
        self.assertEqual(admin, dict(record, submitterId=user["id"], account=user["account"]))
        self.assertIn(admin, self.send(self.admin, "GET", "/admin/feedback?pageSize=100")["items"])
        with transaction() as db:
            stored = db.all("SELECT id,report_description FROM user_feedback WHERE submitter_id=%s AND request_key=%s",
                            UUID(user["id"]).bytes, UUID(request_key).bytes)
        self.assertEqual(stored, [dict(id=UUID(result["id"]).bytes, report_description=long_text)])

    def test_u2_a03_access_and_report_survives_test_cleanup(self):
        client, _ = self.learner("u2-delete")
        other, _ = self.learner("u2-other")
        guest = TabClient(self.app)
        self.addCleanup(guest.close)
        test, base, round_path, first, _, third = self.settled_question_fixture(client)
        second_test = self.file_fixture(client, "独立测试")
        target = f"{base}/questions/{first['questionId']}"
        unsettled = f"{base}/questions/{third['questionId']}"
        wrong_test = f"/tests/{second_test['id']}/questions/{first['questionId']}"
        body = dict(category="SOURCE", description="<b>合成说明</b>\n第二行")
        request_key = str(uuid4())
        for actor, url, status, code in ((guest, target, 401, "AUTH_REQUIRED"),
                                          (self.admin, target, 403, "FORBIDDEN"),
                                          (other, target, 404, "RESOURCE_NOT_FOUND"),
                                          (client, wrong_test, 404, "RESOURCE_NOT_FOUND"),
                                          (client, unsettled, 409, "QUESTION_NOT_SETTLED")):
            for method, suffix in (("GET", "/sources"), ("POST", "/reports")):
                self.assertEqual(self.send(actor, method, url + suffix, status,
                                           body if method == "POST" else None, keyed=method == "POST")["code"], code)
        self.assertEqual(guest.post("/api/v1" + target + "/reports", json=body).status_code, 401)
        self.assertEqual(client.post("/api/v1" + target + "/reports", json=body).json()["error"]["code"], "CSRF_INVALID")
        self.assertEqual(self.send(client, "GET", "/feedback")["total"], 0)
        sent = self.send(client, "POST", target + "/reports", 201, body, request_key=request_key)
        original = self.send(client, "GET", "/feedback")["items"][0]
        with transaction() as db:
            originals = [storage_path(row["storage_key"]) for row in db.all(
                "SELECT storage_key FROM files WHERE test_id=%s", UUID(test["id"]).bytes)]
        self.assertEqual(len(originals), 2)
        self.assertTrue(all(path.is_file() for path in originals))
        with patch("staudy.operations.cleanup_delete"):
            deleted = self.send(client, "DELETE", base, 202)
            for method, suffix in (("GET", "/sources"), ("POST", "/reports")):
                self.assertEqual(self.send(client, method, target + suffix, 404,
                                           body if method == "POST" else None,
                                           request_key=request_key if method == "POST" else None)["code"],
                                 "RESOURCE_NOT_FOUND")
            pending = self.send(client, "GET", "/feedback")["items"][0]
            self.assertEqual(pending, dict(original, questionReport=dict(original["questionReport"], resourceState="DELETED")))
            self.assertNotEqual(self.send(client, "GET", "/jobs/" + deleted["jobId"])["status"], "SUCCEEDED")
            self.assertTrue(all(path.is_file() for path in originals))
        self.wait_for(client, "/jobs/" + deleted["jobId"], lambda job: job["status"] == "SUCCEEDED")
        self.assertEqual(self.send(client, "GET", "/feedback")["items"], [pending])
        self.assertEqual(self.send(other, "GET", "/feedback")["total"], 0)
        self.assertEqual(self.send(self.admin, "GET", "/admin/feedback/" + sent["id"])["questionReport"],
                         pending["questionReport"])
        self.send(self.admin, "GET", round_path, 403)
        with transaction() as db:
            self.assertIsNone(db.one("SELECT id FROM tests WHERE id=%s", UUID(test["id"]).bytes))
            self.assertEqual(db.one("SELECT content FROM user_feedback WHERE id=%s", UUID(sent["id"]).bytes)["content"],
                             body["description"])
        self.assertTrue(all(not path.exists() for path in originals))

    def history_fixture(self, client):
        fixed = self.file_fixture(client, "固定统计样本", two_files=True)
        many = self.file_fixture(client, "多轮历史样本", two_files=True)
        return fixed, many, seed_history(fixed["id"], many["id"])

    def test_u2_a04_finished_history_stable_paging_and_legacy_scores(self):
        client, _ = self.learner("u2-history")
        other, _ = self.learner("u2-other")
        fixed, many, rounds = self.history_fixture(client)
        base = "/tests/" + many["id"]
        path = base + "/round-history"
        self.assertEqual(self.send(client, "GET", base)["lastFinishedRoundId"], rounds["latest"])
        all_rows = self.send(client, "GET", path + "?pageSize=100")
        self.assertEqual(all_rows["total"], 26)
        ids = [row["roundId"] for row in all_rows["items"]]
        self.assertEqual(ids[0], rounds["latest"])
        self.assertEqual(ids[1:4], sorted([rounds["practice"], rounds["redo"], rounds["matched"][-1]], reverse=True))
        self.assertEqual(ids[4], rounds["matched"][-2])
        self.assertEqual(ids[-1], rounds["legacy"])
        self.assertNotIn(rounds["active"], ids)
        normal = self.send(client, "GET", path + "?kind=NORMAL&page=2")
        self.assertEqual((normal["page"], normal["pageSize"], normal["total"]), (2, 20, 24))
        legacy = normal["items"][-1]
        self.assertEqual((legacy["roundId"], legacy["finishedAt"], legacy["mode"], legacy["questionCount"]),
                         (rounds["legacy"], None, "CHOICE_ONLY", 20))
        self.assertEqual(legacy["difficulties"], [self.send(client, "GET", base)["difficulty"]])
        practice = self.send(client, "GET", path + "?kind=PRACTICE")["items"][0]
        self.assertEqual((practice["roundId"], practice["difficulty"], practice["difficulties"],
                          practice["mode"], practice["accuracy"]),
                         (rounds["practice"], None, ["BASIC", "ADVANCED"], "MIXED", 0.5))
        self.assertEqual(self.send(client, "GET", path + "?kind=REDO")["items"][0]["roundId"], rounds["redo"])
        self.assertEqual(self.send(client, "GET", path + "?kind=SCHEDULED")["items"], [])
        self.assertEqual(self.send(client, "GET", path + "?page=3")["items"], [])
        for query, field in (("kind=UNKNOWN", "kind"), ("pageSize=101", "pageSize"), ("page=0", "page")):
            self.assertEqual(self.send(client, "GET", path + "?" + query, 400)["field"], field)
        for item in (legacy, practice, all_rows["items"][0]):
            score = self.send(client, "GET", "/rounds/" + item["roundId"] + "/result")
            for field in ("accuracy", "questionCount", "correctCount"):
                self.assertEqual(item[field], score[field])
            self.assertEqual([entry["question"]["position"] for entry in score["items"]],
                             list(range(1, item["questionCount"] + 1)))
        self.send(client, "GET", "/rounds/" + rounds["active"] + "/result", 409)
        self.send(other, "GET", path, 404)
        self.send(self.admin, "GET", path, 403)
        self.send(other, "GET", "/tests/" + fixed["id"] + "/performance", 404)

    def test_u2_a05_fixed_sample_filters_source_locators_and_read_only(self):
        client, _ = self.learner("u2-stats")
        fixed, many, rounds = self.history_fixture(client)
        base = "/tests/" + fixed["id"]
        result_path = "/rounds/" + rounds["fixed"] + "/result"
        many_path = "/tests/" + many["id"] + "/performance"
        def saved_rows():
            with transaction() as db:
                ids = UUID(fixed["id"]).bytes, UUID(many["id"]).bytes
                return (
                    db.all("SELECT * FROM rounds WHERE test_id IN (%s,%s) ORDER BY id", *ids),
                    db.all("""SELECT a.* FROM attempts a JOIN rounds r ON r.id=a.round_id
                        WHERE r.test_id IN (%s,%s) ORDER BY a.id""", *ids),
                    db.all("SELECT * FROM jobs WHERE test_id IN (%s,%s) ORDER BY id", *ids),
                )
        before = saved_rows()
        with patch.object(self.app.state, "complete", wraps=self.app.state.complete) as model:
            score = self.send(client, "GET", result_path)
            stats = self.send(client, "GET", base + "/performance")
            self.assertEqual((stats["roundCount"], stats["trend"][0]["accuracy"], score["accuracy"]), (1, 0.85, 0.85))
            self.assertEqual(score["items"][-1]["attempt"]["gradingReason"], "原判分理由")
            self.assertEqual(score["items"][-1]["attempt"]["answerText"], "原作答")
            def values(items):
                return [(item["sampleCount"], item["correctCount"], item["timedOutCount"], item["accuracy"])
                        for item in items]
            self.assertEqual(values(stats["byKind"]), [(9, 9, 0, 1), (9, 7, 0, 7 / 9), (2, 1, 1, 0.5)])
            self.assertEqual(values(stats["byFile"]), [(5, 3, 1, 0.6), (5, 4, 1, 0.8)])
            sections = {(row["displayPath"], row["sectionTitle"]): row for row in stats["bySection"]}
            for key, expected in ((("second/fixture.txt", "甲"), (4, 2, 1, 0.5)),
                                  (("second/fixture.txt", "乙"), (1, 0, 0, 0.0)),
                                  (("second/fixture.txt", None), (1, 1, 0, 1.0)),
                                  (("study/fixture.txt", "乙"), (5, 4, 1, 0.8))):
                self.assertEqual(values([sections[key]]), [expected])
            self.assertIsNone(sections[("second/fixture.txt", None)]["sourceLocator"])
            self.assertEqual(stats["bySection"][0]["displayPath"], "study/fixture.txt")
            for group in [*stats["byFile"], *stats["bySection"]]:
                locator = group["sourceLocator"]
                if locator:
                    path = base + "/questions/" + locator["questionId"] + "/sources?pageSize=1&page=" + str(locator["page"])
                    source = self.send(client, "GET", path)["items"][0]
                    self.assertEqual((source["chunkId"], source["fileId"]), (locator["chunkId"], group["fileId"]))
                    if group["sectionTitle"]:
                        self.assertEqual(source["sectionTitle"], group["sectionTitle"])
            self.assertEqual(stats["byFile"][1]["sourceLocator"]["page"], 3)
            for count in (5, 10, 20):
                filtered = self.send(client, "GET", f"{many_path}?difficulty=ADVANCED&mode=SUBJECTIVE_ONLY&recentRounds={count}")
                self.assertEqual(filtered["roundCount"], count)
                self.assertEqual([entry["roundId"] for entry in filtered["trend"]], rounds["matched"][-count:])
                self.assertEqual(values(filtered["byKind"])[0], (0, 0, 0, None))
                self.assertEqual(values(filtered["byFile"]), [(5, 5, 0, 1)])
            tied = self.send(client, "GET", many_path + "?mode=CHOICE_ONLY&difficulty=BASIC")
            self.assertEqual(values(tied["byFile"]), [(10, 5, 0, 0.5), (8, 4, 0, 0.5)])
            self.assertEqual([group["sectionTitle"] for group in tied["bySection"]], ["Gamma", "Alpha", "Beta"])
            empty = self.send(client, "GET", many_path + "?mode=MIXED&difficulty=ADVANCED")
            self.assertEqual((empty["roundCount"], empty["trend"], empty["byFile"], empty["bySection"]), (0, [], [], []))
            self.assertEqual(values(empty["byKind"]), [(0, 0, 0, None)] * 3)
            for query, field in (("recentRounds=6", "recentRounds"), ("mode=UNKNOWN", "mode"),
                                 ("difficulty=UNKNOWN", "difficulty")):
                self.assertEqual(self.send(client, "GET", many_path + "?" + query, 400)["field"], field)
            self.assertEqual(self.send(client, "GET", result_path), score)
            model.assert_not_called()
        self.assertEqual(saved_rows(), before)

    def test_u2_a08_today_review_returns_empty_queue_and_replays_no_due(self):
        client, _ = self.learner("u2-review")
        test = self.file_fixture(client)
        empty = self.send(client, "GET", "/today-review")
        self.assertEqual((empty["timeZone"], empty["totalDue"], empty["total"], empty["items"]),
                         ("Asia/Shanghai", 0, 0, []))
        path = "/tests/" + test["id"] + "/scheduled-review-rounds"
        request = str(uuid4())
        expected = dict(outcome="NO_DUE", round=None)
        self.assertEqual(self.send(client, "POST", path, payload={}, request_key=request), expected)
        seed_review(test["id"], 1, due=date(2000, 1, 1))
        self.assertEqual(self.send(client, "POST", path, payload={}, request_key=request), expected)
        self.assertEqual(self.send(client, "POST", path, 201, {}, keyed=True)["outcome"], "STARTED")

    def review_schedule(self, wrong):
        with transaction() as db:
            return db.one("SELECT mastery_state,review_stage,due_on FROM wrong_questions WHERE id=%s", UUID(wrong).bytes)

    def review_client_pair(self, label):
        first, user = self.learner(label)
        second = TabClient(self.app)
        self.addCleanup(second.close)
        self.csrf(second, user["account"], "Learner!Python8")
        return first, second, user

    def test_u2_a06_new_wrong_dates_use_shanghai_settlement_day(self):
        client, _ = self.learner("u2-clock")
        test = self.file_fixture(client)
        base = "/tests/" + test["id"]
        self.send(client, "PUT", "/models/consents/OPENAI",
                  payload=dict(consentVersion="optimization-1", accepted=True))
        open_round = self.send(client, "POST", base + "/rounds", 202, FIXTURE_MODEL, keyed=True, model=True)
        route = "/rounds/" + open_round["round"]["id"]
        ready = self.wait_for(client, route, lambda row: row["state"] == "ANSWERING")
        before = datetime(2026, 12, 2, 15, 59, 59)
        with patch("staudy.rounds.now", return_value=before):
            first = self.send(client, "POST", route + "/activate", payload=dict(
                position=ready["currentPosition"], progressVersion=ready["progressVersion"]))["round"]
            ans = self.send(client, "POST", route + "/answers", payload=dict(
                itemId=first["question"]["itemId"], selectedOptionIds=["D"]))
            first_wrong = ans["attempt"]["wrongQuestionId"]
            next_round = self.send(client, "POST", route + "/advance", payload=dict(
                itemId=first["question"]["itemId"], progressVersion=ans["round"]["progressVersion"]))
            second = self.send(client, "POST", route + "/activate", payload=dict(
                position=next_round["currentPosition"], progressVersion=next_round["progressVersion"]))["round"]
        midnight = datetime(2026, 12, 2, 16)
        with transaction() as db:
            db.run("UPDATE round_items SET deadline_at=%s WHERE id=%s", midnight,
                   UUID(second["question"]["itemId"]).bytes)
        with patch("staudy.rounds.now", return_value=midnight), patch("staudy.scheduled_review.now", return_value=midnight):
            ans = self.send(client, "POST", route + "/answers", payload=dict(
                itemId=second["question"]["itemId"], selectedOptionIds=["D"]))
            self.assertEqual(ans["attempt"]["status"], "TIMED_OUT")
            self.assertEqual(self.review_schedule(first_wrong)["due_on"], date(2026, 12, 3))
            self.assertEqual(self.review_schedule(ans["attempt"]["wrongQuestionId"])["due_on"], date(2026, 12, 4))
            queue = self.send(client, "GET", "/today-review")
            self.assertEqual((queue["today"], queue["totalDue"]), ("2026-12-03", 1))

    def test_u2_a07_four_successive_reviews_and_manual_wrong_reset(self):
        client, _ = self.learner("u2-stages")
        test = self.file_fixture(client)
        seeded = seed_review(test["id"], 1)
        wrong = seeded["items"][0]["wrongId"]
        base = "/tests/" + test["id"]
        path = base + "/scheduled-review-rounds"
        for stage, today, due in ((1, 2, 3), (2, 3, 6), (3, 6, 13), (4, 13, None)):
            with patch("staudy.rounds.now", return_value=datetime(2026, 12, today, 8)), \
                    patch("staudy.scheduled_review.now", return_value=datetime(2026, 12, today, 8)):
                self.assertEqual(self.send(client, "GET", "/today-review")["totalDue"], 1)
                before = self.review_schedule(wrong)
                created = self.send(client, "POST", path, 201, {}, keyed=True)["round"]
                self.assertEqual(self.review_schedule(wrong), before)
                self.assertEqual((created["kind"], created["practicePurpose"], created["timing"]["status"]),
                                 ("PRACTICE", "SCHEDULED", "UNTIMED"))
                route = "/rounds/" + created["id"]
                answer = dict(itemId=created["question"]["itemId"], selectedOptionIds=["A"])
                completed = self.send(client, "POST", route + "/answers", payload=answer)
                self.assertEqual(self.send(client, "POST", route + "/answers", payload=answer), completed)
                self.assertEqual(self.review_schedule(wrong), dict(mastery_state="MASTERED", review_stage=stage,
                                 due_on=date(2026, 12, due) if due else None))
                self.assertEqual(self.send(client, "GET", route + "/result")["practicePurpose"], "SCHEDULED")
                self.assertEqual(self.send(client, "GET", "/today-review")["totalDue"], 0)
            if due:
                with patch("staudy.scheduled_review.now", return_value=datetime(2026, 12, due-1, 8)):
                    self.assertEqual(self.send(client, "GET", "/today-review")["totalDue"], 0)
        with patch("staudy.rounds.now", return_value=datetime(2026, 12, 13, 8)):
            redo = self.send(client, "POST", base + "/practice-rounds", 201, {"wrongQuestionId": wrong}, keyed=True)
            current = redo["round"]
            self.send(client, "POST", "/rounds/" + current["id"] + "/answers", payload=dict(
                itemId=current["question"]["itemId"], selectedOptionIds=["D"]))
        self.assertEqual(self.review_schedule(wrong),
                         dict(mastery_state="PENDING", review_stage=0, due_on=date(2026, 12, 14)))

    def test_u2_a08_concurrent_start_sort_cap_activity_and_exact_replay(self):
        client, second, _ = self.review_client_pair("u2-concurrent")
        test = self.file_fixture(client)
        other = self.file_fixture(client, "另一复习测试")
        seeded = seed_review(test["id"], 21, mastery="MASTERED")
        future = seed_review(test["id"], 1, due=date(2026, 12, 9))["items"][0]["wrongId"]
        seed_review(other["id"], 1, due=date(2026, 12, 1))
        base = "/tests/" + test["id"]
        route = base + "/scheduled-review-rounds"
        other_route = "/tests/" + other["id"] + "/scheduled-review-rounds"
        key_one, key_two, occupied_key = (str(uuid4()) for _ in range(3))
        with patch("staudy.scheduled_review.now", return_value=datetime(2026, 12, 2, 8)), \
                patch("staudy.rounds.now", return_value=datetime(2026, 12, 2, 8)):
            regular = self.send(client, "POST", base + "/practice-rounds", 201, {}, keyed=True)["round"]
            occupied = self.send(client, "POST", route, payload={}, request_key=occupied_key)
            self.assertEqual((occupied["outcome"], occupied["round"]["id"]), ("EXISTING_PRACTICE", regular["id"]))
            self.send(client, "POST", "/rounds/" + regular["id"] + "/answers",
                      payload=dict(itemId=regular["question"]["itemId"], selectedOptionIds=["A"]))
            self.assertEqual(self.review_schedule(future)["due_on"], date(2026, 12, 9))
            self.assertEqual(self.send(client, "POST", route, payload={}, request_key=occupied_key), occupied)

            def start(actor, key):
                csrf = self.send(actor, "GET", "/auth/session")["csrfToken"]
                response = actor.post("/api/v1" + route, json={},
                                      headers={"X-CSRF-TOKEN": csrf, "Idempotency-Key": key})
                return response.status_code, response.json()["data"]

            with ThreadPoolExecutor(max_workers=2) as executor:
                response_one = executor.submit(start, client, key_one)
                response_two = executor.submit(start, second, key_two)
                one, two = response_one.result(), response_two.result()
            self.assertEqual({(one[0], one[1]["outcome"]), (two[0], two[1]["outcome"])},
                             {(200, "RESUMED"), (201, "STARTED")})
            current = one[1]["round"]
            self.assertEqual(current["id"], two[1]["round"]["id"])
            self.assertEqual(current["questionCount"], 20)
            self.assertEqual(self.send(client, "GET", "/today-review?pageSize=1")["totalDue"], 22)
            page = self.send(client, "GET", "/today-review?pageSize=1&page=2")
            self.assertEqual((page["total"], page["items"][0]["testId"]), (2, test["id"]))
            self.assertEqual(self.send(client, "POST", other_route, 409, {}, request_key=key_one)["code"],
                             "IDEMPOTENCY_CONFLICT")
            self.assertEqual(self.send(client, "POST", other_route, 201, {}, keyed=True)["outcome"], "STARTED")
            round_path = "/rounds/" + current["id"]
            with transaction() as db:
                ids = db.all("SELECT question_id FROM round_items WHERE round_id=%s ORDER BY position",
                             UUID(current["id"]).bytes)
            expected = sorted(seeded["items"], key=lambda item: item["wrongId"])
            self.assertEqual([str(UUID(bytes=row["question_id"])) for row in ids],
                             [item["questionId"] for item in expected[:20]])
            self.send(second, "POST", round_path + "/answers", payload=dict(
                itemId=current["question"]["itemId"], selectedOptionIds=["A"]))
            self.assertEqual(start(client, key_one), one)
            self.assertEqual(start(second, key_two), two)
            with transaction() as db:
                db.run("UPDATE wrong_questions SET due_on=NULL WHERE test_id=%s", UUID(test["id"]).bytes)
            final = self.send(second, "GET", "/today-review")["items"][-1]
            self.assertEqual((final["testId"], final["dueCount"], final["activeRoundId"]), (test["id"], 0, current["id"]))

    def test_u2_a09_recovery_late_grading_and_atomic_settlement(self):
        client, second, user = self.review_client_pair("u2-grading")
        test = self.file_fixture(client)
        seed = seed_review(test["id"], 2, subjective=True)
        choice, subjective = seed["items"]
        with transaction() as db:
            db.run("UPDATE wrong_questions SET due_on=%s WHERE id=%s",
                   date(2026, 12, 1), UUID(choice["wrongId"]).bytes)
        self.send(client, "PUT", "/models/consents/OPENAI",
                  payload=dict(consentVersion="optimization-1", accepted=True))
        clock = datetime(2026, 12, 2, 15, 59, 59)
        with patch("staudy.scheduled_review.now", return_value=clock):
            started = self.send(client, "POST", "/tests/" + test["id"] + "/scheduled-review-rounds", 201, {}, keyed=True)["round"]
        path = "/rounds/" + started["id"]
        body = dict(itemId=started["question"]["itemId"], selectedOptionIds=["A"])
        original = self.review_schedule(choice["wrongId"])
        with patch("staudy.rounds.settle_review_schedule", side_effect=RuntimeError("synthetic settlement failure")):
            self.send(client, "POST", path + "/answers", 500, body)
        self.assertEqual(self.review_schedule(choice["wrongId"]), original)
        self.assertEqual(self.send(client, "GET", path)["answeredCount"], 0)
        with patch("staudy.rounds.now", return_value=clock), ThreadPoolExecutor(max_workers=2) as executor:
            pending = executor.submit(self.send, second, "POST", path + "/answers", payload=body)
            choice_answer = self.send(client, "POST", path + "/answers", payload=body)
            self.assertEqual(choice_answer["attempt"]["id"], pending.result()["attempt"]["id"])
        self.assertEqual(self.review_schedule(choice["wrongId"])["review_stage"], 1)
        next_round = choice_answer["round"]
        original = self.review_schedule(subjective["wrongId"])
        saved = self.send(client, "POST", path + "/answers", payload=dict(
            itemId=next_round["question"]["itemId"], kind="SUBJECTIVE", answerText="Index and query"))
        self.assertEqual(saved["attempt"]["status"], "NOT_STARTED")
        attempt = saved["attempt"]["id"]
        grade_path = path + "/answers/" + attempt + "/grade"
        self.send(client, "POST", grade_path, 202, dict(FIXTURE_MODEL, model="fixture-fail"), keyed=True, model=True)
        failed = self.wait_for(client, path, lambda row: row["pendingAttempt"]["status"] == "GRADING_FAILED")
        self.assertEqual(failed["pendingAttempt"]["answerText"], "Index and query")
        self.assertEqual(self.review_schedule(subjective["wrongId"]), original)

        entered, release = Event(), Event()

        def interrupted(*args):
            entered.set()
            release.wait(timeout=10)
            raise SystemExit("Synthetic worker interruption")

        with patch.object(self.app.state, "complete", interrupted):
            old = self.send(client, "POST", grade_path, 202, FIXTURE_MODEL, keyed=True, model=True)
            self.assertTrue(entered.wait(3))
            try:
                self.assertEqual(self.review_schedule(subjective["wrongId"]), original)
                self.assertEqual(self.send(client, "GET", path)["pendingAttempt"]["status"], "GRADING")
            finally:
                release.set()
        self.admin.__exit__(None, None, None)
        midnight = datetime(2026, 12, 2, 16)
        with TabClient(create_app(model_stub)) as service:
            self.csrf(service, user["account"], "Learner!Python8")
            restarted = self.send(service, "GET", path)["pendingAttempt"]
            self.assertEqual((restarted["id"], restarted["status"], restarted["failure"]["code"]),
                             (attempt, "GRADING_FAILED", "MODEL_TASK_INTERRUPTED"))
            self.assertEqual(self.review_schedule(subjective["wrongId"]), original)
            with patch("staudy.grading.now", return_value=midnight):
                new = self.send(service, "POST", grade_path, 202, FIXTURE_MODEL, keyed=True, model=True)
                self.wait_for(service, "/jobs/" + new["attempt"]["jobId"], lambda row: row["status"] == "SUCCEEDED")
            original_job = old["attempt"]["jobId"]
            grading.run_grade(model_stub, UUID(user["id"]).bytes, UUID(started["id"]).bytes, UUID(attempt).bytes,
                              UUID(original_job).bytes, ("OPENAI", "fixture-study"), FIXTURE_KEY)
            self.assertEqual(self.send(service, "GET", "/jobs/" + original_job)["status"], "FAILED")
            score = self.send(service, "GET", path + "/result")
        self.assertEqual(self.review_schedule(subjective["wrongId"]), dict(
            mastery_state="MASTERED", review_stage=1, due_on=date(2026, 12, 4)))
        self.assertEqual((score["correctCount"], score["items"][1]["attempt"]["settledAt"]),
                         (2, "2026-12-02T16:00:00.000000Z"))

    def test_parse_write_failure_retries_without_double_charging(self):
        self.verify_parse_recovery(lose_failure_status=False)

    def test_parse_retries_when_database_cannot_record_failure_status(self):
        self.verify_parse_recovery(lose_failure_status=True)

    def verify_parse_recovery(self, *, lose_failure_status):
        client, _ = self.learner("parse-recovery")
        draft = self.send(client, "POST", "/upload-batches", 201, {"name": "解析重试"}, keyed=True)
        route = f"/upload-batches/{draft['id']}"
        body = b"A transaction commits or rolls back."
        original_run = Transaction.run
        failures = []

        def fail_database_writes(db, statement, *args):
            if "INSERT INTO source_chunks" in statement and not failures:
                failures.append("publish")
                raise pymysql.OperationalError(1205, "Synthetic one-time publication failure")
            if (lose_failure_status and "UPDATE jobs SET status" in statement
                    and args[:2] == ("FAILED", "FILE_PARSE_FAILED") and failures == ["publish"]):
                failures.append("status")
                raise pymysql.OperationalError(1205, "Synthetic failure recording parse status")
            return original_run(db, statement, *args)

        with patch.object(Transaction, "run", fail_database_writes):
            file = self.send(client, "POST", route + "/files", 202, keyed=True,
                             files={"file": ("parse.txt", body, "text/plain")})
            file_id = UUID(file["id"]).bytes
            with transaction() as db:
                job_id = db.one("SELECT id FROM jobs WHERE kind='FILE_PARSE' AND target_id=%s", file_id)["id"]
            job_route = "/jobs/" + str(UUID(bytes=job_id))
            if not lose_failure_status:
                failed = self.wait_for(client, job_route, lambda job: job["status"] == "FAILED")
                self.assertEqual(failed["failure"]["code"], "FILE_PARSE_FAILED")
            saved = self.wait_for(client, route, lambda batch: batch["files"][0]["status"] == "READY")
        self.assertEqual(failures, ["publish", "status"] if lose_failure_status else ["publish"])
        self.assertEqual([entry["id"] for entry in saved["files"]], [file["id"]])
        self.assertEqual(self.send(client, "GET", job_route)["status"], "SUCCEEDED")
        quota = self.send(client, "GET", "/storage/quota")
        self.assertEqual((quota["usedBytes"], quota["reservedBytes"]), (len(body), 0))
        with transaction() as db:
            self.assertEqual(db.all("SELECT body FROM source_chunks WHERE file_id=%s", file_id),
                             [{"body": body.decode()}])

    def test_generation_internal_failure_retries_same_round_without_partial_questions(self):
        client, _ = self.learner("generation-recovery")
        test = self.file_fixture(client)
        self.send(client, "PUT", "/models/consents/OPENAI",
                  payload={"consentVersion": "optimization-1", "accepted": True})
        route = f"/tests/{test['id']}/rounds"

        def fail_model(*_):
            raise RuntimeError("Synthetic failure in model adapter")

        self.app.state.complete = fail_model
        settings = dict(FIXTURE_MODEL, mode="SUBJECTIVE_ONLY", difficulty="ADVANCED", subjectiveCount=2)
        first = self.send(client, "POST", route, 202, settings, keyed=True, model=True)
        round_id = first["round"]["id"]
        round_route = f"/rounds/{round_id}"
        job_route = f"/jobs/{first['jobId']}"
        self.wait_for(client, round_route, lambda row: row["state"] == "FAILED")
        self.assertEqual(self.send(client, "GET", job_route)["failure"]["code"], "INTERNAL_ERROR")

        original_run = Transaction.run
        self.app.state.complete = model_stub

        def fail_round_item(db, statement, *args):
            if "INSERT INTO round_items" in statement:
                raise pymysql.OperationalError(1205, "Synthetic one-time round publication failure")
            return original_run(db, statement, *args)

        retry = dict(FIXTURE_MODEL, retryRoundId=round_id)
        with patch.object(Transaction, "run", fail_round_item):
            self.send(client, "POST", route, 202, retry, keyed=True, model=True)
            failed = self.wait_for(client, round_route, lambda row: row["state"] == "FAILED")
        self.assertEqual(failed["settings"], first["round"]["settings"])
        self.assertEqual(self.send(client, "GET", job_route)["failure"]["code"], "INTERNAL_ERROR")
        with transaction() as db:
            self.assertEqual(db.one("SELECT COUNT(*) n FROM questions WHERE origin_round_id=%s",
                                    UUID(round_id).bytes)["n"], 0)

        accepted = self.send(client, "POST", route, 202, retry, keyed=True, model=True)
        self.assertEqual((accepted["round"]["id"], accepted["jobId"]), (round_id, first["jobId"]))
        ready = self.wait_for(client, round_route, lambda row: row["state"] == "ANSWERING")
        self.assertEqual((ready["questionCount"], ready["settings"]), (2, first["round"]["settings"]))
        self.assertEqual(self.send(client, "GET", job_route)["status"], "SUCCEEDED")

    def test_full_study_upload_grading_timing_followup_review_and_deletion(self):
        client, _ = self.learner("study-test")
        other, _ = self.learner("other-test")
        test = self.file_fixture(client)
        test_id = test["id"]
        base = "/tests/" + test_id
        self.send(other, "GET", base, 404)
        self.assertTrue(self.send(client, "POST", "/models/probe", 200, FIXTURE_MODEL, model=True)["reachable"])
        self.assertEqual(self.send(client, "POST", base + "/rounds", 409, FIXTURE_MODEL, keyed=True, model=True)["code"],
                         "MODEL_CONSENT_REQUIRED")
        self.assertTrue(self.send(client, "PUT", "/models/consents/OPENAI", 200,
                                  dict(consentVersion="optimization-1", accepted=True))["accepted"])
        start = self.send(client, "POST", base + "/rounds", 202,
                          dict(FIXTURE_MODEL, mode="SUBJECTIVE_ONLY", subjectiveCount=2), keyed=True, model=True)
        round_id = start["round"]["id"]
        route = "/rounds/" + round_id
        state = self.wait_for(client, route, lambda row: row["state"] != "GENERATING")
        self.assertEqual(state["state"], "ANSWERING", state)
        self.assertIsNone(state["question"])
        activation = {"position": state["currentPosition"], "progressVersion": state["progressVersion"]}
        active = self.send(client, "POST", route + "/activate", payload=activation)
        self.assertEqual(active["deadlineAt"], self.send(client, "POST", route + "/activate", payload=activation)["deadlineAt"])
        item = active["round"]["question"]["itemId"]
        pending = self.send(client, "POST", route + "/answers", payload=dict(itemId=item, kind="SUBJECTIVE", answerText="Index"))
        self.assertEqual(pending["attempt"]["status"], "NOT_STARTED")
        attempt_id = pending["attempt"]["id"]
        grade_path = route + f"/answers/{attempt_id}/grade"
        self.send(client, "POST", grade_path, 202, dict(FIXTURE_MODEL, model="fixture-fail"), keyed=True, model=True)
        failed = self.wait_for(client, route, lambda row: row["pendingAttempt"]["status"] == "GRADING_FAILED")
        self.assertEqual(failed["pendingAttempt"]["answerText"], "Index")
        self.send(client, "POST", grade_path, 202, FIXTURE_MODEL, keyed=True, model=True)
        review = self.wait_for(client, route, lambda row: row["state"] == "REVIEWING")
        wrong = review["review"]["wrongQuestionId"]
        self.assertFalse(review["review"]["correct"])
        self.assertEqual(review["review"]["sources"][0]["relativePath"], "study/fixture.txt")
        messages = base + f"/wrong-questions/{wrong}/messages"
        content = dict(FIXTURE_MODEL, attemptId=attempt_id, clientMessageId=str(uuid4()), content="What was missing?")
        sent = self.send(client, "POST", messages, 202, content, model=True)
        self.assertEqual(self.wait_for(client, f"/jobs/{sent['jobId']}", lambda job: job["status"] == "SUCCEEDED")["kind"], "FOLLOW_UP")
        self.assertEqual(self.send(client, "GET", messages)["items"][0]["reply"], "Synthetic reply")
        state = self.send(client, "POST", route + "/advance", payload=dict(itemId=item, progressVersion=review["progressVersion"]))
        second = self.send(client, "POST", route + "/activate",
                           payload=dict(position=state["currentPosition"], progressVersion=state["progressVersion"]))["round"]["question"]["itemId"]
        with transaction() as db:
            db.run("UPDATE round_items SET deadline_at=%s WHERE id=%s", now() - timedelta(seconds=1), UUID(second).bytes)
        timeout = self.send(client, "POST", route + "/answers",
                            payload=dict(itemId=second, kind="SUBJECTIVE", answerText="Not submitted"))
        self.assertEqual(timeout["attempt"]["status"], "TIMED_OUT")
        self.assertIsNone(timeout["attempt"]["answerText"])
        self.send(client, "POST", route + "/advance", payload=dict(itemId=second, progressVersion=timeout["round"]["progressVersion"]))
        result = self.send(client, "GET", route + "/result")
        self.assertEqual((result["answeredCount"], result["accuracy"]), (2, 0))
        self.assertEqual(self.send(client, "GET", base + "/wrong-questions")["pendingCount"], 2)
        detail = self.send(client, "GET", base + f"/wrong-questions/{wrong}")
        self.assertEqual(detail["nextWrongQuestionId"], timeout["attempt"]["wrongQuestionId"])
        practice = self.send(client, "POST", base + "/practice-rounds", 201, {}, keyed=True)
        self.assertEqual(practice["round"]["timing"]["status"], "UNTIMED")
        self.assertGreater(self.send(client, "GET", "/storage/quota")["usedBytes"], 0)
        delete = self.send(client, "DELETE", base, 202)
        self.send(client, "GET", route, 404)
        self.wait_for(client, f"/jobs/{delete['jobId']}", lambda job: job["status"] == "SUCCEEDED")
        self.assertEqual(self.send(client, "GET", "/storage/quota")["usedBytes"], 0)

    def test_feedback_and_upload_survive_paired_backup(self):
        client, user = self.learner("paired-test")
        value, base, round_path, original, _, _ = self.settled_question_fixture(client, two_files=False)
        general = self.send(client, "POST", "/feedback", 201, {"content": "Paired backup"}, keyed=True)
        report = self.send(client, "POST", f"{base}/questions/{original['questionId']}/reports",
                           201, {"category": "SOURCE", "description": "Paired source description"}, keyed=True)
        withdrawals = {item["id"]: self.send(client, "POST", f"/feedback/{item['id']}/withdraw")["withdrawnAt"]
                       for item in (general, report)}
        manifest = backup()
        parent = Path(os.environ["STAUDY_BACKUP_DIR"]) / manifest["batchId"]
        self.assertTrue((parent / "database.sql").is_file())
        self.assertEqual(len(manifest["originals"]), 1)
        self.assertEqual(manifest["originals"][0]["size"], value["releasableBytes"])
        archived = manifest["originals"][0]
        self.assertEqual(hashlib.sha256((parent / "originals" / archived["path"]).read_bytes()).hexdigest(), archived["sha256"])
        deleted = self.send(client, "DELETE", "/tests/" + value["id"], 202)
        self.wait_for(client, f"/jobs/{deleted['jobId']}", lambda job: job["status"] == "SUCCEEDED")

        name = "staudy_python_test_restore_" + uuid4().hex[:16]
        with transaction() as db:
            db.run(f"CREATE DATABASE {name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin")
        self.addCleanup(self.drop_restore_schema, name)
        host = database_settings()["host"]
        port = database_settings()["port"]
        restored_files = Path(os.environ["STAUDY_STORAGE_DIR"]).parent / "restore-originals"
        env = dict(os.environ, STAUDY_DB_URL=f"mysql://{host}:{port}/{name}",
                   STAUDY_STORAGE_DIR=str(restored_files))
        completed = subprocess.run([sys.executable, "-m", "staudy", "restore", manifest["batchId"]], env=env,
                                   capture_output=True, text=True, timeout=120)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        with pymysql.connect(**dict(database_settings(), database=name), binary_prefix=True,
                             init_command="SET time_zone='+00:00'") as connection:
            with connection.cursor() as cursor:
                cursor.execute("SELECT content,withdrawn_at FROM user_feedback WHERE submitter_id=%s AND report_category IS NULL",
                               (UUID(user["id"]).bytes,))
                content, when = cursor.fetchone()
                self.assertEqual((content, date_text(when)), ("Paired backup", withdrawals[general["id"]]))
                cursor.execute("""SELECT report_category,report_test_id,report_round_id,report_position,report_description,
                    withdrawn_at
                    FROM user_feedback WHERE id=%s""", (UUID(report["id"]).bytes,))
                category, test_id, round_id, position, description, when = cursor.fetchone()
                self.assertEqual((category, test_id, round_id, position, description, date_text(when)),
                                 ("SOURCE", UUID(value["id"]).bytes, UUID(round_path.split("/")[-1]).bytes, 1,
                                  "Paired source description", withdrawals[report["id"]]))
                cursor.execute("SELECT COUNT(*) FROM tests WHERE id=%s", (UUID(value["id"]).bytes,))
                self.assertEqual(cursor.fetchone()[0], 0)
                self.assertFalse(any(path.is_file() and path.name != INSTANCE for path in restored_files.rglob("*")))
        script = """
import json
import sys
from test_application import ApplicationTest, TabClient, create_app, model_stub

case = ApplicationTest()
expected = json.loads(sys.argv[2])
with TabClient(create_app(model_stub)) as tab:
    case.csrf(tab, sys.argv[1], "Learner!Python8")
    entries = case.send(tab, "GET", "/feedback")["items"]
    assert {entry["id"]: entry["withdrawnAt"] for entry in entries} == expected
    assert all(entry["content"] == "反馈已由用户撤回" and entry["status"] == "WITHDRAWN" for entry in entries)
    report = next(entry["questionReport"] for entry in entries if entry["kind"] == "QUESTION_REPORT")
    assert report["description"] is None and report["resourceState"] == "DELETED"
"""
        paths = os.pathsep.join((str(Path.cwd()), str(Path(__file__).resolve().parent)))
        restored = subprocess.run([sys.executable, "-c", script, user["account"], json.dumps(withdrawals)],
                                  env=dict(env, PYTHONPATH=paths), capture_output=True, text=True, timeout=30)
        self.assertEqual(restored.returncode, 0, restored.stderr)

    def drop_restore_schema(self, name):
        with transaction() as db:
            db.run(f"DROP DATABASE {name}")

    def test_u3_tab_binding_cookies_csrf_and_business_scope(self):
        _, a = self.learner("tab-a")
        _, b = self.learner("tab-b")
        password = "Learner!Python8"
        browser = TabClient(self.app, base_url="https://testserver")
        self.addCleanup(browser.close)
        first = browser.headers[TAB_HEADER]
        second = str(uuid4())
        with patch.dict(os.environ, {"STAUDY_SECURE_COOKIE": "true"}):
            for context, user in ((first, a), (second, b)):
                browser.headers[TAB_HEADER] = context
                anonymous = browser.get("/api/v1/auth/session")
                cookie = anonymous.headers["Set-Cookie"]
                self.assertTrue(cookie.startswith(cookie_name(context) + "="))
                for attribute in ("Path=/api/v1", "HttpOnly", "Secure", "SameSite=lax"):
                    self.assertIn(attribute, cookie)
                self.assertEqual(anonymous.headers["Cache-Control"], "no-store")
                self.csrf(browser, user["account"], password)
                self.send(browser, "POST", "/feedback", 201, {"content": user["account"]}, keyed=True)

            first_session = browser.get("/api/v1/auth/session", headers={TAB_HEADER: first}).json()["data"]
            self.assertEqual(first_session["user"]["id"], a["id"])
            failed = browser.post("/api/v1/feedback", headers={"X-CSRF-TOKEN": first_session["csrfToken"]},
                                  json={"content": "untrusted"})
            self.assertEqual(failed.json()["error"]["code"], "CSRF_INVALID")

            unknown = str(uuid4())
            browser.cookies.set(cookie_name(unknown), browser.cookies.get(cookie_name(first)), path="/api/v1")
            self.assertEqual(browser.get("/api/v1/feedback", headers={TAB_HEADER: unknown}).status_code, 401)
            self.assertFalse(browser.get("/api/v1/auth/session", headers={TAB_HEADER: unknown}).json()["data"]["authenticated"])
            browser.cookies.set("STAUDY_SESSION", browser.cookies.get(cookie_name(first)), path="/")
            legacy = browser.get("/api/v1/auth/session", headers={TAB_HEADER: str(uuid4())})
            self.assertFalse(legacy.json()["data"]["authenticated"])
            for invalid_context in ("", "invalid"):
                response = browser.get("/api/v1/auth/session", headers={TAB_HEADER: invalid_context})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["error"]["field"], "tabContextId")
                for method in ("GET", "POST"):
                    response = browser.request(method, "/api/v1/feedback", headers={TAB_HEADER: invalid_context})
                    self.assertEqual(response.json()["error"]["code"], "AUTH_REQUIRED")

            browser.headers[TAB_HEADER] = first
            self.assertEqual([item["content"] for item in self.send(browser, "GET", "/feedback")["items"]], [a["account"]])
            self.send(browser, "POST", "/auth/logout", 204)
            self.assertIsNone(browser.cookies.get(cookie_name(first)))
            browser.headers[TAB_HEADER] = second
            self.assertEqual([item["content"] for item in self.send(browser, "GET", "/feedback")["items"]], [b["account"]])

    def test_u3_idle_and_password_reset_are_scoped(self):
        first, user = self.learner("tab-activity")
        second = TabClient(self.app)
        self.addCleanup(second.close)
        started = now()
        with patch("staudy.accounts.now", return_value=started):
            for tab in (first, second):
                self.csrf(tab, user["account"], "Learner!Python8")
        with patch("staudy.accounts.now", return_value=started + timedelta(seconds=1799)):
            second_csrf = second.get("/api/v1/auth/session").json()["data"]["csrfToken"]
            self.send(second, "GET", "/feedback")
            extended = self.send(first, "POST", "/auth/activity")["idleExpiresAt"]
        with patch("staudy.accounts.now", return_value=started + timedelta(minutes=30)):
            expired = second.post("/api/v1/auth/activity", headers={"X-CSRF-TOKEN": second_csrf})
            self.assertEqual(expired.status_code, 401)
            self.assertEqual(expired.json()["error"]["code"], "SESSION_EXPIRED")
            self.assertEqual(first.get("/api/v1/auth/session").json()["data"]["idleExpiresAt"], extended)
            self.csrf(second, user["account"], "Learner!Python8")

        self.send(self.admin, "POST", f"/admin/users/{user['id']}/reset-password", 200,
                  {"temporaryPassword": "Stage1!Reset9"}, keyed=True)
        for tab in (first, second):
            self.assertEqual(tab.get("/api/v1/feedback").json()["error"]["code"], "AUTH_REQUIRED")
        self.send(self.admin, "GET", "/admin/users")
        self.csrf(first, user["account"], "Stage1!Reset9", "Stage1!Changed9")
        self.send(first, "GET", "/feedback")

    def test_u3_account_deletion_preserves_history_and_revokes_every_target_tab(self):
        first, target = self.learner("deleted-target")
        other, _ = self.learner("kept-account")
        second = TabClient(self.app)
        self.addCleanup(second.close)
        password = "Learner!Python8"
        self.csrf(second, target["account"], password)
        self.send(first, "POST", "/feedback", 201, {"content": "Retain submitted feedback"}, keyed=True)
        path = f"/admin/users/{target['id']}"
        csrf = self.send(second, "GET", "/auth/session")["csrfToken"]

        self.assertEqual(self.send(other, "DELETE", path, 403)["code"], "FORBIDDEN")
        admin_csrf = self.send(self.admin, "GET", "/auth/session")["csrfToken"]
        wrong_csrf = self.admin.delete("/api/v1" + path, headers={"X-CSRF-TOKEN": csrf})
        self.assertEqual((wrong_csrf.status_code, wrong_csrf.json()["error"]["code"]), (403, "CSRF_INVALID"))
        self.assertEqual(self.send(self.admin, "DELETE", f"/admin/users/{uuid4()}", 404)["code"], "RESOURCE_NOT_FOUND")
        operator = self.send(self.admin, "GET", "/auth/session")["user"]
        self.assertEqual(self.send(self.admin, "DELETE", f"/admin/users/{operator['id']}", 409)["code"],
                         "ACCOUNT_DELETE_PROTECTED")

        granted = self.admin.delete("/api/v1" + path, headers={"X-CSRF-TOKEN": admin_csrf})
        self.assertEqual(granted.status_code, 200, granted.text)
        deletion = granted.json()["data"]
        self.assertEqual(set(deletion), {"id", "accountStatus", "deletedAt"})
        self.assertEqual((deletion["id"], deletion["accountStatus"]), (target["id"], "DELETED"))
        self.assertTrue(deletion["deletedAt"].endswith("Z"))
        self.assertEqual(self.send(self.admin, "DELETE", path), deletion)
        listed = {user["id"]: user for user in self.send(self.admin, "GET", "/admin/users")["items"]}
        self.assertEqual(listed[target["id"]]["deletedAt"], deletion["deletedAt"])
        self.assertEqual(listed[operator["id"]]["accountStatus"], "ACTIVE")
        self.assertEqual(self.send(self.admin, "POST", path + "/reset-password", 409,
                                   {"temporaryPassword": "Retained!Reset4"}, keyed=True)["code"], "ACCOUNT_DELETED")

        for tab in (first, second):
            denied = tab.get("/api/v1/feedback")
            self.assertEqual((denied.status_code, denied.json()["error"]["code"]), (401, "ACCOUNT_UNAVAILABLE"))
        denied = second.post("/api/v1/feedback", headers={"X-CSRF-TOKEN": csrf, "Idempotency-Key": str(uuid4())},
                             json={"content": "Reject write after deletion"})
        self.assertEqual((denied.status_code, denied.json()["error"]["code"]), (401, "ACCOUNT_UNAVAILABLE"))
        refreshed = second.get("/api/v1/auth/session")
        self.assertEqual(refreshed.headers["X-Account-Unavailable"], "1")
        self.assertFalse(refreshed.json()["data"]["authenticated"])
        for supplied, expected in ((password, "ACCOUNT_UNAVAILABLE"), ("Wrong!Pw9", "BAD_CREDENTIALS")):
            self.assertEqual(self.send(second, "POST", "/auth/login", 401,
                                       {"account": target["account"], "password": supplied})["code"], expected)
        self.send(other, "GET", "/feedback")
        self.assertIn("Retain submitted feedback",
                      [entry["content"] for entry in self.send(self.admin, "GET", "/admin/feedback")["items"]])

    def test_u3_delete_journal_failure_and_concurrent_retries_preserve_first_record(self):
        other, other_user = self.learner("backup-operator")
        first, target = self.learner("journal-target")
        with transaction() as db:
            db.run("UPDATE users SET role='ADMIN' WHERE id=%s", UUID(other_user["id"]).bytes)
        path = f"/admin/users/{target['id']}"
        operator = self.send(self.admin, "GET", "/auth/session")["user"]
        self.assertEqual(self.send(self.admin, "DELETE", f"/admin/users/{other_user['id']}", 409)["code"],
                         "ACCOUNT_DELETE_PROTECTED")
        reset_path = path + "/reset-password"
        reset = {"temporaryPassword": "Delete!Reset9"}
        reset_key = str(uuid4())
        self.send(self.admin, "POST", reset_path, payload=reset, request_key=reset_key)
        self.csrf(first, target["account"], reset["temporaryPassword"], "Delete!Changed9")
        archive = Path(os.environ["STAUDY_DELETION_JOURNAL_DIR"])
        marker = archive / ".staudy-archive-id"
        archive_id = marker.read_text(encoding="utf-8")
        marker.write_text("unavailable-test-volume", encoding="utf-8")
        try:
            self.assertEqual(self.send(self.admin, "DELETE", path, 503)["code"], "DELETE_PENDING_PERSISTENCE")
            self.assertEqual(self.send(first, "GET", "/tests", 401)["code"], "ACCOUNT_UNAVAILABLE")
            item = next(row for row in self.send(self.admin, "GET", "/admin/users")["items"]
                        if row["id"] == target["id"])
            self.assertTrue(item["deletionPending"])
            self.assertFalse(list(archive.glob("account-*.json")))
        finally:
            marker.write_text(archive_id, encoding="utf-8")
        self.assertEqual(self.send(self.admin, "POST", reset_path, 409, reset, request_key=reset_key)["code"], "ACCOUNT_DELETED")
        with ThreadPoolExecutor(max_workers=2) as pool:
            retries = [pool.submit(self.send, tab, "DELETE", path) for tab in (other, self.admin)]
            results = [retry.result(timeout=10) for retry in retries]
        self.assertEqual(results, [results[0]] * 2)
        self.assertEqual(results[0]["deletedAt"], item["deletedAt"])
        files = list(archive.glob("account-*.json"))
        self.assertEqual(len(files), 1)
        record = json.loads(files[0].read_text(encoding="utf-8"))
        self.assertEqual((record["deletedBy"], record["userId"], record["deletedAt"]),
                         (operator["id"], target["id"], item["deletedAt"]))
        self.assertEqual(self.send(self.admin, "DELETE", path), results[0])

    def delete_user_fixture(self, user):
        return self.send(self.admin, "DELETE", f"/admin/users/{user['id']}")

    def upload_snapshot(self, user):
        owner = UUID(user["id"]).bytes
        with transaction() as db:
            quota = db.one("SELECT used_bytes,reserved_bytes FROM users WHERE id=%s", owner)
            files = db.all("""SELECT f.id,f.stage,f.status,f.charge,f.sha256,f.storage_key,
                (SELECT COUNT(*) FROM source_chunks WHERE file_id=f.id) chunks
                FROM files f WHERE f.user_id=%s ORDER BY id""", owner)
        return quota, [(row, hashlib.sha256(storage_path(row["storage_key"]).read_bytes()).digest())
                       for row in files]

    def test_u3_upload_registration_and_parsing_obey_account_commit_order(self):
        data = b"Synthetic indexed transaction practice for both upload races."
        for delete_first in (True, False):
            with self.subTest(operation="registration", delete_first=delete_first):
                client, user = self.learner("upload-order")
                draft = self.send(client, "POST", "/upload-batches", 201, {"name": "Registration race"}, keyed=True)
                route = f"/upload-batches/{draft['id']}"
                entered, resume = Event(), Event()
                scan = uploads.scan

                def before_registration(*args):
                    info = scan(*args)
                    entered.set()
                    if not resume.wait(10):
                        raise RuntimeError("Upload race was not released")
                    return info

                with patch("staudy.uploads.scan", before_registration), ThreadPoolExecutor() as pool:
                    incoming = pool.submit(self.send, client, "POST", route + "/files", 401 if delete_first else 202,
                                           keyed=True, files={"file": ("order.txt", data, "text/plain")})
                    try:
                        self.assertTrue(entered.wait(6))
                        if delete_first:
                            self.delete_user_fixture(user)
                    finally:
                        resume.set()
                    response = incoming.result(timeout=15)
                if delete_first:
                    self.assertEqual(response["code"], "ACCOUNT_UNAVAILABLE")
                    self.assertEqual(self.upload_snapshot(user), (dict(used_bytes=0, reserved_bytes=0), []))
                else:
                    self.wait_for(client, route, lambda row: row["files"][0]["status"] == "READY")
                    before = self.upload_snapshot(user)
                    self.delete_user_fixture(user)
                    self.assertEqual(self.upload_snapshot(user), before)
                    self.assertEqual(before[0], dict(used_bytes=len(data), reserved_bytes=0))
                    self.assertEqual(before[1][0][0]["sha256"], hashlib.sha256(data).digest())

            with self.subTest(operation="parsing", delete_first=delete_first):
                client, user = self.learner("parse-order")
                draft = self.send(client, "POST", "/upload-batches", 201, {"name": "Parse race"}, keyed=True)
                route = f"/upload-batches/{draft['id']}"
                entered, resume = Event(), Event()
                parser = uploads.documents.parse

                def before_parsing(*args):
                    result = parser(*args)
                    entered.set()
                    if not resume.wait(10):
                        raise RuntimeError("Parse race was not released")
                    return result

                with patch("staudy.uploads.documents.parse", before_parsing):
                    self.send(client, "POST", route + "/files", 202, keyed=True,
                              files={"file": ("parse.txt", data, "text/plain")})
                    try:
                        self.assertTrue(entered.wait(6))
                        if delete_first:
                            self.delete_user_fixture(user)
                            before = self.upload_snapshot(user)
                    finally:
                        resume.set()
                    # The worker holds this lock through its result transaction.
                    with uploads.STORAGE_LOCK:
                        pass
                if not delete_first:
                    self.wait_for(client, route, lambda row: row["files"][0]["status"] == "READY")
                    before = self.upload_snapshot(user)
                    self.delete_user_fixture(user)
                after = self.upload_snapshot(user)
                self.assertEqual(before, after)
                file, digest = after[1][0]
                self.assertEqual((file["status"], file["chunks"]),
                                 ("PROCESSING", 0) if delete_first else ("READY", 1))
                self.assertEqual(digest, hashlib.sha256(data).digest())
                self.assertEqual(after[0], dict(used_bytes=len(data), reserved_bytes=0))

    def test_u3_followup_stream_terminal_snapshot(self):
        client, _ = self.learner("follow-up-stream")
        _, base, route, _, _, question = self.settled_question_fixture(client, two_files=False)
        wrong = self.send(client, "POST", route + "/answers",
                          payload=dict(itemId=question["itemId"], selectedOptionIds=["D"]))["attempt"]
        path = f"{base}/wrong-questions/{wrong['wrongQuestionId']}/messages"
        payload = dict(FIXTURE_MODEL, attemptId=wrong["id"], clientMessageId=str(uuid4()), content="请解释")
        accepted = self.send(client, "POST", path, 202, payload, model=True)
        self.wait_for(client, f"/jobs/{accepted['jobId']}", lambda job: job["status"] == "SUCCEEDED")
        endpoint = f"{path}/{accepted['turn']['id']}/events?jobId={accepted['jobId']}"
        response = client.get("/api/v1" + endpoint, headers={"Accept": "text/event-stream"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "text/event-stream; charset=utf-8")
        self.assertEqual(response.headers["cache-control"], "no-store")
        lines = response.text.splitlines()
        self.assertEqual(lines[:2], ["event: snapshot", "id: 2"])
        self.assertEqual(json.loads(lines[2].removeprefix("data: ")), dict(
            jobId=accepted["jobId"], turnId=accepted["turn"]["id"], seq=2, status="SUCCEEDED", text="", failure=None,
        ))
        self.assertEqual(self.send(client, "GET", path)["items"][0]["reply"], "Synthetic reply")

    def test_u3_stream_failure_discards_text_and_current_retry_owns_reply(self):
        client, _ = self.learner("stream-current-job")
        _, base, route, _, _, question = self.settled_question_fixture(client, two_files=False)
        wrong = self.send(client, "POST", route + "/answers",
                          payload=dict(itemId=question["itemId"], selectedOptionIds=["D"]))["attempt"]
        path = f"{base}/wrong-questions/{wrong['wrongQuestionId']}/messages"
        entered, released = Event(), Event()

        def old_response(*args):
            yield "中断前正文"
            entered.set()
            if not released.wait(15):
                raise RuntimeError("Controlled old completion was not released")
            yield "旧结果不得覆盖"

        def failed_reply(*args):
            yield "临时正文"
            yield FIXTURE_KEY[:5]
            yield FIXTURE_KEY[5:]

        payload = dict(FIXTURE_MODEL, attemptId=wrong["id"], clientMessageId=str(uuid4()), content="控制追问")
        with patch.object(self.app.state, "followup_transport", old_response):
            old = self.send(client, "POST", path, 202, payload, model=True)
        self.assertTrue(entered.wait(6))
        try:
            recover_background_work()
            failed = self.send(client, "GET", path)["items"][0]
            self.assertIsNone(failed["reply"])
            self.assertEqual(failed["failure"]["code"], "MODEL_TASK_INTERRUPTED")
            with patch.object(self.app.state, "followup_transport", failed_reply):
                dropped = self.send(client, "POST", path, 202, payload, model=True)
            self.wait_for(client, f"/jobs/{dropped['jobId']}", lambda job: job["status"] == "FAILED")
            bad = self.send(client, "GET", path)["items"][0]
            self.assertIsNone(bad["reply"])
            self.assertEqual(bad["failure"]["code"], "MODEL_REPLY_INVALID")
            with patch.object(self.app.state, "followup_transport", lambda *args: iter(("完整中文", "\n第二段"))):
                latest = self.send(client, "POST", path, 202, payload, model=True)
            self.wait_for(client, f"/jobs/{latest['jobId']}", lambda job: job["status"] == "SUCCEEDED")
        finally:
            released.set()
        self.assertEqual(len({old["jobId"], dropped["jobId"], latest["jobId"]}), 3)
        self.assertEqual({item["turn"]["id"] for item in (old, dropped, latest)}, {old["turn"]["id"]})
        self.assertEqual(self.send(client, "GET", f"/jobs/{old['jobId']}")["status"], "FAILED")
        self.assertEqual(self.send(client, "GET", path)["items"][0]["reply"], "完整中文\n第二段")

    def test_u3_stream_rejects_blank_truncated_and_split_credential(self):
        from followup_stream_fixture import stream

        client, _ = self.learner("followup-upstream")
        _, base, route, _, _, question = self.settled_question_fixture(client, two_files=False)
        wrong = self.send(client, "POST", route + "/answers",
                          payload=dict(itemId=question["itemId"], selectedOptionIds=["D"]))["attempt"]
        path = f"{base}/wrong-questions/{wrong['wrongQuestionId']}/messages"
        gates = Path(self.enter_temp())
        with (
            patch.dict(os.environ, STAUDY_TEST_STREAM_GATES=str(gates)),
            patch.object(models.httpx, "stream", stream),
            patch.object(self.app.state, "followup_transport", models.stream_reply),
        ):
            for mode in ("blank", "truncated", "secret"):
                with self.subTest(mode=mode):
                    gate = gates / mode
                    gate.mkdir()
                    payload = dict(FIXTURE_MODEL, attemptId=wrong["id"], clientMessageId=str(uuid4()),
                                   content=f"[stream:{mode}:{mode}]")
                    accepted = self.send(client, "POST", path, 202, payload, model=True)
                    for _ in range(150):
                        if (gate / "first").is_file():
                            break
                        time.sleep(.02)
                    self.assertTrue((gate / "first").is_file())
                    endpoint = f"/api/v1{path}/{accepted['turn']['id']}/events?jobId={accepted['jobId']}"
                    with ThreadPoolExecutor(max_workers=1) as pool:
                        visible = pool.submit(client.get, endpoint)
                        time.sleep(.4)
                        (gate / "release").touch()
                        response = visible.result(timeout=7)
                    self.assertEqual(response.status_code, 200)
                    self.assertIn("event: error", response.text)
                    self.assertNotIn("event: done", response.text)
                    self.assertNotIn(FIXTURE_KEY, response.text)
                    self.assertNotIn("思考内容不得显示", response.text)
                    self.assertNotIn("第二段", response.text)
                    self.assertEqual(self.send(client, "GET", f"/jobs/{accepted['jobId']}")["failure"]["code"],
                                     "MODEL_REPLY_INVALID")
                    self.assertIsNone(self.send(client, "GET", path)["items"][-1]["reply"])

    def test_u3_stream_closes_on_logout_expiry_reset_and_deletions(self):
        other, _ = self.learner("stream-other")
        for action in ("logout", "expiry", "reset", "test_delete", "account_delete"):
            with self.subTest(action=action):
                client, user = self.learner("stream-revoke")
                _, base, route, first, _, current = self.settled_question_fixture(client, two_files=False)
                wrong = self.send(client, "POST", route + "/answers",
                                  payload=dict(itemId=current["itemId"], selectedOptionIds=["D"]))["attempt"]
                first_wrong = next(item["id"] for item in self.send(client, "GET", base + "/wrong-questions")["items"]
                                   if item["questionId"] == first["questionId"])
                path = f"{base}/wrong-questions/{wrong['wrongQuestionId']}/messages"
                entered, released, observed = Event(), Event(), Event()
                original = self.app.state.followup_transport
                calls = []

                def transport(*args):
                    calls.append(args[0])
                    yield "首段中文\n\n"
                    entered.set()
                    if not released.wait(15):
                        raise RuntimeError("The controlled reply was not released")
                    yield "第二段"

                original_check = followup_stream.stream_state

                def checked(*args):
                    state = original_check(*args)
                    if current_thread().name == "AnyIO worker thread":
                        observed.set()
                    return state

                self.app.state.followup_transport = transport
                try:
                    payload = dict(FIXTURE_MODEL, attemptId=wrong["id"], clientMessageId=str(uuid4()), content="控制追问")
                    accepted = self.send(client, "POST", path, 202, payload, model=True)
                    self.assertTrue(entered.wait(6))
                    turn_id, job_id = accepted["turn"]["id"], accepted["jobId"]
                    endpoint = f"{path}/{turn_id}/events?jobId={job_id}"
                    self.assertEqual(self.send(client, "POST", path, 202, payload)["jobId"], job_id)
                    self.assertEqual(self.send(other, "GET", endpoint, 404)["code"], "RESOURCE_NOT_FOUND")
                    self.assertEqual(self.send(client, "GET", endpoint.replace(wrong["wrongQuestionId"], first_wrong), 404)["code"],
                                     "RESOURCE_NOT_FOUND")
                    with patch("staudy.followup_stream.stream_state", side_effect=checked), ThreadPoolExecutor() as pool:
                        opened = pool.submit(client.get, "/api/v1" + endpoint)
                        try:
                            self.assertTrue(observed.wait(6))
                            time.sleep(.35)
                            if action == "logout":
                                self.send(client, "POST", "/auth/logout", 204)
                            elif action == "expiry":
                                context_id = client.headers[TAB_HEADER]
                                token = client.cookies.get(cookie_name(context_id))
                                self.app.state.sessions.get(token, context_id).deadline = now() - timedelta(seconds=1)
                            elif action == "reset":
                                self.send(self.admin, "POST", f"/admin/users/{user['id']}/reset-password",
                                          payload={"temporaryPassword": "Stage6!TempPass91"}, keyed=True)
                            elif action == "test_delete":
                                self.send(client, "DELETE", base, 202)
                            else:
                                self.delete_user_fixture(user)
                            response = opened.result(timeout=5)
                        finally:
                            released.set()
                    self.assertEqual(response.status_code, 200)
                    self.assertIn("首段中文", response.text)
                    self.assertNotIn("第二段", response.text)
                    self.assertNotIn("event: done", response.text)
                    expected = 404 if action == "test_delete" else 401
                    self.assertEqual(client.get("/api/v1" + endpoint).status_code, expected)
                    self.assertTrue(self.send(other, "GET", "/auth/session")["authenticated"])
                    self.assertEqual(len(calls), 1)
                    if action in ("test_delete", "account_delete"):
                        with transaction() as db:
                            stored = db.one("SELECT assistant_text,status FROM chat_turns WHERE id=UUID_TO_BIN(%s)", turn_id)
                            self.assertTrue(stored is None or stored["assistant_text"] is None)
                finally:
                    released.set()
                    self.app.state.followup_transport = original

    def test_u3_generation_grading_and_followup_obey_account_commit_order(self):
        for operation in ("generation", "grading", "followup"):
            for delete_first in (True, False):
                with self.subTest(operation=operation, delete_first=delete_first):
                    client, user = self.learner("job-order")
                    study = self.file_fixture(client, "Model work order")
                    base = "/tests/" + study["id"]
                    self.send(client, "PUT", "/models/consents/OPENAI",
                              payload=dict(consentVersion="optimization-1", accepted=True))
                    model = dict(FIXTURE_MODEL, mode="SUBJECTIVE_ONLY", subjectiveCount=2)
                    target = base + "/rounds"
                    payload = model
                    if operation != "generation":
                        started = self.send(client, "POST", target, 202, model, keyed=True, model=True)
                        route = "/rounds/" + started["round"]["id"]
                        ready = self.wait_for(client, route, lambda row: row["state"] == "ANSWERING")
                        active = self.send(client, "POST", route + "/activate", payload=dict(
                            position=ready["currentPosition"], progressVersion=ready["progressVersion"]))["round"]
                        saved = self.send(client, "POST", route + "/answers", payload=dict(
                            itemId=active["question"]["itemId"], kind="SUBJECTIVE", answerText="Index"))
                        attempt = saved["attempt"]["id"]
                        target = f"{route}/answers/{attempt}/grade"
                        payload = FIXTURE_MODEL
                        if operation == "followup":
                            self.send(client, "POST", target, 202, payload, keyed=True, model=True)
                            review = self.wait_for(client, route, lambda row: row["state"] == "REVIEWING")
                            target = base + f"/wrong-questions/{review['review']['wrongQuestionId']}/messages"
                            payload = dict(FIXTURE_MODEL, attemptId=attempt, clientMessageId=str(uuid4()),
                                           content="Why is this answer incomplete?")

                    entered, resume = Event(), Event()
                    futures = []
                    pool = getattr(self.app.state, operation).pool
                    submit = pool.submit

                    def hold_model(*args):
                        entered.set()
                        if not resume.wait(10):
                            raise RuntimeError("Model race was not released")
                        return model_stub(*args)

                    def record_worker(*args, **kwargs):
                        future = submit(*args, **kwargs)
                        futures.append(future)
                        return future

                    with patch.object(self.app.state, "complete", hold_model), patch.object(pool, "submit", record_worker):
                        opened = self.send(client, "POST", target, 202, payload, keyed=True, model=True)
                        job = opened["attempt"]["jobId"] if operation == "grading" else opened["jobId"]
                        try:
                            self.assertTrue(entered.wait(6))
                            if delete_first:
                                self.delete_user_fixture(user)
                        finally:
                            resume.set()
                        futures[0].result(timeout=15)
                    if not delete_first:
                        self.assertEqual(self.send(client, "GET", f"/jobs/{job}")["status"], "SUCCEEDED")
                        self.delete_user_fixture(user)
                    with transaction() as db:
                        entry = db.one("SELECT * FROM jobs WHERE id=%s", UUID(job).bytes)
                        self.assertEqual(entry["status"], "RUNNING" if delete_first else "SUCCEEDED")
                        if operation == "generation":
                            output = db.one("SELECT COUNT(*) n FROM questions WHERE origin_round_id=%s", entry["target_id"])
                            self.assertEqual(output["n"], 0 if delete_first else 2)
                        elif operation == "grading":
                            output = db.one("SELECT status,answer_text,grading_reason FROM attempts WHERE id=%s", entry["target_id"])
                            self.assertEqual(output["status"], "GRADING" if delete_first else "GRADED")
                            self.assertEqual(output["answer_text"], "Index")
                            self.assertEqual(output["grading_reason"], None if delete_first else "Required points comparison")
                        else:
                            output = db.one("SELECT status,user_text,assistant_text FROM chat_turns WHERE id=%s", entry["target_id"])
                            self.assertEqual(output["status"], "RUNNING" if delete_first else "SUCCEEDED")
                            self.assertEqual(output["user_text"], payload["content"])
                            self.assertEqual(output["assistant_text"], None if delete_first else "Synthetic reply")

    def test_u3_create_test_uses_valid_selected_files_and_one_committed_batch(self):
        first, learner = self.learner("draft-selection")
        other, _ = self.learner("draft-different-account")
        second = TabClient(self.app)
        self.addCleanup(second.close)
        self.csrf(second, learner["account"], "Learner!Python8")
        existing = self.file_fixture(first, "Existing test name")
        foreign = self.file_fixture(other, "Other account test")
        draft = self.send(first, "POST", "/upload-batches", 201, {"name": "Upload selection"}, keyed=True)
        route = f"/upload-batches/{draft['id']}"
        files = []
        for name, body in (("keep.txt", b"Index and query. Selected only."),
                           ("omit.txt", b"Valid but intentionally not selected."), ("failed.txt", b"   ")):
            files.append(self.send(first, "POST", route + "/files", 202, keyed=True,
                                   files={"file": (name, body, "text/plain")}))
        self.wait_for(first, route, lambda batch: {file["status"] for file in batch["files"]} == {"READY", "FAILED"})
        for ids, status, code in (
            ([], 400, "VALIDATION_ERROR"),
            (["invalid-id"], 400, "VALIDATION_ERROR"),
            ([files[0]["id"]] * 2, 400, "VALIDATION_ERROR"),
            ([existing["files"][0]["id"]], 404, "RESOURCE_NOT_FOUND"),
            ([foreign["files"][0]["id"]], 404, "RESOURCE_NOT_FOUND"),
            ([files[2]["id"]], 409, "FILE_NOT_READY"),
        ):
            with self.subTest(code=code, ids=ids):
                submitted = dict(name="Upload selection", batchId=draft["id"], fileIds=ids)
                self.assertEqual(self.send(first, "POST", "/tests", status, submitted, keyed=True)["code"], code)

        selected = [files[0]["id"]]
        body = dict(name="Existing test name", batchId=draft["id"], fileIds=selected)
        self.assertEqual(self.send(other, "POST", "/tests", 404, body, keyed=True)["code"], "RESOURCE_NOT_FOUND")
        wrong_name_key = str(uuid4())
        self.assertEqual(self.send(first, "POST", "/tests", 409, body, request_key=wrong_name_key)["code"], "TEST_NAME_EXISTS")
        self.assertEqual(self.send(first, "GET", route)["status"], "OPEN")
        self.assertEqual([row["id"] for row in self.send(first, "GET", "/tests")["items"]], [existing["id"]])

        body["name"] = "Confirmed selection"
        requests = [(tab, {"X-CSRF-TOKEN": self.send(tab, "GET", "/auth/session")["csrfToken"],
                           "Idempotency-Key": str(uuid4())}) for tab in (first, second)]
        with ThreadPoolExecutor(max_workers=2) as pool:
            submissions = [pool.submit(tab.post, "/api/v1/tests", json=body, headers=headers)
                           for tab, headers in requests]
            replies = [submission.result(timeout=15) for submission in submissions]
        self.assertEqual(sorted(response.status_code for response in replies), [201, 409])
        winner = next(response.json()["data"] for response in replies if response.status_code == 201)
        loser = next(response.json()["error"] for response in replies if response.status_code == 409)
        self.assertEqual((loser["code"], loser["details"]["testId"]), ("UPLOAD_BATCH_COMMITTED", winner["id"]))
        winners_index = next(index for index, response in enumerate(replies) if response.status_code == 201)
        tab, headers = requests[winners_index]
        replay = tab.post("/api/v1/tests", json=body, headers=headers)
        self.assertEqual(replay.status_code, 201)
        self.assertEqual(replay.json()["data"]["id"], winner["id"])
        self.assertEqual([item["id"] for item in winner["files"]], selected)
        self.assertEqual(winner["difficulty"], "COURSE_EXAM")
        self.assertIsNone(self.send(first, "GET", f"/tests/{winner['id']}/resume")["round"])
        self.assertEqual(self.send(first, "GET", route)["testId"], winner["id"])
        self.assertEqual(len(self.send(first, "GET", "/tests")["items"]), 2)
        with transaction() as db:
            registered = db.all("SELECT id FROM files WHERE test_id=%s", UUID(winner["id"]).bytes)
        self.assertEqual([uuid_text(item["id"]) for item in registered], selected)

    def test_u3_deadline_settlement_obeys_account_commit_order(self):
        for delete_first in (True, False):
            with self.subTest(delete_first=delete_first):
                client, user = self.learner("deadline-order")
                study = self.file_fixture(client, "Deadline order")
                self.send(client, "PUT", "/models/consents/OPENAI",
                          payload=dict(consentVersion="optimization-1", accepted=True))
                start = self.send(client, "POST", f"/tests/{study['id']}/rounds", 202, FIXTURE_MODEL, keyed=True, model=True)
                route = "/rounds/" + start["round"]["id"]
                ready = self.wait_for(client, route, lambda row: row["state"] == "ANSWERING")
                active = self.send(client, "POST", route + "/activate", payload=dict(
                    position=ready["currentPosition"], progressVersion=ready["progressVersion"]))["round"]
                item_id = UUID(active["question"]["itemId"]).bytes
                entered, resume = Event(), Event()
                future_time = now() + timedelta(minutes=2)
                all_rows = Transaction.all

                def controlled_clock():
                    return future_time if current_thread().name.startswith("due-race") else now()

                def read_due(db, sql, *args):
                    rows = all_rows(db, sql, *args)
                    if current_thread().name.startswith("due-race") and "i.deadline_at<=%s" in sql:
                        entered.set()
                        if not resume.wait(10):
                            raise RuntimeError("Deadline race was not released")
                    return rows

                with (
                    patch("staudy.rounds.now", controlled_clock),
                    patch.object(Transaction, "all", read_due),
                    ThreadPoolExecutor(thread_name_prefix="due-race") as pool,
                ):
                    settlement = pool.submit(rounds.settle_deadlines)
                    try:
                        self.assertTrue(entered.wait(6))
                        if delete_first:
                            self.delete_user_fixture(user)
                    finally:
                        resume.set()
                    settlement.result(timeout=15)
                if not delete_first:
                    self.assertEqual(self.send(client, "GET", route)["state"], "REVIEWING")
                    self.delete_user_fixture(user)
                with transaction() as db:
                    attempt = db.one("SELECT status FROM attempts WHERE item_id=%s", item_id)
                    self.assertEqual(attempt, None if delete_first else {"status": "TIMED_OUT"})

    def test_session_expiry_and_mixed_round_distribution(self):
        client, user = self.learner("session-test")
        session = client.get("/api/v1/auth/session").json()["data"]
        self.assertIsNotNone(session["idleExpiresAt"])
        context = client.headers[TAB_HEADER]
        cookie = client.cookies.get(cookie_name(context))
        entry = self.app.state.sessions.get(cookie, context)
        self.assertEqual(session["idleExpiresAt"], client.get("/api/v1/auth/session").json()["data"]["idleExpiresAt"])
        previous = session["csrfToken"]
        entry.deadline = now() - timedelta(seconds=1)
        expired = client.post("/api/v1/auth/activity", headers={"X-CSRF-TOKEN": previous})
        self.assertEqual(expired.status_code, 401)
        self.assertEqual(expired.json()["error"]["code"], "SESSION_EXPIRED")
        current = client.get("/api/v1/auth/session")
        self.assertEqual(current.headers["X-Session-Expired"], "1")
        self.assertFalse(current.json()["data"]["authenticated"])
        self.csrf(client, user["account"], "Learner!Python8")
        self.send(client, "PUT", "/models/consents/OPENAI", 200,
                  dict(consentVersion="optimization-1", accepted=True))
        test = self.file_fixture(client)
        route = f"/tests/{test['id']}"
        request_key = str(uuid4())
        settings = dict(FIXTURE_MODEL, mode="MIXED", difficulty="ADVANCED", subjectiveCount=3)
        first = self.send(client, "POST", route + "/rounds", 202, settings, request_key=request_key, model=True)
        repeat = self.send(client, "POST", route + "/rounds", 200, settings, request_key=request_key, model=True)
        self.assertEqual(first["jobId"], repeat["jobId"])
        self.send(client, "POST", route + "/rounds", 409, dict(settings, subjectiveCount=4),
                  request_key=request_key, model=True)
        current_round = self.wait_for(client, "/rounds/" + first["round"]["id"], lambda row: row["state"] != "GENERATING")
        distribution = current_round["settings"]["distribution"]
        self.assertEqual(distribution["subjective"], 3)
        self.assertEqual(sorted((distribution["single"], distribution["multi"])), [8, 9])
        self.assertEqual(current_round["questionCount"], 20)
        round_route = "/rounds/" + current_round["id"]
        activate = self.send(client, "POST", round_route + "/activate", payload={
            "position": current_round["currentPosition"], "progressVersion": current_round["progressVersion"],
        })["round"]
        question = activate["question"]
        self.assertIn(question["kind"], ("SINGLE", "MULTI"))
        self.assertNotIn("correctOptionIds", question)
        selected = ["A"] if question["kind"] == "SINGLE" else ["A", "B"]
        answer = {"itemId": question["itemId"], "selectedOptionIds": selected}
        first_answer = self.send(client, "POST", round_route + "/answers", payload=answer)
        next_answer = self.send(client, "POST", round_route + "/answers", payload=answer)
        self.assertEqual(first_answer["attempt"]["id"], next_answer["attempt"]["id"])
        self.assertTrue(next_answer["attempt"]["correct"])
        self.assertEqual(next_answer["round"]["currentPosition"], 2)
        delete = self.send(client, "DELETE", route, 202)
        self.wait_for(client, f"/jobs/{delete['jobId']}", lambda job: job["status"] == "SUCCEEDED")


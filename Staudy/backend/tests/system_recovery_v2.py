"""Exercise real V10/V12 backup and restore in separate local MySQL schemas."""
import io
import json
import os
import subprocess
import sys
import zipfile
from datetime import datetime
from pathlib import Path
from threading import Thread
from time import monotonic, sleep
from unittest.mock import patch
from uuid import UUID, uuid4


from history_fixture import add_item, make_round, new_chunk
from staudy.app import create_app
from staudy.db import database_settings, transaction, uid, uuid_text
from staudy.operations import backup, verify_file
from test_application import ApplicationTest, FIXTURE_MODEL, TabClient, model_stub

BACKEND = Path(__file__).resolve().parents[1]
V10_COMMIT = "f43fbf6"
ADMIN = "stage3_recovery_admin"
INITIAL = "Synthetic!Initial8"
CHANGED = "Synthetic!Changed8"
PASSWORD = "Learner!Python8"


def harness():
    case = ApplicationTest()
    case.app = create_app(model_stub)
    case.admin = TabClient(case.app)
    return case


def seed_old_round(test_id, *, mastered):
    test = UUID(test_id).bytes
    with transaction() as db:
        round_id = make_round(db, test, 1, datetime(2026, 11, 29, 8))
        file = db.one("SELECT id FROM files WHERE test_id=%s", test)["id"]
        source = new_chunk(db, file, 100, "旧库资料")
        for position in range(1, 21):
            wrong = position == 1 or mastered and position == 2
            question = add_item(db, test, round_id, position, "SINGLE" if position <= 10 else "MULTI",
                                "wrong" if wrong else "correct", links=(source,))
            if wrong:
                attempt = db.one("""SELECT a.id FROM round_items i JOIN attempts a ON a.item_id=i.id
                    WHERE i.round_id=%s AND i.question_id=%s""", round_id, question)["id"]
                db.run("""INSERT INTO wrong_questions(id,test_id,question_id,origin_attempt_id,mastery_state)
                    VALUES(%s,%s,%s,%s,%s)""", uid(), test, question, attempt,
                       "PENDING" if position == 1 else "MASTERED")
    return uuid_text(round_id)


def seed_v10(output):
    case = harness()
    try:
        with case.admin:
            case.csrf(case.admin, ADMIN, INITIAL, CHANGED)
            a, user_a = case.learner("legacy-a-")
            b, user_b = case.learner("legacy-b-")
            deleted = case.file_fixture(a, "删除样本")
            kept = case.file_fixture(a, "保留样本")
            other = case.file_fixture(b, "其他账号")
            for test, mastered in ((deleted, True), (kept, True), (other, False)):
                test["originRoundId"] = seed_old_round(test["id"], mastered=mastered)
            for client in (a, b):
                case.send(client, "PUT", "/models/consents/OPENAI",
                          payload=dict(consentVersion="optimization-1", accepted=True))
            base = "/tests/" + other["id"]
            typical = case.send(b, "POST", base + "/rounds", 202, FIXTURE_MODEL, keyed=True, model=True)
            active_url = "/rounds/" + typical["round"]["id"]
            ready = case.wait_for(b, active_url, lambda row: row["state"] == "ANSWERING")
            opened = case.send(b, "POST", active_url + "/activate", payload=dict(
                position=ready["currentPosition"], progressVersion=ready["progressVersion"]))["round"]
            first = case.send(b, "POST", active_url + "/answers", payload=dict(
                itemId=opened["question"]["itemId"], selectedOptionIds=["D"]))
            active = first["round"]
            wrong = first["attempt"]["wrongQuestionId"]
            messages = base + f"/wrong-questions/{wrong}/messages"
            message = case.send(b, "POST", messages, 202, dict(FIXTURE_MODEL,
                                attemptId=first["attempt"]["id"], clientMessageId=str(uuid4()),
                                content="Synthetic legacy follow-up"), model=True)
            case.wait_for(b, "/jobs/" + message["jobId"], lambda row: row["status"] == "SUCCEEDED")
            result = case.send(a, "GET", f"/rounds/{kept['originRoundId']}/result")
            ordinary = case.send(a, "POST", "/feedback", 201, {"content": "合成 V10 反馈"}, keyed=True)
            fixture = dict(a=user_a, b=user_b, deleted=deleted, kept=kept, other=other,
                           ordinary=ordinary, backup=backup(), activeUrl=active_url, active=active,
                           messages=messages, followup=case.send(b, "GET", messages)["items"], legacyResult=result)
            output.write_text(json.dumps(fixture, ensure_ascii=False), encoding="utf-8")
    finally:
        case.doCleanups()


def fresh_environment(root, label):
    settings = database_settings()
    name = "staudy_python_test_s3_" + label + "_" + uuid4().hex[:10]
    with transaction() as db:
        db.run(f"CREATE DATABASE {name}")
    return dict(os.environ, STAUDY_DB_URL=f"mysql://{settings['host']}:{settings['port']}/{name}",
                STAUDY_DB_USER=settings["user"], STAUDY_DB_PASSWORD=settings["password"],
                STAUDY_STORAGE_DIR=str(root / (label + "-originals")))


def migrate_history():
    with transaction() as db:
        return db.all("SELECT version,checksum,success FROM flyway_schema_history ORDER BY installed_rank")


def launch(args, environment, backend):
    pythonpath = os.pathsep.join((str(backend), str(BACKEND / "tests")))
    subprocess.run([sys.executable, *args], cwd=backend, env=dict(environment, PYTHONPATH=pythonpath),
                   check=True, timeout=150)


def login_learner(case, seed, label):
    client = TabClient(case.app)
    case.addCleanup(client.close)
    case.csrf(client, seed[label]["account"], PASSWORD)
    return client


def verify_legacy_data(case, seed, a, b):
    active = case.send(b, "GET", seed["activeUrl"])
    for key in ("id", "kind", "state", "currentPosition", "questionCount", "progressVersion", "question", "review", "timing"):
        assert active[key] == seed["active"][key], key
    result = case.send(a, "GET", f"/rounds/{seed['kept']['originRoundId']}/result")
    assert result == seed["legacyResult"]
    assert case.send(b, "GET", seed["messages"])["items"] == seed["followup"]


def verify_originals(manifest, deleted=None):
    root = Path(os.environ["STAUDY_STORAGE_DIR"])
    for item in manifest["originals"]:
        orig = root / item["path"]
        if deleted is not None and item["path"] == deleted:
            assert not orig.exists()
        else:
            verify_file(orig, item["size"], item["sha256"])


def check_v10(seed_file):
    seed = json.loads(seed_file.read_text(encoding="utf-8"))
    case = harness()
    try:
        with case.admin:
            a, b = (login_learner(case, seed, label) for label in ("a", "b"))
            verify_legacy_data(case, seed, a, b)
            case.send(a, "GET", "/tests/" + seed["deleted"]["id"], 404)
            case.send(a, "GET", "/tests/" + seed["other"]["id"], 404)
    finally:
        case.doCleanups()


def upgraded_browser(case, seed_file, root):
    proxy = os.environ.get("STAUDY_TEST_UPGRADED_WEB_URL")
    if not proxy:
        return None
    import uvicorn

    port = int(os.environ["STAUDY_TEST_UPGRADED_API_PORT"])
    server = uvicorn.Server(uvicorn.Config(case.app, host="127.0.0.1", port=port, lifespan="off"))
    thread = Thread(target=server.run, daemon=True)
    thread.start()
    try:
        limit = monotonic() + 10
        while not server.started and thread.is_alive() and monotonic() < limit:
            sleep(0.05)
        if not server.started:
            raise RuntimeError("Upgraded browser API did not start")
        output = root / "upgraded-browser.json"
        fixture = root / "upgraded-fixture.json"
        fixture.write_text(json.dumps(dict(fixture=json.loads(seed_file.read_text(encoding="utf-8"))),
                                      ensure_ascii=False), encoding="utf-8")
        environment = dict(os.environ, STAUDY_TEST_WEB_URL=proxy, STAUDY_TEST_RESTORED_FIXTURE=str(fixture),
                           STAUDY_TEST_UPGRADED_RESULT=str(output))
        subprocess.run(["node", "--test", "test/system-recovery-v2-browser.test.mjs"], check=True, timeout=120,
                       cwd=BACKEND.parent / "Total-frontend" / "frontend", env=environment)
        return json.loads(output.read_text(encoding="utf-8"))
    finally:
        server.should_exit = True
        thread.join(timeout=15)


def run(root):
    if not database_settings()["database"].startswith("staudy_python_test"):
        raise RuntimeError("Restore fixtures require an isolated test database")
    root.mkdir(parents=True, exist_ok=False)
    legacy = root / "legacy"
    archive = subprocess.check_output(["git", "archive", "--format=zip", V10_COMMIT, "Staudy/backend"],
                                      cwd=BACKEND.parents[1])
    with zipfile.ZipFile(io.BytesIO(archive)) as source:
        source.extractall(legacy)
    old_backend = legacy / "Staudy" / "backend"
    for folder in ("paired", "journal"):
        (root / folder).mkdir()
        (root / folder / ".staudy-archive-id").write_text("stage3-system", encoding="ascii")
    with patch.dict(os.environ, dict(
        STAUDY_INITIAL_ADMIN=ADMIN, STAUDY_INITIAL_PASSWORD=INITIAL,
        STAUDY_INVITATION_KEY="YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE=",
        STAUDY_FINGERPRINT_KEY="YmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmI=",
        STAUDY_ARCHIVE_ID="stage3-system", STAUDY_DELETION_JOURNAL_DIR=str(root / "journal"),
        STAUDY_BACKUP_DIR=str(root / "paired"), STAUDY_BACKUP_DAILY_AT="23:59:59", STAUDY_UPLOAD_POLL_MS="50",
    )):
        old_env = fresh_environment(root, "v10")
        seed_file = root / "legacy-fixture.json"
        launch([__file__, "seed-v10", str(seed_file)], old_env, old_backend)
        seed = json.loads(seed_file.read_text(encoding="utf-8"))
        with patch.dict(os.environ, old_env):
            old_history = migrate_history()
        assert [row["version"] for row in old_history] == [str(version) for version in range(1, 11)]
        upgrade_env = fresh_environment(root, "upgraded")
        launch(["-m", "staudy", "restore", seed["backup"]["batchId"]], upgrade_env, BACKEND)

        deleted, kept, other = (seed[key]["id"] for key in ("deleted", "kept", "other"))
        with patch.dict(os.environ, upgrade_env):
            history = migrate_history()
            assert history[:10] == old_history and [row["version"] for row in history[-2:]] == ["11", "12"]
            case = harness()
            try:
                with case.admin:
                    a, b = (login_learner(case, seed, label) for label in ("a", "b"))
                    verify_legacy_data(case, seed, a, b)
                    verify_originals(seed["backup"])
                    with transaction() as db:
                        deleted_path = db.one("SELECT storage_key FROM files WHERE test_id=%s", UUID(deleted).bytes)["storage_key"]
                    queue = case.send(a, "GET", "/today-review")
                    assert queue["totalDue"] == 2
                    assert [item["testId"] for item in queue["items"]] == sorted([deleted, kept])
                    assert all(item["oldestDueOn"] == queue["today"] for item in queue["items"])
                    assert [item["testId"] for item in case.send(b, "GET", "/today-review")["items"]] == [other]
                    with transaction() as db:
                        stages = db.all("""SELECT mastery_state,due_on FROM wrong_questions
                            WHERE test_id IN (%s,%s)""", UUID(deleted).bytes, UUID(kept).bytes)
                        assert sum(row["mastery_state"] == "MASTERED" and row["due_on"] is None for row in stages) == 2
                    upgraded_ordinary = upgraded_browser(case, seed_file, root)
                    if upgraded_ordinary:
                        upgraded_result = case.send(a, "GET", f"/rounds/{upgraded_ordinary['roundId']}/result")
                        assert (upgraded_result["questionCount"], upgraded_result["correctCount"]) == (2, 2)
                    for test in (deleted, kept):
                        base = "/tests/" + test
                        started = case.send(a, "POST", base + "/scheduled-review-rounds", 201, {}, keyed=True)["round"]
                        if test == deleted:
                            question = started["question"]["questionId"]
                            deleted_round_url = "/rounds/" + started["id"]
                            source_url = base + "/questions/" + question + "/sources"
                            assert case.send(a, "GET", source_url)["total"] == 1
                            report_url = base + "/questions/" + question + "/reports"
                            report_key = str(uuid4())
                            report = case.send(a, "POST", report_url, 201, {"category": "SOURCE"}, request_key=report_key)
                        else:
                            url = "/rounds/" + started["id"]
                            case.send(a, "POST", url + "/answers", payload=dict(
                                itemId=started["question"]["itemId"], selectedOptionIds=["A"]))
                            kept_score = case.send(a, "GET", url + "/result")
                    pre_delete = backup()
                    with patch("staudy.operations.cleanup_delete"):
                        deletion = case.send(a, "DELETE", "/tests/" + deleted, 202)
                        case.send(a, "GET", "/tests/" + deleted + "/round-history", 404)
                        case.send(a, "GET", "/tests/" + deleted + "/performance", 404)
                        case.send(a, "GET", source_url, 404)
                        case.send(a, "GET", deleted_round_url, 404)
                        case.send(a, "GET", f"/rounds/{seed['deleted']['originRoundId']}/result", 404)
                        case.send(a, "POST", report_url, 404, {"category": "SOURCE"}, request_key=report_key)
                        case.send(a, "POST", report_url, 404, {"category": "SOURCE"}, keyed=True)
                        assert deleted not in [item["testId"] for item in case.send(a, "GET", "/today-review")["items"]]
                    case.wait_for(a, "/jobs/" + deletion["jobId"], lambda row: row["status"] == "SUCCEEDED")
                    verify_originals(pre_delete, deleted_path)
            finally:
                case.doCleanups()

        restored = fresh_environment(root, "restored")
        launch(["-m", "staudy", "restore", pre_delete["batchId"]], restored, BACKEND)
        with patch.dict(os.environ, restored):
            case = harness()
            try:
                with case.admin:
                    a, b = (login_learner(case, seed, label) for label in ("a", "b"))
                    verify_legacy_data(case, seed, a, b)
                    verify_originals(pre_delete, deleted_path)
                    case.send(a, "GET", "/tests/" + deleted + "/round-history", 404)
                    case.send(b, "GET", "/tests/" + kept, 404)
                    assert case.send(a, "GET", "/rounds/" + kept_score["roundId"] + "/result") == kept_score
                    if upgraded_ordinary:
                        assert case.send(a, "GET", f"/rounds/{upgraded_ordinary['roundId']}/result") == upgraded_result
                    feedback = case.send(a, "GET", "/feedback")["items"]
                    assert next(row for row in feedback if row["id"] == report["id"])["questionReport"]["resourceState"] == "DELETED"
                    assert next(row for row in feedback if row["id"] == seed["ordinary"]["id"])["kind"] == "GENERAL"
                    with transaction() as db:
                        for table in ("wrong_questions", "scheduled_review_requests"):
                            assert db.one(f"SELECT COUNT(*) n FROM {table} WHERE test_id=%s", UUID(deleted).bytes)["n"] == 0
                        stage = db.one("SELECT COUNT(*) n FROM wrong_questions WHERE test_id=%s AND review_stage=1",
                                       UUID(kept).bytes)
                        assert stage["n"] == 1
            finally:
                case.doCleanups()
        assert migrate_snapshot(restored) == history

        rollback = fresh_environment(root, "rollback")
        launch(["-m", "staudy", "restore", seed["backup"]["batchId"]], rollback, old_backend)
        launch([__file__, "check-v10", str(seed_file)], rollback, old_backend)
        with patch.dict(os.environ, rollback), transaction() as db:
            verify_originals(seed["backup"], deleted_path)
            assert db.one("SELECT COUNT(*) n FROM tests WHERE id=%s", UUID(deleted).bytes)["n"] == 0
            assert db.one("SELECT content FROM user_feedback WHERE id=%s", UUID(seed["ordinary"]["id"]).bytes)
            assert db.one("SELECT COUNT(*) n FROM round_items WHERE round_id=%s",
                          UUID(seed["kept"]["originRoundId"]).bytes)["n"] == 20
        assert migrate_snapshot(rollback) == old_history
        (root / "restored-browser.json").write_text(json.dumps(dict(
            root=str(root), databaseUrl=restored["STAUDY_DB_URL"], fixture=seed,
            deletedReport=report["id"], scheduledRound=kept_score["roundId"]), ensure_ascii=False), encoding="utf-8")
        print(json.dumps(dict(v10Backup=seed["backup"]["batchId"], v12Backup=pre_delete["batchId"],
                              deletedTest=deleted, preservedTest=kept, preservedRound=kept_score["roundId"],
                              report=report["id"], upgradedOrdinary=upgraded_ordinary,
                              restoredMigration=12, rollbackMigration=10)))


def migrate_snapshot(environment):
    with patch.dict(os.environ, environment):
        return migrate_history()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "seed-v10":
        seed_v10(Path(sys.argv[2]))
    elif len(sys.argv) == 3 and sys.argv[1] == "check-v10":
        check_v10(Path(sys.argv[2]))
    else:
        run(Path(sys.argv[1]).resolve())

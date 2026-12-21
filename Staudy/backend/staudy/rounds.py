import hashlib
import json
import random
from datetime import timedelta

from fastapi import APIRouter, Request

from . import jobs, models
from .accounts import active_account_locked, actor, replay, save_replay
from .api import Problem, conflict, ident, invalid, key, missing, result, text
from .db import date_text, now, transaction, uid, uuid_text
from .review_schedule import settle_review_schedule
from .uploads import difficulty, owned_test

router = APIRouter()
SETTLED = ("GRADED", "TIMED_OUT")
OPTIONS = "ABCD"


def settings(row):
    if row["kind"] != "NORMAL":
        return None
    if row["question_mode"] is None:
        return dict(mode="CHOICE_ONLY", difficulty=row["test_difficulty"], timePolicy="UNTIMED",
                    distribution=dict(single=10, multi=10, subjective=0))
    return dict(mode=row["question_mode"], difficulty=row["round_difficulty"], timePolicy=row["time_policy"],
                distribution=dict(single=row["planned_single"], multi=row["planned_multi"], subjective=row["planned_subjective"]))


def settings_input(body, fallback):
    mode = body["mode"] if body.get("mode") is not None else "CHOICE_ONLY"
    count = body.get("subjectiveCount")
    level = difficulty(body.get("difficulty"), fallback)
    if mode == "CHOICE_ONLY":
        if count is not None:
            raise invalid("subjectiveCount")
        return mode, level, 10, 10, 0
    if mode not in ("MIXED", "SUBJECTIVE_ONLY"):
        raise invalid("mode")
    count = (2 if mode == "MIXED" else 3) if count is None else count
    if type(count) is not int or not 2 <= count <= 5:
        raise invalid("subjectiveCount")
    choices = 20 - count if mode == "MIXED" else 0
    single = (choices + random.randrange(2)) // 2
    return mode, level, single, choices - single, count


ROUND = """SELECT r.*,t.user_id,t.difficulty test_difficulty FROM rounds r JOIN tests t ON t.id=r.test_id"""
ITEM_DIFFICULTY = "COALESCE(origin.round_difficulty,t.difficulty)"
ROUND_ITEM_LINKS = """FROM round_items i JOIN questions q ON q.id=i.question_id JOIN tests t ON t.id=i.test_id
    JOIN rounds origin ON origin.id=q.origin_round_id"""
ITEM = ("SELECT i.id item_id,i.round_id,i.position,i.deadline_at,q.*, "
        + ITEM_DIFFICULTY + " question_difficulty " + ROUND_ITEM_LINKS)


def round_row(db, owner, round_id, *, lock=False):
    row = db.one(ROUND + " WHERE r.id=%s AND t.user_id=%s AND t.state='ACTIVE'" +
                 (" FOR UPDATE" if lock else ""), round_id, owner)
    if not row:
        raise missing()
    return row


def corresponding(db, test_id, slot):
    return db.one(ROUND + " WHERE r.test_id=%s AND r.active_slot=%s", test_id, slot)


def latest(db, test_id, state):
    return db.one(ROUND + " WHERE r.test_id=%s AND r.kind='NORMAL' AND r.state=%s ORDER BY r.round_no DESC LIMIT 1",
                  test_id, state)


def current_item(db, row):
    if row["current_position"] is not None:
        return db.one(ITEM + " WHERE i.round_id=%s AND i.position=%s", row["id"], row["current_position"])
    return None


def read_attempt(db, item):
    return db.one("SELECT * FROM attempts WHERE round_id=%s AND item_id=%s", item["round_id"], item["item_id"])


def source_rows(db, question_id):
    return db.all("""SELECT f.id,f.display_name,f.relative_path,c.body,c.page_number,c.section_title,c.line_start,c.line_end
        FROM question_sources s JOIN files f ON f.id=s.file_id JOIN source_chunks c ON c.id=s.chunk_id
        WHERE s.question_id=%s ORDER BY f.display_name,f.id,c.ordinal""", question_id)


def source_view(row):
    return dict(fileId=uuid_text(row["id"]), fileName=row["display_name"], relativePath=row["relative_path"],
                pageNumber=row["page_number"], sectionTitle=row["section_title"],
                lineStart=row["line_start"], lineEnd=row["line_end"])


def json_value(value):
    return json.loads(value) if isinstance(value, (str, bytes)) else value


def option_ids(mask):
    return [option for index, option in enumerate(OPTIONS) if mask & (1 << index)] if mask is not None else None


def question_view(item):
    data = dict(itemId=uuid_text(item["item_id"]), questionId=uuid_text(item["id"]), position=item["position"],
                stem=item["stem"], difficulty=item["question_difficulty"], kind=item["kind"])
    if item["kind"] != "SUBJECTIVE":
        data["options"] = [dict(id=option, text=label) for option, label in zip(OPTIONS, json_value(item["options_json"]))]
    return data


def attempt_view(db, item, attempt):
    data = dict(id=uuid_text(attempt["id"]), itemId=uuid_text(item["item_id"]), kind=item["kind"],
                status=attempt["status"], answerText=attempt["answer_text"],
                submittedAt=date_text(attempt["submitted_at"]), correct=None)
    if attempt["status"] not in SETTLED:
        model = dict(provider=attempt["grade_provider"], model=attempt["grade_model"]) if attempt["grade_provider"] else None
        data.update(jobId=uuid_text(attempt["grading_job_id"]), failure=models.failure(attempt["grading_failure_code"]),
                    gradingModel=model)
        return data
    wrong = db.one("SELECT id FROM wrong_questions WHERE test_id=%s AND question_id=%s", item["test_id"], item["id"])
    data.update(selectedOptionIds=option_ids(attempt["selected_bitmask"]), correctOptionIds=option_ids(item["correct_bitmask"]),
                referenceAnswer=item["reference_answer"], requiredPoints=json_value(item["required_points"]),
                gradingReason=attempt["grading_reason"], correct=bool(attempt["correct"]),
                explanation=item["explanation"], sources=[source_view(s) for s in source_rows(db, item["id"])],
                wrongQuestionId=uuid_text(wrong["id"]) if wrong and not attempt["correct"] else None,
                settledAt=date_text(attempt["settled_at"]))
    return data


def round_question_count(config, actual):
    return sum(config["distribution"].values()) if config else actual


def round_accuracy(correct, total):
    return correct / max(1, total)


def round_summary(db, row):
    counts = db.one("""SELECT COUNT(*) total,COALESCE(SUM(a.status IN ('GRADED','TIMED_OUT')),0) answered,
        COALESCE(SUM(a.correct),0) correct FROM round_items i LEFT JOIN attempts a ON a.item_id=i.id AND a.round_id=i.round_id
        WHERE i.round_id=%s""", row["id"])
    config = settings(row)
    summary = dict(id=uuid_text(row["id"]), testId=uuid_text(row["test_id"]), kind=row["kind"], state=row["state"],
                roundNo=row["round_no"], questionCount=round_question_count(config, counts["total"]),
                answeredCount=int(counts["answered"]), correctCount=int(counts["correct"]),
                currentPosition=row["current_position"], progressVersion=row["progress_version"], settings=config)
    if row["practice_purpose"]:
        summary["practicePurpose"] = row["practice_purpose"]
    return summary


def generation_job(db, round_id):
    return db.one("SELECT * FROM jobs WHERE kind='ROUND_GENERATION' AND target_id=%s", round_id)


def round_view(db, row):
    item = current_item(db, row)
    job = generation_job(db, row["id"]) if row["kind"] == "NORMAL" else None
    data = round_summary(db, row)
    data.update(serverNow=date_text(now()), timing=None, question=None, pendingAttempt=None, review=None,
                jobId=uuid_text(job["id"]) if job else None)
    if not item:
        return data
    status, deadline = row["state"], item["deadline_at"]
    if row["time_policy"] != "PER_QUESTION":
        time_state = "UNTIMED"
    elif status in ("GRADING", "REVIEWING"):
        time_state = "STOPPED"
    else:
        time_state = "ACTIVE" if deadline else "PENDING_ACTIVATION"
    data["timing"] = dict(status=time_state, deadlineAt=date_text(deadline))
    if time_state != "PENDING_ACTIVATION":
        data["question"] = question_view(item)
    if status in ("GRADING", "REVIEWING"):
        data["pendingAttempt" if status == "GRADING" else "review"] = attempt_view(db, item, read_attempt(db, item))
    return data


def move(db, row, state, position):
    db.run("""UPDATE rounds SET state=%s,current_position=%s,progress_version=progress_version+1,
        finished_at=IF(%s='FINISHED',%s,NULL) WHERE id=%s""", state, position, state, now(), row["id"])


def advance_position(db, row, item):
    next_position = item["position"] + 1
    exists = db.one("SELECT id FROM round_items WHERE round_id=%s AND position=%s", row["id"], next_position)
    move(db, row, "ANSWERING" if exists else "FINISHED", next_position if exists else None)


def settle_round(db, row, item, attempt_id, correct, settled_at):
    if row["kind"] == "NORMAL" and not correct:
        db.run("""INSERT INTO wrong_questions(id,test_id,question_id,origin_attempt_id)
            VALUES(%s,%s,%s,%s) ON DUPLICATE KEY UPDATE updated_at=updated_at""",
               uid(), row["test_id"], item["id"], attempt_id)
    if row["kind"] != "NORMAL":
        db.run("UPDATE wrong_questions SET mastery_state=%s,updated_at=%s WHERE test_id=%s AND question_id=%s",
               "MASTERED" if correct else "PENDING", settled_at, row["test_id"], item["id"])
    settle_review_schedule(db, row, item, correct, settled_at)
    if correct:
        advance_position(db, row, item)
    else:
        move(db, row, "REVIEWING", item["position"])


def settle_due(db, row, accepted_at=None):
    if row["state"] == "ANSWERING" and row["time_policy"] == "PER_QUESTION":
        item = current_item(db, row)
        accepted_at = accepted_at or now()
        if item and item["deadline_at"] and item["deadline_at"] <= accepted_at:
            attempt_id = uid()
            db.run("""INSERT INTO attempts(id,round_id,item_id,correct,submitted_at,status,settled_at)
                VALUES(%s,%s,%s,FALSE,NULL,'TIMED_OUT',%s)""", attempt_id, row["id"], item["item_id"], accepted_at)
            settle_round(db, row, item, attempt_id, False, accepted_at)
            return round_row(db, row["user_id"], row["id"])
    return row


def settle_deadlines():
    with transaction() as db:
        due = db.all("""SELECT r.id,t.user_id FROM rounds r JOIN tests t ON t.id=r.test_id
            JOIN users u ON u.id=t.user_id
            JOIN round_items i ON i.round_id=r.id AND i.position=r.current_position
            WHERE u.deleted_at IS NULL AND t.state='ACTIVE' AND r.state='ANSWERING' AND r.time_policy='PER_QUESTION'
            AND i.deadline_at<=%s ORDER BY i.deadline_at LIMIT 50""", now())
    for entry in due:
        with transaction() as db:
            if not active_account_locked(db, entry["user_id"]):
                continue
            try:
                row = round_row(db, entry["user_id"], entry["id"], lock=True)
            except Problem:
                continue
            settle_due(db, row)


def stale():
    return conflict("PROGRESS_STALE", "答题进度已更新，请重新读取当前题目。")


def round_fingerprint(resource, *values):
    digest = hashlib.sha256(uuid_text(resource).encode())
    for value in values:
        encoded = str(value).strip().encode() if value is not None else b""
        digest.update(len(encoded).to_bytes(4, "big"))
        digest.update(encoded)
    return digest.digest()


@router.get("/tests/{test_id}/resume")
def resume(test_id: str, request: Request):
    mode = request.query_params.get("mode", "normal")
    if mode not in ("normal", "practice"):
        raise invalid("mode")
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        test = owned_test(db, owner, ident(test_id), lock=True)
        active = corresponding(db, test["id"], "N" if mode == "normal" else "P")
        last = latest(db, test["id"], "FINISHED") if mode == "normal" else None
        if mode == "normal" and not active:
            active = latest(db, test["id"], "FAILED") or last
        if active:
            active = settle_due(db, round_row(db, owner, active["id"], lock=True))
        failed = generation_job(db, active["id"]) if active and active["state"] == "FAILED" else None
        fallback = (settings(last)["difficulty"] if last else test["difficulty"]) if mode == "normal" else None
        return result(request, dict(testId=test_id, mode=mode, round=round_view(db, active) if active else None,
                                    lastFinishedRoundId=uuid_text(last["id"]) if last else None,
                                    defaultDifficulty=fallback, generationFailure=(
                                        dict(jobId=uuid_text(failed["id"]), failure=models.failure(failed["error_code"])) if failed else None)))


@router.get("/rounds/{round_id}")
def get_round(round_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        row = settle_due(db, round_row(db, owner, ident(round_id), lock=True))
        return result(request, round_view(db, row))


@router.get("/rounds/{round_id}/result")
def get_result(round_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        row = round_row(db, owner, ident(round_id))
        if row["state"] != "FINISHED":
            raise conflict("ROUND_NOT_FINISHED", "当前轮次尚未完成。")
        summary = round_summary(db, row)
        items = db.all(ITEM + " WHERE i.round_id=%s ORDER BY i.position", row["id"])
        data = {name: summary[name] for name in ("kind", "settings", "questionCount", "answeredCount", "correctCount")}
        if "practicePurpose" in summary:
            data["practicePurpose"] = summary["practicePurpose"]
        data.update(roundId=round_id, accuracy=round_accuracy(summary["correctCount"], summary["questionCount"]),
                    items=[dict(question=question_view(item), attempt=attempt_view(db, item, read_attempt(db, item))) for item in items])
        return result(request, data)


@router.post("/rounds/{round_id}/activate")
def activate(round_id: str, request: Request, body: dict):
    position, version = body.get("position"), body.get("progressVersion")
    if type(position) is not int or position < 1 or type(version) is not int or version < 0:
        raise invalid("position")
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        row = round_row(db, owner, ident(round_id), lock=True)
        row = settle_due(db, row)
        item = db.one(ITEM + " WHERE i.round_id=%s AND i.position=%s", row["id"], position)
        if row["time_policy"] != "PER_QUESTION" or not item:
            raise stale()
        deadline = item["deadline_at"]
        if not deadline:
            if row["state"] != "ANSWERING" or row["current_position"] != position or row["progress_version"] != version:
                raise stale()
            deadline = now() + timedelta(seconds=1200 if item["kind"] == "SUBJECTIVE" else 60)
            db.run("UPDATE round_items SET deadline_at=%s WHERE id=%s", deadline, item["item_id"])
            db.run("UPDATE rounds SET progress_version=progress_version+1 WHERE id=%s", row["id"])
            row = round_row(db, owner, row["id"])
        return result(request, dict(deadlineAt=date_text(deadline), round=round_view(db, row)))


@router.post("/rounds/{round_id}/advance")
def advance(round_id: str, request: Request, body: dict):
    item_id = ident(body.get("itemId"), "itemId")
    version = body.get("progressVersion")
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        row = round_row(db, owner, ident(round_id), lock=True)
        item = current_item(db, row)
        if row["state"] != "REVIEWING" or row["progress_version"] != version or not item or item["item_id"] != item_id:
            raise stale()
        advance_position(db, row, item)
        return result(request, round_view(db, round_row(db, owner, row["id"])))


def selected_mask(kind, body):
    values = body.get("selectedOptionIds")
    if (not isinstance(values, list) or not 1 <= len(values) <= (1 if kind == "SINGLE" else 4)
            or any(not isinstance(value, str) or value not in list(OPTIONS) for value in values)
            or len(set(values)) != len(values)):
        raise invalid("selectedOptionIds", "请选择有效的选项。")
    return sum(1 << OPTIONS.index(value) for value in values)


def answer_data(db, owner, row, question):
    return dict(attempt=attempt_view(db, question, read_attempt(db, question)),
                round=round_view(db, round_row(db, owner, row["id"])))


@router.post("/rounds/{round_id}/answers")
def answer(round_id: str, request: Request, body: dict):
    from .grading import admit_grade
    item_id, round_id = ident(body.get("itemId"), "itemId"), ident(round_id)
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        row = round_row(db, owner, round_id, lock=True)
        accepted_at = now()
        row = settle_due(db, row, accepted_at)
        item = db.one(ITEM + " WHERE i.round_id=%s AND i.id=%s", round_id, item_id)
        if not item:
            raise missing()
        if read_attempt(db, item):
            return result(request, answer_data(db, owner, row, item))
        if (row["state"] != "ANSWERING" or row["current_position"] != item["position"]
                or row["time_policy"] == "PER_QUESTION" and item["deadline_at"] is None):
            raise stale()
        supplied = body.get("kind")
        if supplied not in (None, item["kind"]) or item["kind"] == "SUBJECTIVE" and supplied is None:
            raise invalid("kind")
        attempt_id = uid()
        if item["kind"] != "SUBJECTIVE":
            mask = selected_mask(item["kind"], body)
            correct = mask == item["correct_bitmask"]
            db.run("""INSERT INTO attempts(id,round_id,item_id,selected_bitmask,correct,submitted_at,settled_at)
                VALUES(%s,%s,%s,%s,%s,%s,%s)""", attempt_id, round_id, item_id, mask, correct, accepted_at, accepted_at)
            settle_round(db, row, item, attempt_id, correct, accepted_at)
            return result(request, answer_data(db, owner, row, item))
        answer_text = text(body.get("answerText"), "answerText", 8000, strip=False)
        if not answer_text.strip():
            raise invalid("answerText")
        db.run("""INSERT INTO attempts(id,round_id,item_id,answer_text,status,submitted_at)
            VALUES(%s,%s,%s,%s,'NOT_STARTED',%s)""", attempt_id, round_id, item_id, answer_text, accepted_at)
        move(db, row, "GRADING", item["position"])
    return admit_grade(request, round_id, attempt_id, body.get("gradingModel"), first=True)


def create_practice(db, owner, test_id, items, *, kind="PRACTICE", purpose=None):
    round_id = uid()
    number = db.one("SELECT COALESCE(MAX(round_no),0)+1 n FROM rounds WHERE test_id=%s AND kind=%s",
                    test_id, kind)["n"]
    db.run("""INSERT INTO rounds(id,test_id,kind,round_no,state,current_position,started_at,practice_purpose)
        VALUES(%s,%s,%s,%s,'ANSWERING',1,%s,%s)""", round_id, test_id, kind, number, now(), purpose)
    for position, item in enumerate(items, 1):
        db.run("INSERT INTO round_items(id,test_id,round_id,question_id,position) VALUES(%s,%s,%s,%s,%s)",
               uid(), test_id, round_id, item["question_id"], position)
    return round_row(db, owner, round_id)


@router.post("/tests/{test_id}/practice-rounds")
def practice(test_id: str, request: Request, body: dict):
    test_id, request_key = ident(test_id), key(request)
    wrong = ident(body.get("wrongQuestionId"), "wrongQuestionId") if body.get("wrongQuestionId") is not None else None
    signature = round_fingerprint(test_id, uuid_text(wrong)) if wrong else round_fingerprint(test_id)
    operation = "START_PRACTICE_ROUND"
    status = 200
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        owned_test(db, owner, test_id, lock=True)
        existing = replay(db, owner, operation, request_key, signature)
        if existing:
            row = round_row(db, owner, existing) if existing != test_id else None
        else:
            target = db.one("SELECT * FROM wrong_questions WHERE test_id=%s AND id=%s", test_id, wrong) if wrong else None
            if wrong and not target:
                raise missing()
            row = corresponding(db, test_id, "P")
            if not row:
                if target and target["mastery_state"] != "MASTERED":
                    raise conflict("WRONG_QUESTION_STATE_CHANGED", "这道题的掌握状态已更新。")
                items = [target] if target else db.all("""SELECT question_id FROM wrong_questions WHERE test_id=%s
                    AND mastery_state='PENDING' ORDER BY RAND() LIMIT 20""", test_id)
                if items:
                    row = create_practice(db, owner, test_id, items, kind="REDO" if wrong else "PRACTICE")
                    status = 201
            save_replay(db, owner, operation, request_key, signature, row["id"] if row else test_id)
        outcome = ("STARTED" if status == 201 else "RESUMED") if row else "NO_PENDING_WRONG_QUESTIONS"
        return result(request, dict(outcome=outcome, round=round_view(db, row) if row else None), status)


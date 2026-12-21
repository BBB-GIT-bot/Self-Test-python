import json

from fastapi import APIRouter, Request
from starlette.routing import compile_path

from . import rounds
from .accounts import actor
from .api import conflict, ident, key, page_args, result
from .db import now, transaction, uuid_text
from .review_schedule import REVIEW_ZONE, SCHEDULED, local_day
from .uploads import owned_test


router = APIRouter()
START_PATH = "/tests/{test_id}/scheduled-review-rounds"
START_ROUTE = compile_path("/api/v1" + START_PATH)[0]


@router.get("/today-review")
def today_review(request: Request):
    today = local_day(now())
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        page, size = page_args(request)
        rows = db.all("""WITH review_groups AS (
                SELECT t.id,t.name,COUNT(w.id) due_count,MIN(w.due_on) oldest_due,
                    r.id active_round,r.practice_purpose
                FROM tests t
                LEFT JOIN wrong_questions w ON w.test_id=t.id AND w.due_on<=%s
                LEFT JOIN rounds r ON r.test_id=t.id AND r.active_slot='P'
                WHERE t.user_id=%s AND t.state='ACTIVE'
                GROUP BY t.id,t.name,r.id,r.practice_purpose
                HAVING COUNT(w.id)>0 OR r.practice_purpose='SCHEDULED'
            ), totals AS (
                SELECT COUNT(*) total,COALESCE(SUM(due_count),0) total_due FROM review_groups
            ), paged AS (
                SELECT * FROM review_groups ORDER BY oldest_due IS NULL,oldest_due,id LIMIT %s OFFSET %s
            )
            SELECT * FROM totals LEFT JOIN paged ON TRUE ORDER BY oldest_due IS NULL,oldest_due,id""",
                      today, owner, size, (page - 1) * size)
    items = [dict(testId=uuid_text(row["id"]), testName=row["name"], dueCount=row["due_count"],
                  oldestDueOn=row["oldest_due"].isoformat() if row["oldest_due"] else None,
                  activeRoundId=uuid_text(row["active_round"]), activePracticePurpose=row["practice_purpose"])
             for row in rows if row["id"] is not None]
    return result(request, dict(today=today.isoformat(), timeZone=REVIEW_ZONE.key, totalDue=int(rows[0]["total_due"]),
                                items=items, page=page, pageSize=size, total=rows[0]["total"]))


@router.post(START_PATH)
def start_scheduled_review(test_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        test = ident(test_id, "testId")
        owned_test(db, owner, test, lock=True)
        request_key = key(request)
        replay = db.one("""SELECT test_id,response_data,response_status FROM scheduled_review_requests
            WHERE owner_id=%s AND request_key=%s""", owner, request_key)
        if replay:
            if replay["test_id"] != test:
                raise conflict()
            return result(request, json.loads(replay["response_data"]), replay["response_status"])

        status = 200
        row = rounds.corresponding(db, test, "P")
        if row:
            outcome = "RESUMED" if row["practice_purpose"] == SCHEDULED else "EXISTING_PRACTICE"
        else:
            items = db.all("""SELECT question_id FROM wrong_questions WHERE test_id=%s AND due_on<=%s
                ORDER BY due_on,id LIMIT 20""", test, local_day(now()))
            outcome = "NO_DUE"
            if items:
                row = rounds.create_practice(db, owner, test, items, purpose=SCHEDULED)
                outcome, status = "STARTED", 201
        data = dict(outcome=outcome, round=rounds.round_view(db, row) if row else None)
        db.run("""INSERT INTO scheduled_review_requests(owner_id,request_key,test_id,response_status,response_data)
            VALUES (%s,%s,%s,%s,%s)""", owner, request_key, test, status, json.dumps(data, ensure_ascii=False))
        return result(request, data, status)

from datetime import timedelta, timezone
from zoneinfo import ZoneInfo


REVIEW_ZONE = ZoneInfo("Asia/Shanghai")
SCHEDULED = "SCHEDULED"
INTERVALS = (1, 3, 7)


def local_day(instant):
    return instant.replace(tzinfo=timezone.utc).astimezone(REVIEW_ZONE).date()


def settle_review_schedule(db, row, item, correct, settled_at):
    test, question = row["test_id"], item["id"]
    if not correct:
        db.run("""UPDATE wrong_questions SET review_stage=0,due_on=%s WHERE test_id=%s AND question_id=%s""",
               local_day(settled_at) + timedelta(days=1), test, question)
    elif row["practice_purpose"] == SCHEDULED:
        wrong = db.one("SELECT review_stage FROM wrong_questions WHERE test_id=%s AND question_id=%s FOR UPDATE",
                       test, question)
        stage = min(wrong["review_stage"] + 1, 4)
        due = local_day(settled_at) + timedelta(days=INTERVALS[stage - 1]) if stage < 4 else None
        db.run("UPDATE wrong_questions SET review_stage=%s,due_on=%s WHERE test_id=%s AND question_id=%s",
               stage, due, test, question)

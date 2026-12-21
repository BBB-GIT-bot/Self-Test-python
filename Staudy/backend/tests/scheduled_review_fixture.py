import json
from datetime import date, datetime
from uuid import UUID

from history_fixture import add_item, make_round, new_chunk
from staudy.db import database_settings, transaction, uid, uuid_text


def seed_review(test_id, count, *, subjective=False, due=date(2026, 12, 2), mastery="PENDING"):
    if not database_settings()["database"].startswith("staudy_python_test"):
        raise RuntimeError("Review fixtures require an isolated test database")
    test = UUID(test_id).bytes
    finished = datetime(2026, 11, 30, 12)
    records = []
    with transaction() as db:
        number = db.one("SELECT COALESCE(MAX(round_no),0)+1 n FROM rounds WHERE test_id=%s AND kind='NORMAL'",
                        test)["n"]
        origin = make_round(db, test, number, finished)
        file = db.one("SELECT id FROM files WHERE test_id=%s ORDER BY id LIMIT 1", test)["id"]
        source = new_chunk(db, file, number + 99, "合成章节", "复习资料原文\n<b>纯文本</b>")
        for position in range(1, count + 1):
            kind = "SUBJECTIVE" if subjective and position == count else "SINGLE"
            question = add_item(db, test, origin, position, kind, "wrong", links=(source,))
            attempt = db.one("""SELECT a.id FROM round_items i JOIN attempts a ON a.item_id=i.id
                WHERE i.round_id=%s AND i.question_id=%s""", origin, question)["id"]
            wrong = uid()
            db.run("""INSERT INTO wrong_questions(id,test_id,question_id,origin_attempt_id,mastery_state,due_on)
                VALUES(%s,%s,%s,%s,%s,%s)""", wrong, test, question, attempt, mastery, due)
            records.append(dict(wrongId=uuid_text(wrong), questionId=uuid_text(question)))
    return dict(originId=uuid_text(origin), items=records)


if __name__ == "__main__":
    import sys

    test_id, count, due = sys.argv[1:]
    print(json.dumps(seed_review(test_id, int(count), due=date.fromisoformat(due))))

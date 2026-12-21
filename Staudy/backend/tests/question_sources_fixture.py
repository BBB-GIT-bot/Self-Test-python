"""Seed legacy and boundary source data in an isolated test database."""
from uuid import UUID

from staudy.db import database_settings, transaction, uid

EXCERPTS = ("首行\n<b>次行</b>", "😀" * 2000, "源😀" * 1000 + "尾")


def arrange_sources(test_id, question_id, legacy_question_id):
    if not database_settings()["database"].startswith("staudy_python_test"):
        raise RuntimeError("Source fixtures require an isolated test database")
    test_id, question_id, legacy_question_id = (
        UUID(value).bytes for value in (test_id, question_id, legacy_question_id)
    )
    chunk_ids = [uid() for _ in EXCERPTS]
    with transaction() as db:
        files = db.all("SELECT id FROM files WHERE test_id=%s ORDER BY relative_path,id", test_id)
        if len(files) != 2:
            raise RuntimeError("Expected the two source fixture files")
        db.run("DELETE FROM question_sources WHERE test_id=%s AND question_id=%s", test_id, question_id)
        db.run("""UPDATE source_chunks c JOIN question_sources s ON s.chunk_id=c.id
            SET c.body='' WHERE s.test_id=%s AND s.question_id=%s""", test_id, legacy_question_id)
        for index, (chunk, body) in enumerate(zip(chunk_ids, EXCERPTS)):
            file = files[0 if index < 2 else 1]["id"]
            db.run("""INSERT INTO source_chunks(id,file_id,ordinal,body,page_number,section_title,line_start,line_end)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
                   chunk, file, index + 50, body, 7 if index == 0 else None, "小节", 3, 4)
            db.run("""INSERT INTO question_sources(test_id,question_id,file_id,chunk_id)
                VALUES (%s,%s,%s,%s)""", test_id, question_id, file, chunk)
    return chunk_ids


if __name__ == "__main__":
    import sys

    test, first, round_id = sys.argv[1:]
    with transaction() as db:
        legacy = db.one("""SELECT question_id FROM round_items
            WHERE test_id=%s AND round_id=%s AND position=2""", UUID(test).bytes, UUID(round_id).bytes)
    arrange_sources(test, first, str(UUID(bytes=legacy["question_id"])))

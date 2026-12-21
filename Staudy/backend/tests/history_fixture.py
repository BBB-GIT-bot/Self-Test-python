"""Repeatable saved rounds for U2-A04 and the fixed U2-A05 sample."""
import json
from datetime import datetime, timedelta
from uuid import UUID

from staudy.db import database_settings, transaction, uid, uuid_text

BASE_DATE = datetime(2026, 11, 1, 12)


def make_round(db, test, number, finished, *, kind="NORMAL", mode=None, level=None, distribution=None,
               state="FINISHED"):
    round_id = uid()
    db.run("""INSERT INTO rounds(id,test_id,round_no,kind,state,started_at,finished_at,question_mode,
        round_difficulty,time_policy,planned_single,planned_multi,planned_subjective)
        VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,'UNTIMED',%s,%s,%s)""", round_id, test, number, kind,
           state, BASE_DATE, finished, mode, level, *(distribution or (None, None, None)))
    return round_id


def add_item(db, test, round_id, position, kind, outcome, *, original=None, links=()):
    question = original or uid()
    subjective = kind == "SUBJECTIVE"
    correct_mask = None if subjective else 1 if kind == "SINGLE" else 3
    if original is None:
        db.run("""INSERT INTO questions(id,test_id,origin_round_id,kind,stem,options_json,correct_bitmask,explanation,
            reference_answer,required_points) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
               question, test, round_id, kind, f"合成题 {position}", json.dumps(["A", "B", "C", "D"]),
               correct_mask, "原解析", "参考答文" if subjective else None, '["原要点"]' if subjective else None)
        for file, chunk in links:
            db.run("INSERT INTO question_sources(test_id,question_id,file_id,chunk_id) VALUES(%s,%s,%s,%s)",
                   test, question, file, chunk)
    item = uid()
    db.run("INSERT INTO round_items(id,test_id,round_id,question_id,position) VALUES(%s,%s,%s,%s,%s)",
           item, test, round_id, question, position)
    timed_out = outcome == "timeout"
    mask = None if timed_out or subjective else correct_mask if outcome == "correct" else 4
    db.run("""INSERT INTO attempts(id,round_id,item_id,selected_bitmask,correct,submitted_at,settled_at,
        status,answer_text,grading_reason) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""", uid(), round_id, item,
           mask, outcome == "correct", None if timed_out else BASE_DATE, BASE_DATE,
           "TIMED_OUT" if timed_out else "GRADED", "原作答" if subjective and not timed_out else None,
           "原判分理由" if subjective and not timed_out else None)
    return question


def files_for(db, test):
    files = db.all("SELECT id FROM files WHERE test_id=%s ORDER BY relative_path,id", test)
    if len(files) != 2:
        raise RuntimeError("History fixtures require two uploaded files per test")
    return [item["id"] for item in files]


def new_chunk(db, file, ordinal, section, body="原始资料\n<b>纯文本</b>"):
    chunk = uid()
    db.run("INSERT INTO source_chunks(id,file_id,ordinal,section_title,body,line_start) VALUES(%s,%s,%s,%s,%s,8)",
           chunk, file, ordinal, section, body)
    return file, chunk


def fixed_sample(db, test):
    first, second = files_for(db, test)
    a, duplicate, other, unnamed = [new_chunk(db, first, index, title, body) for index, title, body in (
        (50, "甲", "A 的原文\n<b>纯文本</b>"), (51, "甲", "同章另一条"), (52, "乙", "A 的乙章"), (53, None, ""),
    )]
    b = new_chunk(db, second, 50, "乙", "B 的代表原文\n<b>纯文本</b>")
    b_more = new_chunk(db, second, 51, "乙", "B 的另一条")
    round_id = make_round(db, test, 1, BASE_DATE, mode="MIXED", level="COURSE_EXAM", distribution=(9, 9, 2))
    cases = [
        ("SINGLE", "correct", (a, duplicate, b)), ("MULTI", "wrong", (a, other)),
        ("SUBJECTIVE", "timeout", (a, b_more)), ("MULTI", "correct", (a,)),
        ("SINGLE", "correct", (unnamed,)), ("SUBJECTIVE", "correct", (b_more,)),
        ("SINGLE", "correct", (b_more,)), ("MULTI", "wrong", ()), ("SINGLE", "correct", (b_more,)),
    ]
    cases.extend([("SINGLE", "correct", ())] * 5 + [("MULTI", "correct", ())] * 6)
    rank = {"SINGLE": 0, "MULTI": 1, "SUBJECTIVE": 2}
    for position, (kind, outcome, links) in enumerate(sorted(cases, key=lambda row: rank[row[0]]), 1):
        add_item(db, test, round_id, position, kind, outcome, links=links)
    return round_id


def many_rounds(db, test):
    first, second = files_for(db, test)
    positive = new_chunk(db, second, 55, "全部答对")
    legacy_source = new_chunk(db, first, 55, "旧轮来源")
    legacy = make_round(db, test, 1, None)
    for index in range(20):
        add_item(db, test, legacy, index + 1, "SINGLE" if index < 10 else "MULTI", "correct",
                 links=(legacy_source,) if index == 0 else ())

    matched = []
    for number in range(2, 24):
        finished = BASE_DATE + timedelta(days=min(number, 22))
        round_id = make_round(db, test, number, finished, mode="SUBJECTIVE_ONLY", level="ADVANCED",
                              distribution=(0, 0, 2))
        advanced = add_item(db, test, round_id, 1, "SUBJECTIVE", "correct",
                            links=(positive,) if number >= 19 else ())
        add_item(db, test, round_id, 2, "SUBJECTIVE", "correct")
        matched.append(round_id)
    latest = make_round(db, test, 24, BASE_DATE + timedelta(days=24), mode="CHOICE_ONLY", level="BASIC",
                        distribution=(10, 10, 0))
    a1 = new_chunk(db, first, 56, "Alpha")
    a2 = new_chunk(db, first, 57, "Beta")
    b1 = new_chunk(db, second, 56, "Gamma")
    for index in range(20):
        links = [chunk for lower, upper, chunk in ((0, 6, a1), (4, 10, a2), (0, 8, b1)) if lower <= index < upper]
        question = add_item(db, test, latest, index + 1, "SINGLE" if index < 10 else "MULTI",
                            "correct" if index % 2 == 0 else "wrong", links=links)
        if index == 0:
            basic = question
    practice = make_round(db, test, 23, finished, kind="PRACTICE")
    add_item(db, test, practice, 1, "SINGLE", "wrong", original=basic)
    add_item(db, test, practice, 2, "SUBJECTIVE", "correct", original=advanced)
    redo = make_round(db, test, 23, finished, kind="REDO")
    add_item(db, test, redo, 1, "SINGLE", "correct", original=basic)
    active = make_round(db, test, 25, None, state="GENERATING")
    return dict(legacy=legacy, matched=matched, latest=latest, practice=practice, redo=redo, active=active)


def seed_history(fixed_id, many_id):
    if not database_settings()["database"].startswith("staudy_python_test"):
        raise RuntimeError("History fixtures require an isolated test database")
    with transaction() as db:
        fixed = fixed_sample(db, UUID(fixed_id).bytes)
        many = many_rounds(db, UUID(many_id).bytes)
    return dict(fixed=uuid_text(fixed), **{
        key: [uuid_text(item) for item in value] if isinstance(value, list) else uuid_text(value)
        for key, value in many.items()
    })


if __name__ == "__main__":
    import sys

    print(json.dumps(seed_history(*sys.argv[1:])))

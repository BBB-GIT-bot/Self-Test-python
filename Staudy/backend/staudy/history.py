from collections import Counter, defaultdict
from dataclasses import dataclass

from fastapi import APIRouter, Request

from .accounts import actor
from .api import ident, invalid, page_args, result
from .db import date_text, transaction, uuid_text
from .question_details import SOURCE_DISPLAY_PATH, SOURCE_LINKS, SOURCE_ORDER, SOURCE_READABLE
from .rounds import ITEM_DIFFICULTY, ROUND, ROUND_ITEM_LINKS, SETTLED, round_accuracy, round_question_count, settings
from .uploads import owned_test

router = APIRouter()
HISTORY_KINDS = ("NORMAL", "PRACTICE", "REDO", "SCHEDULED")
MODES = ("CHOICE_ONLY", "SUBJECTIVE_ONLY", "MIXED")
DIFFICULTIES = ("BASIC", "COURSE_EXAM", "ADVANCED")
QUESTION_KINDS = ("SINGLE", "MULTI", "SUBJECTIVE")
HISTORY_SCOPE = " WHERE r.test_id=%s AND r.state='FINISHED'"
HISTORY_ORDER = " ORDER BY r.finished_at DESC,r.round_no DESC,r.id DESC"
HISTORY_KIND = "COALESCE(r.practice_purpose,r.kind)"


@dataclass
class Counts:
    samples: int = 0
    correct: int = 0
    timed_out: int = 0

    def add(self, row):
        self.samples += 1
        self.timed_out += row["status"] == "TIMED_OUT"
        self.correct += row["status"] == "GRADED" and bool(row["correct"])

    def response(self):
        return dict(sampleCount=self.samples, correctCount=self.correct, timedOutCount=self.timed_out,
                    accuracy=self.correct / self.samples if self.samples else None)


def optional_filter(request, field, choices):
    value = request.query_params.get(field)
    if value is not None and value not in choices:
        raise invalid(field)
    return value


def items_by_round(db, rounds):
    items = defaultdict(list)
    if rounds:
        ids = [row["id"] for row in rounds]
        placeholders = ",".join(["%s"] * len(ids))
        rows = db.all("SELECT i.round_id,q.id question_id,q.kind,a.status,a.correct,"
                      + ITEM_DIFFICULTY + " difficulty " + ROUND_ITEM_LINKS + """
            LEFT JOIN attempts a ON a.round_id=i.round_id AND a.item_id=i.id
            WHERE i.round_id IN (""" + placeholders + ")", *ids)
        for row in rows:
            items[row["round_id"]].append(row)
    return items


def kind_counts(items):
    counters = {kind: Counts() for kind in QUESTION_KINDS}
    for item in items:
        if item["status"] in SETTLED:
            counters[item["kind"]].add(item)
    return [dict(kind=kind, **count.response()) for kind, count in counters.items()]


def round_fields(row, mode, difficulty, correct, question_count):
    return dict(roundId=uuid_text(row["id"]), roundNo=row["round_no"], finishedAt=date_text(row["finished_at"]),
                mode=mode, difficulty=difficulty, accuracy=round_accuracy(correct, question_count))


def history_item(row, items):
    config = settings(row)
    if config:
        mode = config["mode"]
        levels = [config["difficulty"]] if config["difficulty"] is not None else []
    else:
        kinds = {item["kind"] for item in items}
        if not kinds:
            mode = None
        elif kinds == {"SUBJECTIVE"}:
            mode = "SUBJECTIVE_ONLY"
        else:
            mode = "MIXED" if "SUBJECTIVE" in kinds else "CHOICE_ONLY"
        actual_levels = {item["difficulty"] for item in items}
        levels = [level for level in DIFFICULTIES if level in actual_levels]
    by_kind = kind_counts(items)
    correct = sum(count["correctCount"] for count in by_kind)
    total = round_question_count(config, len(items))
    return dict(**round_fields(row, mode, levels[0] if len(levels) == 1 else None, correct, total),
                kind=row["practice_purpose"] or row["kind"], difficulties=levels, questionCount=total, correctCount=correct,
                timedOutCount=sum(count["timedOutCount"] for count in by_kind), byKind=by_kind)


@router.get("/tests/{test_id}/round-history")
def round_history(test_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        test_id = ident(test_id, "testId")
        owned_test(db, owner, test_id, lock=True)
        page, size = page_args(request)
        kind = optional_filter(request, "kind", HISTORY_KINDS)
        scope = HISTORY_SCOPE
        args = [test_id]
        if kind is not None:
            scope += " AND " + HISTORY_KIND + "=%s"
            args.append(kind)
        total = db.one("SELECT COUNT(*) total FROM rounds r" + scope, *args)["total"]
        rows = db.all(ROUND + scope + HISTORY_ORDER + " LIMIT %s OFFSET %s", *args, size, (page - 1) * size)
        items = items_by_round(db, rows)
    return result(request, dict(items=[history_item(row, items[row["id"]]) for row in rows],
                                page=page, pageSize=size, total=total))


@dataclass
class SourceGroup:
    file_id: bytes
    path: str
    section: str | None
    counts: Counts
    locator: dict | None = None

    def response(self):
        return dict(fileId=uuid_text(self.file_id), displayPath=self.path, sectionTitle=self.section,
                    sourceLocator=self.locator, **self.counts.response())


def ordered_groups(groups, *, by_section):
    def order(group):
        counts = group.counts
        priority = counts.samples >= 5 and counts.correct < counts.samples
        name = (group.section or "未标章节") if by_section else group.path
        return (not priority, counts.correct / counts.samples, -counts.samples,
                name, group.file_id, group.section or "")

    return [group.response() for group in sorted(groups, key=order)]


def source_groups(db, test_id, attempts):
    if not attempts:
        return [], []
    by_question = defaultdict(list)
    for attempt in attempts:
        by_question[attempt["question_id"]].append(attempt)
    placeholders = ",".join(["%s"] * len(by_question))
    links = db.all("SELECT s.question_id,f.id file_id,c.id chunk_id,c.section_title,"
                   + SOURCE_DISPLAY_PATH + " display_path,(" + SOURCE_READABLE + ") readable "
                   + SOURCE_LINKS + " WHERE s.test_id=%s AND s.question_id IN (" + placeholders
                   + ") ORDER BY " + SOURCE_ORDER + ",s.question_id", test_id, *by_question)
    file_groups, section_groups = {}, {}
    grouped_files, grouped_sections = defaultdict(set), defaultdict(set)
    pages = Counter()
    # The global source order also preserves the order within each question.
    for link in links:
        question, file = link["question_id"], link["file_id"]
        section = link["section_title"] or None
        chapter = (file, section)
        if file not in file_groups:
            file_groups[file] = SourceGroup(file, link["display_path"], None, Counts())
        if chapter not in section_groups:
            section_groups[chapter] = SourceGroup(file, link["display_path"], section, Counts())
        if link["readable"]:
            pages[question] += 1
            locator = dict(questionId=uuid_text(question), chunkId=uuid_text(link["chunk_id"]), page=pages[question])
            for group in (file_groups[file], section_groups[chapter]):
                if group.locator is None:
                    group.locator = locator
        grouped_files[question].add(file)
        grouped_sections[question].add(chapter)
    for question, samples in by_question.items():
        for group in (file_groups[file] for file in grouped_files[question]):
            for sample in samples:
                group.counts.add(sample)
        for group in (section_groups[chapter] for chapter in grouped_sections[question]):
            for sample in samples:
                group.counts.add(sample)
    return (ordered_groups(file_groups.values(), by_section=False),
            ordered_groups(section_groups.values(), by_section=True))


@router.get("/tests/{test_id}/performance")
def performance(test_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        test_id = ident(test_id, "testId")
        owned_test(db, owner, test_id, lock=True)
        recent = optional_filter(request, "recentRounds", ("5", "10", "20")) or "5"
        mode = optional_filter(request, "mode", MODES)
        difficulty = optional_filter(request, "difficulty", DIFFICULTIES)
        scope = HISTORY_SCOPE + " AND r.kind='NORMAL'"
        args = [test_id]
        if mode is not None:
            scope += " AND COALESCE(r.question_mode,'CHOICE_ONLY')=%s"
            args.append(mode)
        if difficulty is not None:
            scope += " AND (CASE WHEN r.question_mode IS NULL THEN t.difficulty ELSE r.round_difficulty END)=%s"
            args.append(difficulty)
        selected = db.all(ROUND + scope + HISTORY_ORDER + " LIMIT %s", *args, int(recent))
        items = items_by_round(db, selected)
        attempts = [item for entries in items.values() for item in entries if item["status"] in SETTLED]
        by_file, by_section = source_groups(db, test_id, attempts)

    dated = [row for row in reversed(selected) if row["finished_at"] is not None]
    undated = [row for row in selected if row["finished_at"] is None]
    trend = []
    for row in dated + undated:
        config = settings(row)
        entries = items[row["id"]]
        correct = sum(item["status"] == "GRADED" and bool(item["correct"]) for item in entries)
        trend.append(round_fields(row, config["mode"], config["difficulty"], correct,
                                  round_question_count(config, len(entries))))
    return result(request, dict(roundCount=len(selected), trend=trend, byKind=kind_counts(attempts),
                                byFile=by_file, bySection=by_section))

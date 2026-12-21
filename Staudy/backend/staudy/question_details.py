from fastapi import APIRouter, Request
from starlette.routing import compile_path

from .accounts import actor, feedback_by_key, feedback_receipt, strip_feedback_text
from .api import conflict, ident, invalid, key, missing, page_args, result, text
from .db import transaction, uid, uuid_text
from .rounds import source_view
from .uploads import owned_test

router = APIRouter()
QUESTION_PATH = "/tests/{test_id}/questions/{question_id}"
REPORT_PATH = QUESTION_PATH + "/reports"
REPORT_ROUTE = compile_path("/api/v1" + REPORT_PATH)[0]
REPORT_CATEGORIES = {
    "STEM": "题干有误",
    "ANSWER": "答案有误",
    "EXPLANATION": "解析有误",
    "SOURCE": "出处有误",
    "OTHER": "其他",
}
EXCERPT_LIMIT = 2000


def settled_question(db, owner, test_id, question_id):
    owned_test(db, owner, test_id, lock=True)
    question = db.one("""SELECT q.origin_round_id,r.round_no,i.position
        FROM questions q JOIN rounds r ON r.test_id=q.test_id AND r.id=q.origin_round_id
        JOIN round_items i ON i.round_id=r.id AND i.question_id=q.id
        WHERE q.test_id=%s AND q.id=%s""", test_id, question_id)
    if not question:
        raise missing()
    if not db.one("""SELECT 1 FROM round_items i
        JOIN attempts a ON a.round_id=i.round_id AND a.item_id=i.id
        WHERE i.test_id=%s AND i.question_id=%s AND a.status IN ('GRADED','TIMED_OUT') LIMIT 1""",
                  test_id, question_id):
        raise conflict("QUESTION_NOT_SETTLED", "请先完成本题作答。")
    return question


# The question_sources primary key makes each joined chunk unique for this original question.
SOURCE_LINKS = """FROM question_sources s
    JOIN files f ON f.test_id=s.test_id AND f.id=s.file_id
    JOIN source_chunks c ON c.file_id=f.id AND c.id=s.chunk_id"""
SOURCE_DISPLAY_PATH = "COALESCE(f.relative_path,f.display_name)"
SOURCE_READABLE = "f.status='READY' AND CHAR_LENGTH(c.body)>0"
SOURCE_ORDER = SOURCE_DISPLAY_PATH + ",f.id,c.ordinal,c.id"
LINKED_SOURCES = SOURCE_LINKS + " WHERE s.test_id=%s AND s.question_id=%s AND " + SOURCE_READABLE


@router.get(QUESTION_PATH + "/sources")
def question_sources(test_id: str, question_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        test, question = ident(test_id, "testId"), ident(question_id, "questionId")
        settled_question(db, owner, test, question)
        page, size = page_args(request)
        total = db.one("SELECT COUNT(*) total " + LINKED_SOURCES, test, question)["total"]
        rows = db.all("""SELECT f.id,f.display_name,f.relative_path,c.id chunk_id,
            c.page_number,c.section_title,c.line_start,c.line_end,
            LEFT(c.body,%s) excerpt,CHAR_LENGTH(c.body)>%s truncated """ + LINKED_SOURCES + """
            ORDER BY """ + SOURCE_ORDER + " LIMIT %s OFFSET %s",
                      EXCERPT_LIMIT, EXCERPT_LIMIT, test, question, size, (page - 1) * size)
    items = [dict(**source_view(row), chunkId=uuid_text(row["chunk_id"]), excerpt=row["excerpt"],
                  truncated=bool(row["truncated"])) for row in rows]
    return result(request, dict(items=items, page=page, pageSize=size, total=total))


@router.post(REPORT_PATH)
def report_question(test_id: str, question_id: str, request: Request, body: dict):
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        test, question = ident(test_id, "testId"), ident(question_id, "questionId")
        origin = settled_question(db, owner, test, question)
        request_key = key(request)
        category = body.get("category")
        if not isinstance(category, str) or category not in REPORT_CATEGORIES:
            raise invalid("category", "请选择问题类型。")
        description = None
        if "description" in body:
            description = text(strip_feedback_text(body["description"]), "description", 500, minimum=0,
                               strip=False) or None
        if category == "OTHER" and description is None:
            raise invalid("description", "请选择其他时填写说明。")

        row = feedback_by_key(db, owner, request_key)
        if row:
            saved = (row["report_test_id"], row["report_question_id"], row["report_category"],
                     row["report_description"])
            if saved != (test, question, category, description):
                raise conflict()
        else:
            report_id = uid()
            # Store the original location as values so it survives resource cleanup.
            db.run("""INSERT INTO user_feedback (id,submitter_id,request_key,content,report_category,
                report_description,report_test_id,report_question_id,report_round_id,report_round_no,report_position)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                   report_id, owner, request_key, description or REPORT_CATEGORIES[category], category, description,
                   test, question, origin["origin_round_id"], origin["round_no"], origin["position"])
            row = db.one("SELECT id,created_at FROM user_feedback WHERE id=%s", report_id)
        return result(request, feedback_receipt(row), 201)

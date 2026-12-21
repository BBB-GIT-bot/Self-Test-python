import hashlib
import hmac
import os
import secrets
from dataclasses import dataclass
from datetime import timedelta
from threading import Lock
from uuid import UUID

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Request
from pymysql.err import IntegrityError

from .api import Problem, conflict, forbidden, ident, invalid, key, missing, page_args, result, text
from .db import date_text, fingerprint, now, secret, transaction, uid, uuid_text

router = APIRouter()
TAB_HEADER = "X-Tab-Context-Id"
COOKIE_PATH = "/api/v1"
IDLE = timedelta(minutes=30)


@dataclass
class Session:
    context: str
    csrf: str
    deadline: object
    user: bytes | None = None
    version: int | None = None


class Sessions:
    def __init__(self):
        self.entries = {}
        self.lock = Lock()

    def get(self, token, context):
        with self.lock:
            session = self.entries.get(token)
            return session if session and session.context == context else None

    def create(self, response, context, old, user=None, *, secure=False):
        token = secrets.token_urlsafe(32)
        session = Session(context, secrets.token_urlsafe(32), now() + IDLE,
                          user["id"] if user else None, user["session_version"] if user else None)
        with self.lock:
            previous = self.entries.get(old)
            if previous and previous.context == context:
                self.entries.pop(old)
            current = now()
            for expired in [k for k, s in self.entries.items() if s.deadline < current - timedelta(days=1)]:
                self.entries.pop(expired)
            self.entries[token] = session
        response.set_cookie(cookie_name(context), token, path=COOKIE_PATH, httponly=True,
                            samesite="lax", secure=secure)
        return session

    def drop(self, token, context):
        with self.lock:
            session = self.entries.get(token)
            if session and session.context == context:
                self.entries.pop(token)

    def extend(self, token, context, accepted_at):
        with self.lock:
            session = self.entries.get(token)
            if not session or session.context != context:
                raise Problem(401, "AUTH_REQUIRED", "请先登录。")
            if session.deadline <= accepted_at:
                raise Problem(401, "SESSION_EXPIRED", "登录已过期，请重新登录。")
            session.deadline = max(session.deadline, accepted_at + IDLE)
            return session.deadline


def summary(user):
    return dict(id=uuid_text(user["id"]), account=user["account"], role=user["role"],
                mustChangePassword=bool(user["must_change_password"]))


def account_state(deleted_at):
    return dict(accountStatus="DELETED" if deleted_at else "ACTIVE", deletedAt=date_text(deleted_at))


def unavailable():
    return Problem(401, "ACCOUNT_UNAVAILABLE", "账号已被删除，无法继续使用")


def active_account_locked(db, user_id):
    row = db.one("SELECT deleted_at FROM users WHERE id=%s FOR UPDATE", user_id)
    return row is not None and row["deleted_at"] is None


def tab_context(request):
    raw = request.headers.get(TAB_HEADER, "")
    if len(raw) == 36:
        try:
            if str(UUID(raw)) == raw:
                return raw
        except ValueError:
            pass
    return None


def cookie_name(context):
    return f"staudy_session_{context}"


def secure_cookie(request):
    return request.url.scheme == "https" or os.getenv("STAUDY_SECURE_COOKIE", "false").lower() == "true"


def get_session(request):
    context = tab_context(request)
    if context:
        return request.app.state.sessions.get(request.cookies.get(cookie_name(context)), context)


def actor(request, db, role=None, *, lock=False, allow_change=False):
    session = get_session(request)
    if not session or not session.user:
        raise Problem(401, "AUTH_REQUIRED", "请先登录。")
    row = db.one("SELECT * FROM users WHERE id=%s" + (" FOR UPDATE" if lock else ""), session.user)
    if row and row["deleted_at"]:
        raise unavailable()
    if session.deadline <= now():
        raise Problem(401, "SESSION_EXPIRED", "登录已过期，请重新登录。")
    if row is None or row["session_version"] != session.version:
        raise Problem(401, "AUTH_REQUIRED", "请先登录。")
    if row["must_change_password"] and not allow_change:
        raise Problem(403, "PASSWORD_CHANGE_REQUIRED", "请先修改密码。")
    if role and row["role"] != role:
        raise forbidden()
    return row


def check_write(request, *, require_user=False):
    session = get_session(request)
    if session and session.user and session.deadline <= now():
        if require_user:
            with transaction() as db:
                user = db.one("SELECT deleted_at FROM users WHERE id=%s", session.user)
                if user and user["deleted_at"]:
                    raise unavailable()
        raise Problem(401, "SESSION_EXPIRED", "登录已过期，请重新登录。")
    if require_user and (not session or not session.user):
        raise Problem(401, "AUTH_REQUIRED", "请先登录。")
    supplied = request.headers.get("X-CSRF-TOKEN", "")
    if not session or session.deadline <= now() or not hmac.compare_digest(session.csrf.encode(), supplied.encode()):
        raise Problem(403, "CSRF_INVALID", "请求令牌无效，请刷新后重试。")


def session_data(user, session):
    return dict(authenticated=bool(user), user=summary(user) if user else None, csrfToken=session.csrf,
                serverNow=date_text(now()), idleExpiresAt=date_text(session.deadline) if user else None)


def fresh_session(request, user=None, *, expired=False, deleted=False):
    context = tab_context(request)
    if context is None:
        raise invalid("tabContextId")
    response = result(request)
    session = request.app.state.sessions.create(response, context, request.cookies.get(cookie_name(context)), user,
                                                secure=secure_cookie(request))
    payload = result(request, session_data(user, session))
    payload.headers["set-cookie"] = response.headers["set-cookie"]
    if expired:
        payload.headers["X-Session-Expired"] = "1"
    if deleted:
        payload.headers["X-Account-Unavailable"] = "1"
    return payload


def validate_account(value):
    value = text(value, "account", 255, 5, strip=False)
    if not value.strip() or any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in value):
        raise invalid("account")
    return value


def validate_password(value, field):
    value = text(value, field, 1024, 6, strip=False)
    if any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in value):
        raise invalid(field)
    kinds = (any(c.isalpha() for c in value), any(c.isdecimal() for c in value),
             any(not c.isalpha() and not c.isdecimal() and not c.isspace() for c in value))
    if sum(kinds) < 2:
        raise invalid(field, "密码须至少包含字母、数字、特殊字符中的两类。")
    return value


def confirm(value, confirmation, field):
    if value != confirmation:
        raise Problem(400, "PASSWORD_MISMATCH", "两次输入的密码不一致。", field)


def password_hash(password, salt=None):
    salt = salt or secrets.token_bytes(16)
    return (salt + hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 310000)).hex()


def password_matches(password, hashed):
    salt = bytes.fromhex(hashed)[:16]
    return hmac.compare_digest(password_hash(password, salt), hashed)


class LoginLimits:
    def __init__(self):
        self.lock = Lock()
        self.counts = {}
        self.window = int(os.getenv("STAUDY_AUTH_WINDOW_SECONDS", 60))
        self.source_limit = int(os.getenv("STAUDY_AUTH_SOURCE_LIMIT", 60))
        self.account_limit = int(os.getenv("STAUDY_AUTH_ACCOUNT_LIMIT", 10))

    def check(self, operation, source, account):
        current = now()
        with self.lock:
            for k in [k for k, (extra, expiry) in self.counts.items() if expiry <= current]:
                self.counts.pop(k)
            for scope, value, maximum in (("source", source, self.source_limit), ("account", account, self.account_limit)):
                if not maximum or not value:
                    continue
                index = operation, scope, value
                count, expiry = self.counts.get(index, (0, current + timedelta(seconds=self.window)))
                if count >= maximum:
                    raise Problem(429, "RATE_LIMITED", "操作过于频繁，请稍后再试。",
                                  details={"retryAfter": max(1, int((expiry - current).total_seconds()) + 1)})
                self.counts[index] = count + 1, expiry


def bootstrap():
    invitation, dedup = secret("STAUDY_INVITATION_KEY"), secret("STAUDY_FINGERPRINT_KEY")
    if hmac.compare_digest(invitation, dedup):
        raise RuntimeError("Configure two independent account keys")
    with transaction() as db:
        db.one("SELECT id FROM account_bootstrap WHERE id=1 FOR UPDATE")
        if db.one("SELECT id FROM users WHERE role='ADMIN' LIMIT 1"):
            return
        account = validate_account(os.getenv("STAUDY_INITIAL_ADMIN"))
        if db.one("SELECT user_id FROM account_deletions WHERE account=%s", account):
            raise RuntimeError("The initial administrator name is reserved by an account deletion")
        password = validate_password(os.getenv("STAUDY_INITIAL_PASSWORD"), "initialPassword")
        db.run("""INSERT INTO users (id,account,password_hash,role,must_change_password)
            VALUES (%s,%s,%s,'ADMIN',TRUE)""", uid(), account, password_hash(password))


def replay(db, owner, operation, request_key, digest):
    row = db.one("""SELECT request_fingerprint,result_ref FROM request_dedup WHERE
        owner_id=%s AND operation=%s AND request_key=%s""", owner, operation, request_key)
    if row and not hmac.compare_digest(digest, row["request_fingerprint"]):
        raise conflict()
    return row["result_ref"] if row else None


def save_replay(db, owner, operation, request_key, digest, reference):
    db.run("""INSERT INTO request_dedup (owner_id,operation,request_key,request_fingerprint,result_ref)
        VALUES (%s,%s,%s,%s,%s)""", owner, operation, request_key, digest, reference)


@router.get("/auth/session")
def session(request: Request):
    entry = get_session(request)
    if not entry:
        return fresh_session(request)
    if entry.user:
        with transaction() as db:
            user = db.one("SELECT * FROM users WHERE id=%s", entry.user)
        if user and user["deleted_at"]:
            return fresh_session(request, deleted=True)
        if entry.deadline <= now():
            return fresh_session(request, expired=True)
        if not user or user["session_version"] != entry.version:
            return fresh_session(request)
        return result(request, session_data(user, entry))
    if entry.deadline <= now():
        return fresh_session(request)
    return result(request, session_data(None, entry))


@router.post("/auth/register")
def register(request: Request, body: dict):
    request.app.state.limits.check("register", request.client.host, str(body.get("account", ""))[:255])
    account = validate_account(body.get("account"))
    password = validate_password(body.get("password"), "password")
    confirm(password, body.get("passwordConfirmation"), "passwordConfirmation")
    code = text(body.get("invitationCode"), "invitationCode", 256)
    user_id = uid()
    try:
        with transaction() as db:
            invitation = db.one("SELECT * FROM invitations WHERE code_digest=%s FOR UPDATE", hashlib.sha256(code.encode()).digest())
            if not invitation:
                raise Problem(409, "INVITATION_INVALID", "邀请码无效，请核对后重试。", "invitationCode")
            if invitation["used_by"]:
                raise Problem(409, "INVITATION_USED", "该邀请码已使用。", "invitationCode")
            if db.one("SELECT user_id FROM account_deletions WHERE account=%s", account):
                raise Problem(409, "ACCOUNT_EXISTS", "该账号已存在，请重新创建。", "account")
            db.run("INSERT INTO users (id,account,password_hash,role) VALUES (%s,%s,%s,'USER')",
                   user_id, account, password_hash(password))
            db.run("UPDATE invitations SET used_by=%s,used_at=%s,encrypted_code=NULL WHERE id=%s",
                   user_id, now(), invitation["id"])
            user = db.one("SELECT * FROM users WHERE id=%s", user_id)
    except IntegrityError as exc:
        if exc.args[0] != 1062:
            raise
        raise Problem(409, "ACCOUNT_EXISTS", "该账号已存在，请重新创建。", "account") from None
    return result(request, {"user": summary(user)}, 201)


@router.post("/auth/login")
def login(request: Request, body: dict):
    account, password = body.get("account"), body.get("password")
    request.app.state.limits.check("login", request.client.host, str(account)[:255])
    with transaction() as db:
        user = db.one("SELECT * FROM users WHERE account=%s", account) if isinstance(account, str) and len(account) <= 255 else None
    if not isinstance(password, str) or not 1 <= len(password) <= 1024 or any(0xD800 <= ord(c) <= 0xDFFF for c in password):
        raise Problem(401, "BAD_CREDENTIALS", "账号或密码不正确。")
    if not user:
        password_hash(password, b"\0" * 16)
    if not user or not password_matches(password, user["password_hash"]):
        raise Problem(401, "BAD_CREDENTIALS", "账号或密码不正确。")
    if user["deleted_at"]:
        raise unavailable()
    return fresh_session(request, user)


@router.post("/auth/logout")
def logout(request: Request):
    with transaction() as db:
        actor(request, db, allow_change=True)
    context = tab_context(request)
    name = cookie_name(context)
    request.app.state.sessions.drop(request.cookies.get(name), context)
    response = result(request, status=204)
    response.delete_cookie(name, path=COOKIE_PATH, httponly=True, samesite="lax", secure=secure_cookie(request))
    return response


@router.post("/auth/activity")
def activity(request: Request):
    accepted = now()
    with transaction() as db:
        actor(request, db, allow_change=True)
    context = tab_context(request)
    deadline = request.app.state.sessions.extend(request.cookies.get(cookie_name(context)), context, accepted)
    return result(request, dict(serverNow=date_text(accepted), idleExpiresAt=date_text(deadline)))


@router.post("/auth/change-password")
def change_password(request: Request, body: dict):
    with transaction() as db:
        user = actor(request, db, lock=True, allow_change=True)
        if not user["must_change_password"]:
            raise forbidden()
        password = validate_password(body.get("newPassword"), "newPassword")
        confirm(password, body.get("newPasswordConfirmation"), "newPasswordConfirmation")
        if password_matches(password, user["password_hash"]):
            raise invalid("newPassword", "新密码须与当前密码不同。")
        db.run("""UPDATE users SET password_hash=%s,must_change_password=FALSE,session_version=session_version+1
            WHERE id=%s""", password_hash(password), user["id"])
        user = db.one("SELECT * FROM users WHERE id=%s", user["id"])
    return fresh_session(request, user)


INVITATIONS = """SELECT i.*,u.account used_account FROM invitations i LEFT JOIN users u ON u.id=i.used_by"""


def invitation_summary(row):
    return dict(id=uuid_text(row["id"]), status="USED" if row["used_by"] else "UNUSED",
                createdAt=date_text(row["issued_at"]), usedAt=date_text(row["used_at"]), usedByAccount=row["used_account"])


def reveal(row):
    if not row:
        raise missing()
    if row["used_by"]:
        raise conflict("INVITATION_USED", "该邀请码已使用。")
    data = row["encrypted_code"]
    return AESGCM(secret("STAUDY_INVITATION_KEY")).decrypt(data[:12], data[12:], None).decode()


@router.get("/admin/users")
def admin_users(request: Request):
    with transaction() as db:
        actor(request, db, "ADMIN")
        rows = db.all("""SELECT u.id,u.account,u.role,u.must_change_password,u.deleted_at,
            d.user_id IS NOT NULL AND d.journaled_at IS NULL AS deletion_pending
            FROM users u LEFT JOIN account_deletions d ON d.user_id=u.id
            UNION ALL
            SELECT d.user_id,d.account,'USER',FALSE,d.deleted_at,d.journaled_at IS NULL FROM account_deletions d
            WHERE NOT EXISTS (SELECT 1 FROM users WHERE id=d.user_id)
            ORDER BY account""")
    return result(request, {"items": [summary(row) | account_state(row["deleted_at"])
                   | {"deletionPending": bool(row["deletion_pending"])} for row in rows]})


@router.get("/admin/invitations")
def admin_invitations(request: Request):
    with transaction() as db:
        actor(request, db, "ADMIN")
        rows = db.all(INVITATIONS + " ORDER BY i.issued_at DESC,i.id DESC")
    return result(request, {"items": [invitation_summary(row) for row in rows]})


@router.post("/admin/invitations")
def new_invitation(request: Request):
    with transaction() as db:
        owner = actor(request, db, "ADMIN", lock=True)["id"]
        request_key = key(request)
        operation = "ISSUE_INVITATION"
        digest = fingerprint(operation)
        reference = replay(db, owner, operation, request_key, digest)
        if not reference:
            reference, code, nonce = uid(), secrets.token_urlsafe(18), secrets.token_bytes(12)
            encrypted = nonce + AESGCM(secret("STAUDY_INVITATION_KEY")).encrypt(nonce, code.encode(), None)
            db.run("INSERT INTO invitations(id,code_digest,encrypted_code,issued_by) VALUES (%s,%s,%s,%s)",
                   reference, hashlib.sha256(code.encode()).digest(), encrypted, owner)
            save_replay(db, owner, operation, request_key, digest, reference)
        row = db.one(INVITATIONS + " WHERE i.id=%s", reference)
        return result(request, dict(invitation=invitation_summary(row), code=reveal(row)), 201)


@router.get("/admin/invitations/{invitation_id}/code")
def copy_invitation(invitation_id: str, request: Request):
    with transaction() as db:
        actor(request, db, "ADMIN")
        row = db.one(INVITATIONS + " WHERE i.id=%s", ident(invitation_id))
        return result(request, dict(invitationId=invitation_id, code=reveal(row)))


@router.post("/admin/users/{user_id}/reset-password")
def reset_password(user_id: str, request: Request, body: dict):
    with transaction() as db:
        owner = actor(request, db, "ADMIN", lock=True)["id"]
        target_id = ident(user_id)
        target = db.one("SELECT * FROM users WHERE id=%s FOR UPDATE", target_id)
        if (target and target["deleted_at"]) or (not target and db.one(
                "SELECT user_id FROM account_deletions WHERE user_id=%s", target_id)):
            raise conflict("ACCOUNT_DELETED", "账号已删除，无法重置密码。")
        if not target:
            raise missing()
        if target["role"] != "USER":
            raise forbidden()
        value, request_key = body.get("temporaryPassword"), key(request)
        operation = "RESET_PASSWORD"
        digest = fingerprint(operation, uuid_text(target["id"]), "missing" if value is None else "present",
                             value if isinstance(value, str) else "")
        if not replay(db, owner, operation, request_key, digest):
            password = validate_password(value, "temporaryPassword")
            db.run("""UPDATE users SET password_hash=%s,must_change_password=TRUE,session_version=session_version+1
                WHERE id=%s""", password_hash(password), target["id"])
            save_replay(db, owner, operation, request_key, digest, target["id"])
        target["must_change_password"] = True
        return result(request, {"user": summary(target)})


def feedback_receipt(row):
    return dict(id=uuid_text(row["id"]), createdAt=date_text(row["created_at"]))


def feedback_by_key(db, owner, request_key):
    return db.one("SELECT * FROM user_feedback WHERE submitter_id=%s AND request_key=%s", owner, request_key)


def strip_feedback_text(value):
    if isinstance(value, str):
        start, end = 0, len(value)
        while start < end and (value[start].isspace() or value[start] == "\ufeff"):
            start += 1
        while end > start and (value[end - 1].isspace() or value[end - 1] == "\ufeff"):
            end -= 1
        return value[start:end]
    return value


def feedback_record(row, admin=False):
    withdrawn_at = date_text(row["withdrawn_at"])
    report = None
    if row["report_category"]:
        report = dict(category=row["report_category"], description=None if withdrawn_at else row["report_description"],
                      testId=uuid_text(row["report_test_id"]), questionId=uuid_text(row["report_question_id"]),
                      originalRoundId=uuid_text(row["report_round_id"]), originalRoundNo=row["report_round_no"],
                      originalPosition=row["report_position"],
                      resourceState="ACTIVE" if row["active_test_id"] else "DELETED")
    data = dict(**feedback_receipt(row), content="反馈已由用户撤回" if withdrawn_at else row["content"],
                status="WITHDRAWN" if withdrawn_at else "SUBMITTED", withdrawnAt=withdrawn_at,
                kind="QUESTION_REPORT" if report else "GENERAL", questionReport=report)
    if admin:
        data.update(submitterId=uuid_text(row["submitter_id"]), account=row["account"])
    return data


@router.post("/feedback")
def submit_feedback(request: Request, body: dict):
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        request_key = key(request)
        content = text(strip_feedback_text(body.get("content")), "content", 2000, strip=False)
        row = feedback_by_key(db, owner, request_key)
        if row:
            if row["report_category"] or row["content"] != content:
                raise conflict()
        else:
            feedback_id = uid()
            db.run("INSERT INTO user_feedback(id,submitter_id,request_key,content) VALUES (%s,%s,%s,%s)",
                   feedback_id, owner, request_key, content)
            row = db.one("SELECT * FROM user_feedback WHERE id=%s", feedback_id)
        return result(request, feedback_receipt(row), 201)


@router.post("/feedback/{feedback_id}/withdraw")
def withdraw_feedback(feedback_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        record_id = ident(feedback_id, "feedbackId")
        row = db.one("""SELECT withdrawn_at FROM user_feedback
            WHERE id=%s AND submitter_id=%s FOR UPDATE""", record_id, owner)
        if row is None:
            raise missing()
        withdrawn_at = row["withdrawn_at"]
        if withdrawn_at is None:
            db.run("UPDATE user_feedback SET withdrawn_at=CURRENT_TIMESTAMP(6) WHERE id=%s", record_id)
            withdrawn_at = db.one("SELECT withdrawn_at FROM user_feedback WHERE id=%s", record_id)["withdrawn_at"]
    return result(request, dict(id=uuid_text(record_id), status="WITHDRAWN", withdrawnAt=date_text(withdrawn_at)))


@router.get("/feedback")
def own_feedback(request: Request):
    page, size = page_args(request)
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        total = db.one("SELECT COUNT(*) total FROM user_feedback WHERE submitter_id=%s", owner)["total"]
        items = db.all("SELECT f.*,t.id active_test_id " + FEEDBACK_WITH_TEST + """
            WHERE f.submitter_id=%s ORDER BY f.created_at DESC,f.id DESC LIMIT %s OFFSET %s""",
                       owner, size, (page - 1) * size)
    return result(request, dict(items=[feedback_record(row) for row in items], page=page, pageSize=size, total=total))


FEEDBACK_WITH_TEST = """FROM user_feedback f LEFT JOIN tests t
    ON t.id=f.report_test_id AND t.user_id=f.submitter_id AND t.state='ACTIVE'"""
ADMIN_FEEDBACK = ("SELECT f.*,u.account,t.id active_test_id " + FEEDBACK_WITH_TEST
                  + " JOIN users u ON u.id=f.submitter_id")


@router.get("/admin/feedback")
def admin_feedback(request: Request):
    page, size = page_args(request)
    with transaction() as db:
        actor(request, db, "ADMIN")
        total = db.one("SELECT COUNT(*) total FROM user_feedback")["total"]
        rows = db.all(ADMIN_FEEDBACK + " ORDER BY f.created_at DESC,f.id DESC LIMIT %s OFFSET %s", size, (page - 1) * size)
    return result(request, dict(items=[feedback_record(row, True) for row in rows], page=page, pageSize=size, total=total))


@router.get("/admin/feedback/{feedback_id}")
def admin_feedback_detail(feedback_id: str, request: Request):
    with transaction() as db:
        actor(request, db, "ADMIN")
        row = db.one(ADMIN_FEEDBACK + " WHERE f.id=%s", ident(feedback_id))
        if not row:
            raise missing()
    return result(request, feedback_record(row, True))


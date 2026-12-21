import hashlib
import logging
import os
import re
from datetime import timedelta
from pathlib import Path
from threading import RLock

from fastapi import APIRouter, File, Form, Request, UploadFile
from pymysql import MySQLError

from . import documents, jobs
from .accounts import active_account_locked, actor, replay, save_replay, unavailable
from .api import Problem, conflict, ident, invalid, key, missing, result, text
from .db import BASE, date_text, now, transaction, uid, uuid_text
from .models import failure

router = APIRouter()
logger = logging.getLogger(__name__)
DIFFICULTIES = {"BASIC", "COURSE_EXAM", "ADVANCED"}
STORAGE_LOCK = RLock()


def storage_root():
    return Path(os.getenv("STAUDY_STORAGE_DIR", str(BASE.parent / ".local" / "uploads"))).resolve()


def storage_path(storage_key):
    root = storage_root()
    path = (root / storage_key).resolve()
    if not path.is_relative_to(root) or path == root:
        raise RuntimeError("Invalid original file key")
    return path


def file_max():
    return int(os.getenv("STAUDY_MAX_FILE_BYTES", 20971520))


def quota_max():
    return int(os.getenv("STAUDY_MAX_TOTAL_BYTES", 1073741824))


def hash_fields(*fields):
    digest = hashlib.sha256()
    for field in fields:
        data = field.encode()
        digest.update(len(data).to_bytes(4, "big"))
        digest.update(data)
    return digest.digest()


def difficulty(value, default="COURSE_EXAM"):
    if value is None:
        return default
    if not isinstance(value, str) or value not in DIFFICULTIES:
        raise invalid("difficulty")
    return value


def test_name(value):
    name = text(value, "name", 120)
    if any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in name):
        raise invalid("name")
    return name


def unique_name(db, owner, name):
    if db.one("SELECT id FROM tests WHERE user_id=%s AND active_name=%s", owner, name):
        raise Problem(409, "TEST_NAME_EXISTS", "该名称已存在，请输入其他名称。", "name")


def owned_test(db, owner, test_id, *, lock=False):
    row = db.one("SELECT * FROM tests WHERE id=%s AND user_id=%s AND state='ACTIVE'" +
                 (" FOR UPDATE" if lock else ""), test_id, owner)
    if not row:
        raise missing()
    return row


def batch(db, owner, batch_id, *, lock=False, discarded=False):
    row = db.one("SELECT * FROM upload_batches WHERE id=%s AND user_id=%s" +
                 (" FOR UPDATE" if lock else ""), batch_id, owner)
    if not row or (row["state"] == "DISCARDED" and not discarded):
        raise missing()
    if row["test_id"]:
        owned_test(db, owner, row["test_id"])
    return row


def require_open(row):
    if row["state"] == "COMMITTED":
        raise conflict("UPLOAD_BATCH_COMMITTED", "这份草稿已创建测试。",
                       {"testId": uuid_text(row["test_id"])})
    if row["state"] != "OPEN":
        raise missing()


def file_public(row, full=True):
    result_data = dict(id=uuid_text(row["id"]), fileName=row["display_name"], relativePath=row["relative_path"],
                       sizeBytes=row["size_bytes"])
    if full:
        result_data.update(uploadRequestId=uuid_text(row["upload_request_id"]), status=row["status"],
                           stage=row["stage"], failure=failure(row["error_code"]), retryMode=row["retry_mode"])
    return result_data


def batch_public(db, row):
    files = db.all("SELECT * FROM files WHERE batch_id=%s ORDER BY created_at,id", row["id"])
    occupied = sum(file["size_bytes"] for file in files if file["charge"] != "NONE")
    return dict(id=uuid_text(row["id"]), name=row["name"], difficulty=row["difficulty"], status=row["state"],
                testId=uuid_text(row["test_id"]), occupiedBytes=occupied,
                files=[file_public(file) for file in files])


def test_public(db, row, detail=False):
    from .rounds import ROUND, round_summary
    test_id = row["id"]
    last = db.one(ROUND + """ WHERE r.test_id=%s AND r.kind='NORMAL' AND r.state='FINISHED'
        ORDER BY r.round_no DESC LIMIT 1""", test_id)
    active = db.one(ROUND + """ WHERE r.test_id=%s AND r.active_slot='N' LIMIT 1""", test_id)
    files = db.all("SELECT * FROM files WHERE test_id=%s ORDER BY created_at,id", test_id)
    selected_round = active or last
    value = dict(id=uuid_text(test_id), name=row["name"], difficulty=row["difficulty"],
                 fileCount=len(files), createdAt=date_text(row["created_at"]),
                 normalRound=round_summary(db, selected_round) if selected_round else None,
                 lastFinishedRoundId=uuid_text(last["id"]) if last else None,
                 releasableBytes=sum(f["size_bytes"] for f in files if f["charge"] != "NONE"))
    if detail:
        value["files"] = [file_public(file, False) for file in files]
    return value


@router.get("/storage/quota")
def quota(request: Request):
    with transaction() as db:
        user = actor(request, db, "USER")
    return result(request, dict(usedBytes=user["used_bytes"], reservedBytes=user["reserved_bytes"],
                                maxFileBytes=file_max(), maxTotalBytes=quota_max(),
                                supportedExtensions=documents.EXTENSIONS))


@router.post("/upload-batches")
def create_batch(request: Request, body: dict):
    name, level, request_key = test_name(body.get("name")), difficulty(body.get("difficulty")), key(request)
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        digest = hash_fields(name, level)
        batch_id = replay(db, owner, "CREATE_UPLOAD_BATCH", request_key, digest)
        if not batch_id:
            unique_name(db, owner, name)
            batch_id = uid()
            db.run("INSERT INTO upload_batches(id,user_id,name,difficulty) VALUES (%s,%s,%s,%s)",
                   batch_id, owner, name, level)
            save_replay(db, owner, "CREATE_UPLOAD_BATCH", request_key, digest, batch_id)
        return result(request, batch_public(db, batch(db, owner, batch_id, discarded=True)), 201)


@router.get("/upload-batches/{batch_id}")
def get_batch(batch_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        return result(request, batch_public(db, batch(db, owner, ident(batch_id), discarded=True)))


def relative_path(value, name):
    if value is None:
        return None
    value = text(value, "relativePath", 1024, strip=False)
    parts = value.split("/")
    if (re.match(r"^[A-Za-z]:", parts[0]) or "\\" in value or
            any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in value) or
            any(not part.strip() or part in (".", "..") for part in parts) or parts[-1] != name):
        raise invalid("relativePath", "目录相对路径无效。")
    return value


def scan(file, relative):
    name = text((file.filename or "").replace("\\", "/").rsplit("/", 1)[-1], "file", 255, strip=False)
    if not name.strip() or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in name):
        raise invalid("file")
    path = relative_path(relative, name)
    digest = hashlib.sha256()
    size = 0
    while piece := file.file.read(65536):
        size += len(piece)
        if size > file_max():
            raise Problem(413, "FILE_TOO_LARGE", "文件超过单文件容量上限。", "file", {"maxFileBytes": file_max()})
        digest.update(piece)
    file.file.seek(0)
    return name, path, size, digest.digest()


def reserve(db, user, amount):
    if user["used_bytes"] + user["reserved_bytes"] + amount > quota_max():
        raise conflict("QUOTA_EXCEEDED", "账号剩余容量不足，请缩减资料或清理未提交草稿。")
    db.run("UPDATE users SET reserved_bytes=reserved_bytes+%s WHERE id=%s", amount, user["id"])


def save_original(storage_key, stream):
    destination = storage_path(storage_key)
    destination.parent.mkdir(parents=True, exist_ok=True)
    part = destination.with_name(destination.name + ".part")
    try:
        with part.open("wb") as handle:
            while piece := stream.read(65536):
                handle.write(piece)
            handle.flush()
            os.fsync(handle.fileno())
        part.replace(destination)
    finally:
        part.unlink(missing_ok=True)


def remove_original(storage_key):
    destination = storage_path(storage_key)
    destination.with_name(destination.name + ".part").unlink(missing_ok=True)
    destination.unlink(missing_ok=True)


def stored_original_matches(item):
    path = storage_path(item["storage_key"])
    digest = hashlib.sha256()
    try:
        if not path.is_file() or path.stat().st_size != item["size_bytes"]:
            return False
        with path.open("rb") as source:
            while piece := source.read(65536):
                digest.update(piece)
    except OSError:
        return False
    return digest.digest() == item["sha256"]


def begin_transfer(db, item, user):
    if item["charge"] == "NONE":
        reserve(db, user, item["size_bytes"])
    charge = "USED" if item["charge"] == "USED" else "RESERVED"
    db.run("""UPDATE files SET status='PROCESSING',stage='UPLOAD',error_code=NULL,retry_mode=NULL,charge=%s
        WHERE id=%s""", charge, item["id"])
    db.run("UPDATE upload_batches SET last_activity_at=%s WHERE id=%s", now(), item["batch_id"])


def finish_transfer(item, stream=None):
    available = True
    owner = item["user_id"]
    try:
        with transaction() as db:
            if not active_account_locked(db, owner):
                raise unavailable()
            current = db.one("SELECT * FROM files WHERE id=%s FOR UPDATE", item["id"])
            if current is None:
                raise missing()
            try:
                if stream is not None:
                    save_original(item["storage_key"], stream)
                else:
                    available = stored_original_matches(item)
            except OSError:
                available = False
            removed = False
            if not available:
                try:
                    remove_original(item["storage_key"])
                    removed = True
                except OSError:
                    pass
            charge, size = current["charge"], current["size_bytes"]
            if available:
                if charge == "RESERVED":
                    db.run("UPDATE users SET reserved_bytes=reserved_bytes-%s,used_bytes=used_bytes+%s WHERE id=%s",
                           size, size, owner)
                db.run("""UPDATE files SET status='WAITING',stage='PARSE',charge='USED',error_code=NULL,retry_mode=NULL
                     WHERE id=%s""", current["id"])
                enqueue(db, owner, "FILE_PARSE", current["id"], reset=True)
            else:
                if removed:
                    db.run("UPDATE users SET used_bytes=used_bytes-%s,reserved_bytes=reserved_bytes-%s WHERE id=%s",
                           size if charge == "USED" else 0, size if charge == "RESERVED" else 0, owner)
                db.run("""UPDATE files SET status='FAILED',stage='UPLOAD',charge=%s,
                    error_code='FILE_REUPLOAD_REQUIRED',retry_mode='REUPLOAD' WHERE id=%s""",
                       "NONE" if removed else charge, current["id"])
            db.run("UPDATE upload_batches SET last_activity_at=%s WHERE id=%s", now(), current["batch_id"])
            return db.one("SELECT * FROM files WHERE id=%s", current["id"])
    except MySQLError:
        if not available:
            raise
        with transaction() as db:
            if not active_account_locked(db, owner):
                raise unavailable() from None
            db.run("""UPDATE files SET status='FAILED',stage='REGISTER',
                error_code='FILE_REGISTER_FAILED',retry_mode='RETRY' WHERE id=%s AND status='PROCESSING'""", item["id"])
            return db.one("SELECT * FROM files WHERE id=%s", item["id"])


def recover_transfers():
    with STORAGE_LOCK:
        with transaction() as db:
            pending = db.all("""SELECT f.* FROM files f JOIN upload_batches b ON b.id=f.batch_id
                JOIN users u ON u.id=f.user_id
                WHERE u.deleted_at IS NULL AND b.state='OPEN' AND f.status='PROCESSING'
                AND f.stage IN ('UPLOAD','REGISTER') LIMIT 16""")
        for item in pending:
            try:
                finish_transfer(item)
            except Problem as exc:
                if exc.data["code"] != "ACCOUNT_UNAVAILABLE":
                    raise


def enqueue(db, owner, kind, target, *, reset=False):
    row = db.one("SELECT id,status FROM jobs WHERE kind=%s AND target_id=%s", kind, target)
    if row:
        if reset:
            jobs.update(db, row["id"], "WAITING")
        return row["id"]
    return jobs.create(db, owner, kind, target)


@router.post("/upload-batches/{batch_id}/files")
def add_file(batch_id: str, request: Request, file: UploadFile = File(...), relativePath: str | None = Form(None)):
    batch_id, request_key = ident(batch_id), key(request)
    name, relative, size, digest = scan(file, relativePath)
    with STORAGE_LOCK:
        with transaction() as db:
            user = actor(request, db, "USER", lock=True)
            owner = user["id"]
            require_open(batch(db, owner, batch_id, lock=True))
            item = db.one("SELECT * FROM files WHERE batch_id=%s AND upload_request_id=%s", batch_id, request_key)
            if item:
                if (name, relative, size, digest) != (
                        item["display_name"], item["relative_path"], item["size_bytes"], item["sha256"]):
                    raise conflict()
                if item["retry_mode"] != "REUPLOAD":
                    return result(request, file_public(item))
                begin_transfer(db, item, user)
            else:
                if Path(name).suffix.lower() not in documents.EXTENSIONS:
                    raise Problem(415, "UNSUPPORTED_FILE_TYPE", "不支持此文件格式。", "file")
                if db.one("SELECT COUNT(*) n FROM files WHERE batch_id=%s", batch_id)["n"] >= 100:
                    raise invalid("file", "一份草稿最多上传 100 个文件。")
                reserve(db, user, size)
                file_id = uid()
                storage_key = f"{uuid_text(owner)}/{uuid_text(batch_id)}/{uuid_text(file_id)}"
                db.run("""INSERT INTO files(id,user_id,batch_id,upload_request_id,display_name,relative_path,storage_key,
                    size_bytes,sha256,status,stage,charge) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,'PROCESSING','UPLOAD','RESERVED')""",
                       file_id, owner, batch_id, request_key, name, relative, storage_key, size, digest)
                db.run("UPDATE upload_batches SET last_activity_at=%s WHERE id=%s", now(), batch_id)
                item = db.one("SELECT * FROM files WHERE id=%s", file_id)
        return result(request, file_public(finish_transfer(item, file.file)), 202)


@router.post("/upload-batches/{batch_id}/files/{file_id}/retry")
def retry_file(batch_id: str, file_id: str, request: Request, file: UploadFile | None = File(None),
               relativePath: str | None = Form(None)):
    batch_id, file_id, request_key = ident(batch_id), ident(file_id), key(request)
    incoming = scan(file, relativePath) if file else None
    if file is None and relativePath is not None:
        raise invalid("relativePath", "请同时提供原文件。")
    with STORAGE_LOCK:
        with transaction() as db:
            user = actor(request, db, "USER", lock=True)
            owner = user["id"]
            require_open(batch(db, owner, batch_id, lock=True))
            item = db.one("SELECT * FROM files WHERE batch_id=%s AND id=%s", batch_id, file_id)
            if not item:
                raise missing()
            operation = "RETRY_UPLOAD"
            digest = hash_fields(uuid_text(file_id), "REUPLOAD", incoming[0], incoming[3].hex()) \
                if incoming else hash_fields(uuid_text(file_id), "RETRY")
            if incoming and (incoming[0] != item["display_name"] or incoming[2] != item["size_bytes"]
                             or incoming[3] != item["sha256"]
                             or (incoming[1] is not None and incoming[1] != item["relative_path"])):
                raise conflict()
            if replay(db, owner, operation, request_key, digest) or item["status"] != "FAILED":
                return result(request, file_public(item))
            mode = item["retry_mode"]
            if mode == "REUPLOAD" and not file:
                raise conflict("FILE_REUPLOAD_REQUIRED", "请重新传输原文件。")
            if not mode:
                raise conflict("FILE_NOT_READY", "请重新选择可提取文本的资料。")
            if mode == "REUPLOAD":
                begin_transfer(db, item, user)
            else:
                db.run("""UPDATE files SET status='PROCESSING',stage='REGISTER',error_code=NULL,retry_mode=NULL
                    WHERE id=%s""", file_id)
                db.run("UPDATE upload_batches SET last_activity_at=%s WHERE id=%s", now(), batch_id)
            save_replay(db, owner, operation, request_key, digest, file_id)
        return result(request, file_public(finish_transfer(item, file.file if mode == "REUPLOAD" else None)), 202)


@router.delete("/upload-batches/{batch_id}")
def discard_batch(batch_id: str, request: Request):
    batch_id = ident(batch_id)
    with STORAGE_LOCK, transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        row = batch(db, owner, batch_id, lock=True, discarded=True)
        if row["state"] == "COMMITTED":
            require_open(row)
        db.run("UPDATE upload_batches SET state='DISCARDED' WHERE id=%s", batch_id)
        job = enqueue(db, owner, "UPLOAD_BATCH_CLEANUP", batch_id)
        return result(request, dict(batchId=uuid_text(batch_id), status="DISCARDED", jobId=uuid_text(job)), 202)


@router.get("/tests")
def list_tests(request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        tests = db.all("SELECT * FROM tests WHERE user_id=%s AND state='ACTIVE' ORDER BY created_at DESC,id DESC", owner)
        return result(request, {"items": [test_public(db, row) for row in tests]})


def java_uuid_order(value):
    return (int.from_bytes(value[:8], "big", signed=True), int.from_bytes(value[8:], "big", signed=True))


@router.post("/tests")
def create_test(request: Request, body: dict):
    name, batch_id, request_key = test_name(body.get("name")), ident(body.get("batchId"), "batchId"), key(request)
    selected = body.get("fileIds")
    if not isinstance(selected, list) or not 1 <= len(selected) <= 100:
        raise invalid("fileIds")
    selected = [ident(value, "fileIds") for value in selected]
    if len(set(selected)) != len(selected):
        raise invalid("fileIds")
    with STORAGE_LOCK, transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        draft = batch(db, owner, batch_id, lock=True)
        level = difficulty(body.get("difficulty"), draft["difficulty"])
        file_ids = ",".join(uuid_text(value) for value in sorted(selected, key=java_uuid_order))
        digest = hash_fields(uuid_text(batch_id), name, level, file_ids)
        operation = "CREATE_TEST"
        test_id = replay(db, owner, operation, request_key, digest)
        if not test_id:
            require_open(draft)
            files = {file["id"]: file for file in db.all("SELECT * FROM files WHERE batch_id=%s", batch_id)}
            for file_id in selected:
                if file_id not in files:
                    raise missing()
                if files[file_id]["status"] != "READY":
                    raise conflict("FILE_NOT_READY", "请选择已经解析完成的资料。")
            unique_name(db, owner, name)
            test_id = uid()
            db.run("INSERT INTO tests(id,user_id,name,difficulty) VALUES (%s,%s,%s,%s)", test_id, owner, name, level)
            for file_id in selected:
                db.run("UPDATE files SET test_id=%s WHERE id=%s", test_id, file_id)
            db.run("UPDATE upload_batches SET state='COMMITTED',test_id=%s WHERE id=%s", test_id, batch_id)
            save_replay(db, owner, operation, request_key, digest, test_id)
            if len(files) > len(selected):
                enqueue(db, owner, "UPLOAD_BATCH_CLEANUP", batch_id)
        return result(request, test_public(db, owned_test(db, owner, test_id), detail=True), 201)


@router.get("/tests/{test_id}")
def get_test(test_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        return result(request, test_public(db, owned_test(db, owner, ident(test_id)), detail=True))


def process_parse(job):
    with STORAGE_LOCK:
        try:
            parse_upload(job)
        except Exception as exc:
            logger.warning("File parse job %s failed internally (%s)", uuid_text(job["id"]), type(exc).__name__)
            with transaction() as db:
                if active_account_locked(db, job["owner_id"]):
                    jobs.update(db, job["id"], "FAILED", "FILE_PARSE_FAILED", now() + timedelta(seconds=3))


def parse_upload(job):
    with transaction() as db:
        if not active_account_locked(db, job["owner_id"]):
            return
        row = db.one("""SELECT f.*,b.state batch_state FROM files f JOIN upload_batches b ON b.id=f.batch_id
            WHERE f.id=%s""", job["target_id"])
        if not row or row["batch_state"] != "OPEN":
            jobs.update(db, job["id"], "FAILED", "RESOURCE_NOT_FOUND")
            return
        db.run("UPDATE files SET status='PROCESSING',stage='PARSE' WHERE id=%s", row["id"])
        jobs.update(db, job["id"], "RUNNING")
    error, chunks = None, []
    path = storage_path(row["storage_key"])
    try:
        if not stored_original_matches(row):
            raise documents.ParseError("FILE_REUPLOAD_REQUIRED")
        chunks = documents.parse(path, row["display_name"])
    except documents.ParseError as exc:
        error = str(exc)
    with transaction() as db:
        if not active_account_locked(db, row["user_id"]):
            return
        if error == "FILE_REUPLOAD_REQUIRED":
            if row["charge"] == "RESERVED":
                db.run("UPDATE users SET reserved_bytes=reserved_bytes-%s WHERE id=%s", row["size_bytes"], row["user_id"])
            if row["charge"] == "USED":
                db.run("UPDATE users SET used_bytes=used_bytes-%s WHERE id=%s", row["size_bytes"], row["user_id"])
            charge = "NONE"
        else:
            if row["charge"] == "RESERVED":
                db.run("""UPDATE users SET used_bytes=used_bytes+%s,reserved_bytes=reserved_bytes-%s
                    WHERE id=%s""", row["size_bytes"], row["size_bytes"], row["user_id"])
            charge = "USED"
        db.run("DELETE FROM source_chunks WHERE file_id=%s", row["id"])
        for index, chunk in enumerate(chunks, 1):
            db.run("""INSERT INTO source_chunks(id,file_id,ordinal,body,page_number,section_title,line_start,line_end)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""", uid(), row["id"], index, *chunk)
        db.run("UPDATE files SET status=%s,stage=%s,error_code=%s,retry_mode=%s,charge=%s WHERE id=%s",
               "FAILED" if error else "READY", "PARSE" if error else "DONE", error,
               ("REUPLOAD" if error == "FILE_REUPLOAD_REQUIRED" else "RETRY")
               if error and error not in ("NO_EXTRACTABLE_TEXT", "FILE_TOO_COMPLEX") else None, charge, row["id"])
        db.run("UPDATE upload_batches SET last_activity_at=%s WHERE id=%s", now(), row["batch_id"])
        jobs.update(db, job["id"], "FAILED" if error else "SUCCEEDED", error)


def release_files(db, owner, rows):
    used = sum(row["size_bytes"] for row in rows if row["charge"] == "USED")
    reserved = sum(row["size_bytes"] for row in rows if row["charge"] == "RESERVED")
    for row in rows:
        remove_original(row["storage_key"])
        db.run("DELETE FROM request_dedup WHERE owner_id=%s AND result_ref=%s", owner, row["id"])
        db.run("DELETE FROM jobs WHERE kind='FILE_PARSE' AND target_id=%s", row["id"])
        db.run("DELETE FROM files WHERE id=%s", row["id"])
    db.run("UPDATE users SET used_bytes=used_bytes-%s,reserved_bytes=reserved_bytes-%s WHERE id=%s",
           used, reserved, owner)


def process_batch_cleanup(job):
    with STORAGE_LOCK:
        try:
            with transaction() as db:
                owner, batch_id = job["owner_id"], job["target_id"]
                db.one("SELECT id FROM users WHERE id=%s FOR UPDATE", owner)
                rows = db.all("SELECT * FROM files WHERE batch_id=%s AND test_id IS NULL", batch_id)
                release_files(db, owner, rows)
                jobs.update(db, job["id"], "SUCCEEDED")
        except OSError:
            with transaction() as db:
                jobs.update(db, job["id"], "FAILED", "UPLOAD_BATCH_CLEANUP_FAILED", now() + timedelta(seconds=10))


def expire_drafts():
    cutoff = now() - timedelta(seconds=int(os.getenv("STAUDY_DRAFT_IDLE_SECONDS", 86400)))
    with STORAGE_LOCK, transaction() as db:
        rows = db.all("""SELECT b.* FROM upload_batches b JOIN users u ON u.id=b.user_id
            WHERE u.deleted_at IS NULL AND b.state='OPEN' AND b.last_activity_at<=%s
            AND NOT EXISTS(SELECT 1 FROM files f WHERE f.batch_id=b.id AND f.status IN ('WAITING','PROCESSING'))
            LIMIT 25""", cutoff)
        for row in rows:
            if not active_account_locked(db, row["user_id"]):
                continue
            if db.run("UPDATE upload_batches SET state='DISCARDED' WHERE id=%s AND state='OPEN' AND last_activity_at<=%s",
                      row["id"], cutoff):
                enqueue(db, row["user_id"], "UPLOAD_BATCH_CLEANUP", row["id"])


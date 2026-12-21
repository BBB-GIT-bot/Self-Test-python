import hashlib
import hmac
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime, time, timedelta, timezone
from pathlib import Path, PurePosixPath
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Request

from . import jobs
from .accounts import account_state, actor, validate_account
from .api import Problem, conflict, ident, missing, result
from .db import database_settings, date_text, fingerprint, migrate, now, transaction, uuid_text
from .uploads import STORAGE_LOCK, enqueue, release_files, storage_root

router = APIRouter()
logger = logging.getLogger(__name__)
MARKER = ".staudy-archive-id"
INSTANCE = ".staudy-instance.lock"
INCOMPLETE = ".restore-incomplete"


def archive_identity():
    identity = os.environ.get("STAUDY_ARCHIVE_ID", "")
    if not re.fullmatch("[A-Za-z0-9_-]{8,80}", identity):
        raise OSError("Configure a valid STAUDY_ARCHIVE_ID")
    return identity


def archive_directory(variable):
    value = os.getenv(variable)
    if not value:
        raise OSError(f"Configure {variable}")
    directory = Path(value).resolve(strict=True)
    originals = storage_root()
    marker = directory / MARKER
    if directory.is_relative_to(originals) or originals.is_relative_to(directory):
        raise OSError("Archive storage and originals must be separate")
    if marker.is_symlink() or not marker.is_file() or marker.read_text(encoding="utf-8-sig").strip() != archive_identity():
        raise OSError("Archive volume identity does not match")
    return directory


@contextmanager
def instance():
    directory = storage_root()
    directory.mkdir(parents=True, exist_ok=True)
    lockfile = directory / INSTANCE
    if lockfile.is_symlink():
        raise OSError("Invalid storage instance lock")
    with lockfile.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt
            stream.seek(0)
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.lockf(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if (directory / INCOMPLETE).exists():
            raise OSError("Restore incomplete. Use a fresh isolated database and file directory.")
        yield


def sync_directory(path):
    if os.name != "nt":
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def publish_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                     prefix=".writing-", suffix=".tmp", delete=False) as handle:
        temp = Path(handle.name)
        try:
            json.dump(value, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            handle.close()
            temp.unlink(missing_ok=True)
            raise
    try:
        temp.replace(path)
        sync_directory(path.parent)
    finally:
        temp.unlink(missing_ok=True)


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc).replace(tzinfo=None)


def persist_deletion(row):
    directory = archive_directory("STAUDY_DELETION_JOURNAL_DIR")
    test_id = uuid_text(row["test_id"])
    path = directory / (test_id + ".json")
    entry = dict(testId=test_id, ownerId=uuid_text(row["owner_id"]), requestedAt=date_text(row["requested_at"]))
    if path.exists():
        stored = read_deletion(path)
        if (stored["testId"], stored["ownerId"], timestamp(stored["requestedAt"])) != (
                test_id, entry["ownerId"], row["requested_at"]):
            raise OSError("Deletion journal entry conflicts with the database")
        sync_directory(directory)
    else:
        publish_json(path, entry)


def read_deletion(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 4096:
        raise OSError("Invalid deletion journal entry")
    try:
        row = json.loads(path.read_text(encoding="utf-8"))
        if path.name != str(uuid.UUID(row["testId"])) + ".json":
            raise ValueError("Invalid deletion entry name")
        uuid.UUID(row["ownerId"])
        timestamp(row["requestedAt"])
        return row
    except (ValueError, TypeError, KeyError) as exc:
        raise OSError("Invalid deletion journal entry") from exc


def account_record(row):
    return dict(userId=uuid_text(row["user_id"]), account=row["account"],
                deletedBy=uuid_text(row["deleted_by"]), deletedAt=date_text(row["deleted_at"]))


def account_record_signature(record):
    return fingerprint("ACCOUNT_DELETION_JOURNAL_V1", archive_identity(), record["userId"], record["account"],
                       record["deletedBy"], record["deletedAt"]).hex()


def read_account_deletion(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 4096:
        raise OSError("Invalid account deletion journal entry")
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
        if set(record) != {"userId", "account", "deletedBy", "deletedAt", "signature"}:
            raise ValueError("Invalid account deletion fields")
        target = str(uuid.UUID(record["userId"]))
        operator = str(uuid.UUID(record["deletedBy"]))
        if (target != record["userId"] or operator != record["deletedBy"] or target == operator
                or path.name != f"account-{target}.json"
                or date_text(timestamp(record["deletedAt"])) != record["deletedAt"]):
            raise ValueError("Invalid account deletion identity or time")
        validate_account(record["account"])
        signature = record.pop("signature")
        if not hmac.compare_digest(signature, account_record_signature(record)):
            raise ValueError("Invalid account deletion signature")
        return record
    except (AttributeError, Problem, TypeError, KeyError, ValueError) as exc:
        raise OSError("Invalid account deletion journal entry") from exc


def register_account_deletion(db, target, account, operator, deleted_at):
    db.run("""INSERT INTO account_deletions(user_id,account,deleted_by,deleted_at)
        VALUES(%s,%s,%s,%s)""", target, account, operator, deleted_at)
    db.run("""UPDATE users SET deleted_at=%s,session_version=session_version+1 WHERE id=%s""", deleted_at, target)


def persist_account_deletion(db, row):
    directory = archive_directory("STAUDY_DELETION_JOURNAL_DIR")
    record = account_record(row)
    path = directory / f"account-{record['userId']}.json"
    if path.exists() or path.is_symlink():
        if read_account_deletion(path) != record:
            raise OSError("Account deletion journal entry conflicts with the database")
        sync_directory(directory)
    elif row["journaled_at"]:
        raise OSError("Account deletion journal is missing an acknowledged entry")
    else:
        publish_json(path, record | {"signature": account_record_signature(record)})
    if not row["journaled_at"]:
        db.run("UPDATE account_deletions SET journaled_at=%s WHERE user_id=%s", now(), row["user_id"])


@router.delete("/admin/users/{user_id}")
def delete_account(user_id: str, request: Request):
    target_id = ident(user_id)
    with transaction() as db:
        operator = actor(request, db, "ADMIN")["id"]
        target = db.one("SELECT id,account,role FROM users WHERE id=%s FOR UPDATE", target_id)
        if target and (target_id == operator or target["role"] != "USER"):
            raise conflict("ACCOUNT_DELETE_PROTECTED", "管理员账号不可删除。")
        existing = db.one("SELECT user_id FROM account_deletions WHERE user_id=%s FOR UPDATE", target_id)
        if not existing:
            if not target:
                raise missing()
            register_account_deletion(db, target_id, target["account"], operator, now())
    try:
        with transaction() as db:
            row = db.one("SELECT * FROM account_deletions WHERE user_id=%s FOR UPDATE", target_id)
            persist_account_deletion(db, row)
    except OSError:
        raise Problem(503, "DELETE_PENDING_PERSISTENCE", "账号已停用，删除记录暂未写入，请重试。") from None
    return result(request, dict(id=uuid_text(target_id), **account_state(row["deleted_at"])))


def register_deletion(db, owner, test_id, requested_at=None):
    row = db.one("SELECT * FROM test_deletions WHERE test_id=%s AND owner_id=%s FOR UPDATE", test_id, owner)
    if row:
        return row
    count = db.run("UPDATE tests SET state='DELETING' WHERE id=%s AND user_id=%s AND state='ACTIVE'", test_id, owner)
    if not count:
        raise missing()
    db.run("INSERT INTO test_deletions(test_id,owner_id,requested_at) VALUES(%s,%s,%s)",
           test_id, owner, requested_at or now())
    return db.one("SELECT * FROM test_deletions WHERE test_id=%s", test_id)


def acknowledge(db, row):
    if not row["journaled_at"]:
        persist_deletion(row)
        db.run("UPDATE test_deletions SET journaled_at=%s,last_error=NULL WHERE test_id=%s", now(), row["test_id"])
    return enqueue(db, row["owner_id"], "TEST_DELETE", row["test_id"])


@router.delete("/tests/{test_id}")
def delete_test(test_id: str, request: Request):
    test_id = ident(test_id)
    with STORAGE_LOCK:
        with transaction() as db:
            owner = actor(request, db, "USER", lock=True)["id"]
            row = register_deletion(db, owner, test_id)
        try:
            with transaction() as db:
                job = acknowledge(db, row)
        except OSError:
            with transaction() as db:
                db.run("UPDATE test_deletions SET last_error='DELETE_PENDING_PERSISTENCE' WHERE test_id=%s", test_id)
            raise Problem(503, "DELETE_PENDING_PERSISTENCE", "测试已隐藏，删除记录暂未写入，请重试。") from None
    return result(request, dict(testId=uuid_text(test_id), status="ACCEPTED", jobId=uuid_text(job)), 202)


@router.get("/jobs/{job_id}")
def get_job(job_id: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        row = db.one("SELECT * FROM jobs WHERE id=%s AND owner_id=%s", ident(job_id), owner)
        if not row:
            raise missing()
        if row["test_id"] and not db.one("SELECT id FROM tests WHERE id=%s AND state='ACTIVE'", row["test_id"]):
            raise missing()
        if row["kind"] == "FILE_PARSE":
            visible = db.one("""SELECT f.id FROM files f JOIN upload_batches b ON b.id=f.batch_id
                LEFT JOIN tests t ON t.id=b.test_id WHERE f.id=%s AND b.state<>'DISCARDED'
                AND (b.test_id IS NULL OR t.state='ACTIVE')""", row["target_id"])
            if not visible:
                raise missing()
        return result(request, jobs.view(row))


def cleanup_delete(job):
    owner, test_id = job["owner_id"], job["target_id"]
    with STORAGE_LOCK:
        try:
            with transaction() as db:
                db.one("SELECT id FROM users WHERE id=%s FOR UPDATE", owner)
                deletion = db.one("SELECT * FROM test_deletions WHERE test_id=%s AND owner_id=%s FOR UPDATE", test_id, owner)
                if not deletion or not deletion["journaled_at"]:
                    return
                if deletion["cleaned_at"]:
                    jobs.update(db, job["id"], "SUCCEEDED")
                    return
                test = db.one("SELECT id FROM tests WHERE id=%s AND state='DELETING' FOR UPDATE", test_id)
                if not test:
                    raise OSError("Deletion target state is inconsistent")
                db.run("""DELETE c FROM chat_turns c JOIN wrong_questions w ON w.id=c.wrong_question_id
                    WHERE w.test_id=%s""", test_id)
                db.run("DELETE FROM wrong_questions WHERE test_id=%s", test_id)
                db.run("""DELETE d FROM request_dedup d JOIN attempts a ON a.id=d.result_ref
                    JOIN rounds r ON r.id=a.round_id WHERE d.owner_id=%s AND r.test_id=%s""", owner, test_id)
                db.run("DELETE a FROM attempts a JOIN rounds r ON r.id=a.round_id WHERE r.test_id=%s", test_id)
                db.run("""DELETE d FROM request_dedup d JOIN rounds r ON r.id=d.result_ref
                    WHERE d.owner_id=%s AND r.test_id=%s""", owner, test_id)
                for table in ("question_sources", "round_items", "questions", "rounds", "jobs"):
                    db.run(f"DELETE FROM {table} WHERE test_id=%s", test_id)
                batch = db.one("SELECT id FROM upload_batches WHERE test_id=%s", test_id)
                if batch:
                    batch_id = batch["id"]
                    release_files(db, owner, db.all("SELECT * FROM files WHERE batch_id=%s", batch_id))
                    db.run("DELETE FROM jobs WHERE kind='UPLOAD_BATCH_CLEANUP' AND target_id=%s", batch_id)
                    db.run("DELETE FROM request_dedup WHERE owner_id=%s AND result_ref=%s", owner, batch_id)
                    db.run("DELETE FROM upload_batches WHERE id=%s", batch_id)
                else:
                    release_files(db, owner, db.all("SELECT * FROM files WHERE test_id=%s", test_id))
                db.run("DELETE FROM request_dedup WHERE owner_id=%s AND result_ref=%s", owner, test_id)
                db.run("DELETE FROM tests WHERE id=%s AND user_id=%s", test_id, owner)
                db.run("UPDATE test_deletions SET cleaned_at=%s,last_error=NULL WHERE test_id=%s", now(), test_id)
                jobs.update(db, job["id"], "SUCCEEDED")
        except OSError:
            with transaction() as db:
                db.run("UPDATE test_deletions SET last_error='TEST_CLEANUP_FAILED' WHERE test_id=%s", test_id)
                jobs.update(db, job["id"], "FAILED", "TEST_CLEANUP_FAILED", now() + timedelta(seconds=10))


def retry_journal():
    if not os.getenv("STAUDY_DELETION_JOURNAL_DIR"):
        return
    with STORAGE_LOCK, transaction() as db:
        rows = db.all("SELECT * FROM test_deletions WHERE journaled_at IS NULL ORDER BY requested_at LIMIT 20")
        for row in rows:
            try:
                acknowledge(db, row)
            except OSError:
                break


def sql_client(operation, file):
    connection = database_settings()
    command = [os.getenv("STAUDY_MYSQLDUMP" if operation == "dump" else "STAUDY_MYSQL",
                         "mysqldump" if operation == "dump" else "mysql"),
               "--no-defaults", "--protocol=TCP", f"--host={connection['host']}",
               f"--port={connection['port']}", f"--user={connection['user']}", "--default-character-set=utf8mb4"]
    env = dict(os.environ, MYSQL_PWD=connection["password"])
    try:
        if operation == "dump":
            command += ["--single-transaction", "--skip-lock-tables", "--no-tablespaces", "--set-gtid-purged=OFF",
                        "--column-statistics=0", "--hex-blob", connection["database"]]
            with file.open("wb") as output:
                subprocess.run(command, stdout=output, stderr=subprocess.PIPE, check=True, env=env, timeout=1800)
                output.flush()
                os.fsync(output.fileno())
        else:
            command.append(connection["database"])
            with file.open("rb") as source:
                subprocess.run(command, stdin=source, stdout=subprocess.DEVNULL,
                               stderr=subprocess.PIPE, check=True, env=env, timeout=1800)
    except (subprocess.SubprocessError, OSError):
        raise OSError(f"MySQL {operation} failed. Check client tools, permissions, and database settings.") from None


def hash_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while segment := source.read(65536):
            digest.update(segment)
    return digest.hexdigest()


def safe_original(root, key):
    if not isinstance(key, str) or "\\" in key or ":" in key or PurePosixPath(key).is_absolute():
        raise OSError("Invalid archived original path")
    if any(part in ("", ".", "..") for part in key.split("/")):
        raise OSError("Invalid archived original path")
    resolved = root / key
    if resolved.resolve() != resolved or not resolved.is_relative_to(root):
        raise OSError("Invalid archived original path")
    return resolved


def verify_file(path, size, digest):
    if path.is_symlink() or not path.is_file() or path.stat().st_size != size or hash_file(path) != digest:
        raise OSError("Backup inventory failed verification")


def inventory():
    with transaction() as db:
        rows = db.all("""SELECT f.storage_key,f.size_bytes,f.sha256,f.user_id,f.batch_id,f.id,
            NOT (d.journaled_at IS NOT NULL OR b.state='DISCARDED' OR (b.state='COMMITTED' AND f.test_id IS NULL)
              OR f.stage='UPLOAD' OR COALESCE(f.error_code,'')='FILE_REUPLOAD_REQUIRED') required
            FROM files f JOIN upload_batches b ON b.id=f.batch_id AND b.user_id=f.user_id
            LEFT JOIN test_deletions d ON d.test_id=b.test_id ORDER BY f.storage_key""")
    items = []
    for row in rows:
        expected = "/".join(uuid_text(row[field]) for field in ("user_id", "batch_id", "id"))
        if expected != row["storage_key"]:
            raise OSError("Invalid original file key in the database")
        items.append((dict(path=expected, size=row["size_bytes"], sha256=row["sha256"].hex()), bool(row["required"])))
    return items


def copy_file(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    with source.open("rb") as original, destination.open("xb") as target:
        shutil.copyfileobj(original, target)
        target.flush()
        os.fsync(target.fileno())
    sync_directory(destination.parent)


def backup():
    journal = archive_directory("STAUDY_DELETION_JOURNAL_DIR")
    root = archive_directory("STAUDY_BACKUP_DIR")
    if journal.is_relative_to(root) or root.is_relative_to(journal):
        raise OSError("Journal and backup volumes must use separate directories")
    batch_id = str(uuid.uuid4())
    staging = root / (".staging-" + batch_id)
    staging.mkdir()
    files = staging / "originals"
    files.mkdir()
    dump = staging / "database.sql"
    copied = []
    with STORAGE_LOCK:
        sql_client("dump", dump)
        for record, required in inventory():
            source = safe_original(storage_root(), record["path"])
            if not required and not source.is_file():
                continue
            verify_file(source, record["size"], record["sha256"])
            copy_file(source, safe_original(files, record["path"]))
            copied.append(record)
    manifest = dict(version=1, archiveId=archive_identity(), batchId=batch_id, createdAt=date_text(now()),
                    databaseSize=dump.stat().st_size, databaseSha256=hash_file(dump), originals=copied)
    publish_json(staging / "manifest.json", manifest)
    staging.replace(root / batch_id)
    sync_directory(root)
    return manifest


def read_manifest(root, batch_id):
    if str(uuid.UUID(batch_id)) != batch_id:
        raise OSError("Invalid backup ID")
    batch = root / batch_id
    manifest_path = batch / "manifest.json"
    if batch.is_symlink() or manifest_path.is_symlink():
        raise OSError("Invalid archive batch")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if (manifest["version"], manifest["archiveId"], manifest["batchId"]) != (1, archive_identity(), batch_id):
        raise OSError("Invalid backup manifest")
    return manifest


def retain_archives(cutoff):
    root = archive_directory("STAUDY_BACKUP_DIR")
    for path in root.iterdir():
        staged = path.name.startswith(".staging-")
        name = path.name.removeprefix(".staging-")
        if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", name):
            continue
        if not path.is_dir() or path.is_symlink() or path.resolve().parent != root:
            continue
        old = (datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).replace(tzinfo=None) <= cutoff
               if staged else timestamp(read_manifest(root, name)["createdAt"]) <= cutoff)
        if old:
            if not staged:
                path = path.rename(root / (".staging-" + name))
            shutil.rmtree(path)
    sync_directory(root)


def replay_account_deletions(records):
    by_id = {ident(record["userId"]): record for record in records}
    if len({record["account"] for record in records}) != len(by_id):
        raise OSError("Account deletion journal contains conflicting account names")
    with transaction() as db:
        rows = {row["user_id"]: row for row in db.all("SELECT * FROM account_deletions")}
        if rows.keys() - by_id.keys():
            raise OSError("Account deletion journal is missing entries recorded in the backup")
        for target_id, record in by_id.items():
            operator_id = ident(record["deletedBy"])
            deleted_at = timestamp(record["deletedAt"])
            target = db.one("SELECT id,account,role,deleted_at FROM users WHERE id=%s", target_id)
            name = db.one("SELECT id FROM users WHERE account=%s", record["account"])
            operator = db.one("SELECT role FROM users WHERE id=%s", operator_id)
            existing = rows.get(target_id)
            if ((operator and operator["role"] != "ADMIN")
                    or (name and name["id"] != target_id)
                    or (target and (target["account"] != record["account"] or target["role"] != "USER"
                                     or target["deleted_at"] != (deleted_at if existing else None)))
                    or (existing and account_record(existing) != record)):
                raise OSError("Account deletion journal conflicts with the restored database")
            if not existing:
                register_account_deletion(db, target_id, record["account"], operator_id, deleted_at)
            db.run("UPDATE account_deletions SET journaled_at=COALESCE(journaled_at,%s) WHERE user_id=%s",
                   now(), target_id)
        orphan = db.one("""SELECT u.id FROM users u LEFT JOIN account_deletions d ON u.id=d.user_id
            WHERE u.deleted_at IS NOT NULL AND d.user_id IS NULL LIMIT 1""")
        if orphan:
            raise OSError("An inactive account is missing its deletion record")


def replay_deletions(journal):
    paths = [path for path in journal.iterdir()
             if path.name != MARKER and not (path.name.startswith(".writing-") and path.suffix == ".tmp")]
    accounts = [read_account_deletion(path) for path in paths if path.name.startswith("account-")]
    records = [read_deletion(path) for path in paths if not path.name.startswith("account-")]
    replay_account_deletions(accounts)
    recorded = {ident(row["testId"]) for row in records}
    with transaction() as db:
        acknowledged = db.all("SELECT test_id FROM test_deletions WHERE journaled_at IS NOT NULL")
        if any(row["test_id"] not in recorded for row in acknowledged):
            raise OSError("Deletion journal is missing acknowledged entries")
    for record in records:
        test, owner = ident(record["testId"]), ident(record["ownerId"])
        with transaction() as db:
            target = db.one("SELECT user_id FROM tests WHERE id=%s", test)
            old = db.one("SELECT owner_id,requested_at FROM test_deletions WHERE test_id=%s", test)
            if not target and not old:
                continue
            if ((target and target["user_id"] != owner)
                    or (old and (old["owner_id"] != owner or old["requested_at"] != timestamp(record["requestedAt"])))):
                raise OSError("Deletion journal does not match the restored database")
            row = register_deletion(db, owner, test, timestamp(record["requestedAt"]))
            job = acknowledge(db, row)
            entry = db.one("SELECT * FROM jobs WHERE id=%s", job)
        cleanup_delete(entry)
        with transaction() as db:
            if db.one("SELECT status FROM jobs WHERE id=%s", job)["status"] != "SUCCEEDED":
                raise OSError("Deletion replay failed")


def restore(batch_id):
    journal = archive_directory("STAUDY_DELETION_JOURNAL_DIR")
    root = archive_directory("STAUDY_BACKUP_DIR")
    manifest = read_manifest(root, batch_id)
    batch = root / batch_id
    dump, files = batch / "database.sql", batch / "originals"
    verify_file(dump, manifest["databaseSize"], manifest["databaseSha256"])
    archive = {}
    for item in manifest["originals"]:
        path = item["path"]
        if path in archive:
            raise OSError("Duplicate archive item")
        verify_file(safe_original(files, path), item["size"], item["sha256"])
        archive[path] = item
    with transaction() as db:
        if db.one("SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE()")["n"]:
            raise OSError("Restore requires an empty database")
    originals = storage_root()
    if any(path.name != INSTANCE for path in originals.iterdir()):
        raise OSError("Restore requires an empty original file directory")
    marker = originals / INCOMPLETE
    marker.touch(exist_ok=False)
    sync_directory(originals)
    sql_client("restore", dump)
    migrate()
    for entry, required in inventory():
        saved = archive.pop(entry["path"], None)
        if saved is None and not required:
            continue
        if saved != entry:
            raise OSError("Restored database and archive inventory disagree")
        copy_file(safe_original(files, entry["path"]), safe_original(originals, entry["path"]))
    if archive:
        raise OSError("Manifest contains files unregistered in the database")
    replay_deletions(journal)
    with transaction() as db:
        db.run("UPDATE users SET session_version=session_version+1")
    marker.unlink()
    sync_directory(originals)


def schedule_backup():
    if not os.getenv("STAUDY_BACKUP_DIR"):
        return
    zone = ZoneInfo(os.getenv("STAUDY_BACKUP_ZONE", "Asia/Shanghai"))
    current = datetime.now(zone)
    at = time.fromisoformat(os.getenv("STAUDY_BACKUP_DAILY_AT", "03:00"))
    if current.time() < at:
        return
    root = archive_directory("STAUDY_BACKUP_DIR")
    identifiers = [p.name for p in root.iterdir()
                   if re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", p.name)]
    created_instants = [timestamp(read_manifest(root, identifier)["createdAt"]) for identifier in identifiers]
    if not any(instant.replace(tzinfo=timezone.utc).astimezone(zone).date() == current.date()
               for instant in created_instants):
        backup()
    retain_archives(now() - timedelta(days=int(os.getenv("STAUDY_BACKUP_RETENTION_DAYS", 7))))


import base64
import hashlib
import hmac
import os
import re
import uuid
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pymysql
from pymysql.cursors import DictCursor

BASE = Path(__file__).resolve().parent.parent


def now():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def uid():
    return uuid.uuid4().bytes


def uuid_text(value):
    return str(uuid.UUID(bytes=value)) if value is not None else None


def date_text(value):
    return value.isoformat(timespec="microseconds") + "Z" if value is not None else None


def database_settings():
    url = urlsplit(os.getenv("STAUDY_DB_URL", "mysql://127.0.0.1:3306/staudy_dev").removeprefix("jdbc:"))
    if url.scheme != "mysql" or not url.hostname or not url.path.strip("/"):
        raise RuntimeError("STAUDY_DB_URL must name a MySQL database")
    return dict(
        host=url.hostname, port=url.port or 3306, database=unquote(url.path.strip("/")),
        user=os.getenv("STAUDY_DB_USER", unquote(url.username or "staudy_app")),
        password=os.getenv("STAUDY_DB_PASSWORD", unquote(url.password or "")),
    )


class Transaction:
    def __init__(self, cursor):
        self.cursor = cursor

    def run(self, statement, *args):
        return self.cursor.execute(statement, args or None)

    def one(self, statement, *args):
        self.run(statement, *args)
        return self.cursor.fetchone()

    def all(self, statement, *args):
        self.run(statement, *args)
        return self.cursor.fetchall()


@contextmanager
def transaction():
    with pymysql.connect(**database_settings(), cursorclass=DictCursor, charset="utf8mb4",
                         init_command="SET time_zone='+00:00'", connect_timeout=3,
                         read_timeout=20, write_timeout=20, binary_prefix=True) as connection:
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
                yield Transaction(cursor)
            connection.commit()
        except BaseException:
            connection.rollback()
            raise


def migrate():
    scripts = sorted((BASE / "migrations").glob("V*__*.sql"),
                     key=lambda path: int(path.name.split("__", 1)[0][1:]))
    with transaction() as db:
        if not db.one("SELECT GET_LOCK(CONCAT('staudy-migrate-', DATABASE()), 30) acquired")["acquired"]:
            raise RuntimeError("Database migration lock unavailable")
        db.run("""CREATE TABLE IF NOT EXISTS flyway_schema_history (
            installed_rank INT NOT NULL PRIMARY KEY, version VARCHAR(50), description VARCHAR(200) NOT NULL,
            type VARCHAR(20) NOT NULL, script VARCHAR(1000) NOT NULL, checksum INT,
            installed_by VARCHAR(100) NOT NULL, installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            execution_time INT NOT NULL, success BOOLEAN NOT NULL, INDEX flyway_schema_history_s_idx(success)
        ) ENGINE=InnoDB""")
        rows = db.all("SELECT * FROM flyway_schema_history ORDER BY installed_rank")
        if any(not row["success"] or row["type"] != "SQL" for row in rows):
            raise RuntimeError("The database has an unsupported or unsuccessful migration")
        versions = {row["version"]: row for row in rows}
        known = {script.name.split("__", 1)[0][1:] for script in scripts}
        if versions.keys() - known:
            raise RuntimeError("The database schema is newer than this build")
        rank = max((row["installed_rank"] for row in rows), default=0)
        for script in scripts:
            version, slug = script.stem[1:].split("__", 1)
            sql = script.read_text(encoding="utf-8-sig")
            checksum = zlib.crc32("".join(sql.splitlines()).encode("utf-8"))
            if checksum >= 2**31:
                checksum -= 2**32
            previous = versions.get(version)
            if previous:
                if previous["checksum"] != checksum or previous["script"] != script.name:
                    raise RuntimeError(f"Migration V{version} differs from the database history")
                continue
            if any(int(v) > int(version) for v in versions):
                raise RuntimeError(f"Missing earlier migration V{version}")
            rank += 1
            db.run("""INSERT INTO flyway_schema_history
                (installed_rank,version,description,type,script,checksum,installed_by,execution_time,success)
                VALUES (%s,%s,%s,'SQL',%s,%s,%s,0,0)""",
                rank, version, slug.replace("_", " "), script.name, checksum, database_settings()["user"])
            db.cursor.connection.commit()
            started = now()
            for statement in sql.split(";"):
                if statement.strip():
                    db.run(statement)
            db.run("UPDATE flyway_schema_history SET success=1,execution_time=%s WHERE installed_rank=%s",
                   int((now() - started).total_seconds() * 1000), rank)
            db.cursor.connection.commit()


def secret(name):
    try:
        value = base64.b64decode(os.environ[name], validate=True)
        if len(value) == 32:
            return value
    except (KeyError, ValueError):
        pass
    raise RuntimeError(f"{name} must contain a Base64-encoded 32-byte key")


def fingerprint(operation, *fields):
    mac = hmac.new(secret("STAUDY_FINGERPRINT_KEY"), operation.encode(), hashlib.sha256)
    for field in fields:
        value = field.encode()
        mac.update(len(value).to_bytes(4, "big"))
        mac.update(value)
    return mac.digest()


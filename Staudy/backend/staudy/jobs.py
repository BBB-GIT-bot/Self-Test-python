import logging
import threading
from concurrent.futures import ThreadPoolExecutor

from .db import date_text, now, uid, uuid_text
from .models import failure

logger = logging.getLogger(__name__)


class Tasks:
    def __init__(self, workers, limit):
        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="staudy-model")
        self.available = threading.BoundedSemaphore(workers + limit)

    def reserve(self):
        return self.available.acquire(blocking=False)

    def release(self):
        self.available.release()

    def submit(self, task, *args):
        def run():
            try:
                task(*args)
            except Exception as exc:
                logger.error("Model task failed internally (%s)", type(exc).__name__)
            finally:
                self.release()
        self.pool.submit(run)

    def close(self):
        self.pool.shutdown(wait=True, cancel_futures=True)


def create(db, owner, kind, target, test=None, number=0):
    job = uid()
    db.run("""INSERT INTO jobs(id,owner_id,kind,target_id,test_id,attempt_no)
        VALUES(%s,%s,%s,%s,%s,%s)""", job, owner, kind, target, test, number)
    return job


def update(db, job, status, error=None, retry_at=None):
    db.run("UPDATE jobs SET status=%s,error_code=%s,updated_at=%s,retry_at=%s WHERE id=%s",
           status, error, now(), retry_at, job)


def view(row):
    return dict(id=uuid_text(row["id"]), kind=row["kind"], status=row["status"],
                targetId=uuid_text(row["target_id"]), failure=failure(row["error_code"]),
                updatedAt=date_text(row["updated_at"]))


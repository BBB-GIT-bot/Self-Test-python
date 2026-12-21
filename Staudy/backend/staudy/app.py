import logging
import os
import threading
from contextlib import asynccontextmanager
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from . import accounts, generation, grading, history, jobs, models, operations, question_details, review, rounds
from . import scheduled_review, uploads
from .api import Problem, invalid, missing, problem_response
from .db import migrate, now, transaction

logger = logging.getLogger(__name__)


def recover_background_work():
    with transaction() as db:
        db.run("""UPDATE rounds r JOIN jobs j ON j.target_id=r.id AND j.test_id=r.test_id
            JOIN users u ON u.id=j.owner_id
            SET r.state='FAILED',r.progress_version=r.progress_version+1,j.status='FAILED',
                j.error_code='MODEL_TASK_INTERRUPTED',j.updated_at=%s
            WHERE u.deleted_at IS NULL AND r.state='GENERATING' AND j.kind='ROUND_GENERATION'
                AND j.status IN ('WAITING','RUNNING')""", now())
        db.run("""UPDATE attempts a JOIN rounds r ON r.id=a.round_id JOIN jobs j ON j.id=a.grading_job_id
            JOIN users u ON u.id=j.owner_id
            SET a.status='GRADING_FAILED',a.grading_failure_code='MODEL_TASK_INTERRUPTED',
                r.progress_version=r.progress_version+1,j.status='FAILED',j.error_code='MODEL_TASK_INTERRUPTED',j.updated_at=%s
            WHERE u.deleted_at IS NULL AND a.status='GRADING' AND r.state='GRADING'
                AND j.status IN ('WAITING','RUNNING')""", now())
        db.run("""UPDATE chat_turns c JOIN jobs j ON j.id=c.current_job_id AND j.kind='FOLLOW_UP' AND j.target_id=c.id
            JOIN users u ON u.id=j.owner_id
            SET c.status='FAILED',c.error_code='MODEL_TASK_INTERRUPTED',c.reply_seq=1,j.error_code='MODEL_TASK_INTERRUPTED',
                j.updated_at=%s,j.status='FAILED' WHERE u.deleted_at IS NULL AND c.status IN ('WAITING','RUNNING')""", now())
        db.run("""UPDATE jobs j JOIN users u ON u.id=j.owner_id SET j.status='WAITING' WHERE j.status='RUNNING'
            AND (j.kind IN ('UPLOAD_BATCH_CLEANUP','TEST_DELETE') OR (j.kind='FILE_PARSE' AND u.deleted_at IS NULL))""")


def pending_storage_jobs():
    operations.retry_journal()
    uploads.recover_transfers()
    uploads.expire_drafts()
    handlers = dict(FILE_PARSE=uploads.process_parse,
                    UPLOAD_BATCH_CLEANUP=uploads.process_batch_cleanup, TEST_DELETE=operations.cleanup_delete)
    # One storage worker runs jobs serially. A parse still marked RUNNING
    # between polls could not persist its outcome and can be reclaimed.
    with transaction() as db:
        pending = db.all("""SELECT j.* FROM jobs j JOIN users u ON u.id=j.owner_id
            WHERE (j.kind IN ('UPLOAD_BATCH_CLEANUP','TEST_DELETE') OR (j.kind='FILE_PARSE' AND u.deleted_at IS NULL))
            AND (j.status='WAITING' OR (j.status='FAILED' AND j.retry_at<=%s)
                 OR (j.kind='FILE_PARSE' AND j.status='RUNNING'))
            ORDER BY j.updated_at,j.id LIMIT 16""", now())
    for job in pending:
        handlers[job["kind"]](job)


def run_periodically(stop, handler, interval):
    while not stop.is_set():
        try:
            handler()
        except Exception as exc:
            logger.error("Background operation %s failed (%s)", handler.__name__, type(exc).__name__)
        stop.wait(interval)


def create_app(transport=models.complete, *, followup_transport=None):
    @asynccontextmanager
    async def lifespan(app):
        with operations.instance():
            migrate()
            accounts.bootstrap()
            recover_background_work()
            app.state.sessions = accounts.Sessions()
            app.state.limits = accounts.LoginLimits()
            app.state.generation = jobs.Tasks(2, 8)
            app.state.grading = jobs.Tasks(int(os.getenv("STAUDY_GRADING_WORKERS", 2)),
                                           int(os.getenv("STAUDY_GRADING_WAITING_LIMIT", 8)))
            app.state.followup = jobs.Tasks(2, 8)
            app.state.followup_streams = {}
            stop = threading.Event()
            functions = (
                (pending_storage_jobs, max(.05, int(os.getenv("STAUDY_UPLOAD_POLL_MS", 1000)) / 1000)),
                (rounds.settle_deadlines, max(.05, int(os.getenv("STAUDY_ROUND_DEADLINE_POLL_MS", 1000)) / 1000)),
                (operations.schedule_backup, 60),
            )
            background = [threading.Thread(target=run_periodically, name=handler.__name__,
                                           args=(stop, handler, interval), daemon=True)
                          for handler, interval in functions]
            for thread in background:
                thread.start()
            try:
                yield
            finally:
                stop.set()
                for thread in background:
                    thread.join()
                for pool in (app.state.generation, app.state.grading, app.state.followup):
                    pool.close()

    app = FastAPI(title="Staudy API", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.complete = transport
    if followup_transport is not None:
        app.state.followup_transport = followup_transport
    elif transport is models.complete:
        app.state.followup_transport = models.stream_reply
    else:
        # Existing application fixtures can keep supplying complete replies.
        app.state.followup_transport = lambda *args: review.legacy_reply(app.state.complete, *args)

    @app.middleware("http")
    async def request_context(request: Request, call_next):
        request.state.request_id = str(uuid4())
        length = request.headers.get("content-length")
        try:
            if request.method in ("POST", "PUT", "DELETE", "PATCH") and request.url.path.startswith("/api/"):
                path = request.url.path
                accounts.check_write(request, require_user=path.startswith("/api/v1/") and path not in (
                    "/api/v1/auth/register", "/api/v1/auth/login"))
                if length and length.isdecimal():
                    multipart = request.headers.get("content-type", "").startswith("multipart/form-data")
                    limit = uploads.file_max() + 65536 if multipart else 128 * 1024
                    if int(length) > limit:
                        raise Problem(413, "FILE_TOO_LARGE", "请求内容超过容量上限。",
                                      "file" if multipart else None,
                                      {"maxFileBytes": uploads.file_max()} if multipart else None)
            response = await call_next(request)
        except Problem as exc:
            response = problem_response(request, exc)
        except Exception as exc:
            logger.error("Request %s failed (%s)", request.state.request_id, type(exc).__name__)
            response = problem_response(request, Problem(500, "INTERNAL_ERROR", "服务暂不可用，请重试。"))
        response.headers["X-Request-Id"] = request.state.request_id
        return response

    @app.exception_handler(Problem)
    async def domain_error(request, error):
        response = problem_response(request, error)
        if error.data.get("details") and error.data["details"].get("retryAfter"):
            response.headers["Retry-After"] = str(error.data["details"]["retryAfter"])
        return response

    @app.exception_handler(RequestValidationError)
    async def request_error(request, error):
        location = error.errors()[0].get("loc", ())
        return problem_response(request, invalid(str(location[-1]) if len(location) > 1 and isinstance(location[-1], str) else None))

    @app.exception_handler(HTTPException)
    async def http_error(request, error):
        problem = missing() if error.status_code == 404 else Problem(error.status_code, "VALIDATION_ERROR", "请求无效。")
        return problem_response(request, problem)

    @app.get("/api/health")
    def health():
        try:
            with transaction() as db:
                db.one("SELECT 1")
        except Exception:
            return JSONResponse({"status": "DOWN"}, 503, {"Cache-Control": "no-store"})
        return JSONResponse({"status": "UP"}, headers={"Cache-Control": "no-store"})

    for module in (accounts, models, uploads, rounds, generation, grading, review, question_details, history,
                   scheduled_review, operations):
        app.include_router(module.router, prefix="/api/v1")
    return app


app = create_app()


import asyncio
import json
from threading import Lock
from time import monotonic

from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from . import models
from .accounts import actor
from .api import Problem, missing
from .db import transaction, uuid_text

ACTIVE = ("WAITING", "RUNNING")


class ReplyBuffer:
    """Transient fragments belong to one generation attempt."""

    def __init__(self):
        self._lock = Lock()
        self._parts = []

    def append(self, part):
        with self._lock:
            self._parts.append(part)

    def snapshot(self):
        with self._lock:
            return len(self._parts), "".join(self._parts)

    def next_part(self, seq):
        with self._lock:
            return self._parts[seq] if seq < len(self._parts) else None


def safe_fragments(parts, credential):
    pending = ""
    length = 0
    # Hold only a potential partial credential across fragment boundaries.
    for part in parts:
        if not isinstance(part, str):
            raise models.ModelError("MODEL_REPLY_INVALID")
        length += len(part)
        if length > 8000:
            raise models.ModelError("MODEL_REPLY_INVALID")
        pending += part
        if credential in pending:
            raise models.ModelError("MODEL_REPLY_INVALID")
        held = min(len(credential) - 1, len(pending))
        while held and not credential.startswith(pending[-held:]):
            held -= 1
        output = pending[:-held] if held else pending
        pending = pending[-held:] if held else ""
        if output:
            yield output
    if pending:
        yield pending


def stream_state(request, test_id, wrong_id, turn_id, job_id):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        row = db.one("""SELECT c.status,c.error_code,c.reply_seq FROM chat_turns c
            JOIN wrong_questions w ON w.id=c.wrong_question_id JOIN tests t ON t.id=w.test_id
            JOIN jobs j ON j.id=c.current_job_id AND j.kind='FOLLOW_UP' AND j.target_id=c.id
            WHERE t.id=%s AND t.user_id=%s AND t.state='ACTIVE' AND w.id=%s AND c.id=%s
                AND j.id=%s AND j.owner_id=t.user_id AND j.test_id=t.id""",
                     test_id, owner, wrong_id, turn_id, job_id)
        if not row:
            raise missing()
        return row


def reply_events(request, test_id, wrong_id, turn_id, job_id):
    ids = dict(jobId=uuid_text(job_id), turnId=uuid_text(turn_id))
    buffer = request.app.state.followup_streams.get(job_id)
    args = (request, test_id, wrong_id, turn_id, job_id)
    stream_state(*args)  # Return ordinary JSON for access errors before opening the stream.

    def frame(event, seq, **data):
        payload = json.dumps(dict(ids, seq=seq, **data), ensure_ascii=False, separators=(",", ":"))
        return f"event: {event}\nid: {seq}\ndata: {payload}\n\n"

    async def events():
        try:
            row = await run_in_threadpool(stream_state, *args)
            state = row["status"]
            seq, text = buffer.snapshot() if buffer and state in ACTIVE else (row["reply_seq"], "")
            yield frame("snapshot", seq, status=state, text=text, failure=models.failure(row["error_code"]))
            if state not in ACTIVE:
                return
            heartbeat = monotonic() + 10
            while True:
                row = await run_in_threadpool(stream_state, *args)
                state = row["status"]
                part = buffer.next_part(seq) if buffer else None
                if part is not None:
                    seq += 1
                    yield frame("delta", seq, text=part)
                elif state == "FAILED":
                    yield frame("error", row["reply_seq"], failure=models.failure(row["error_code"]))
                    return
                elif state == "SUCCEEDED":
                    yield frame("done", row["reply_seq"])
                    return
                else:
                    if monotonic() >= heartbeat:
                        yield ": keep-alive\n\n"
                        heartbeat = monotonic() + 10
                    await asyncio.sleep(.2)
        except Problem:
            # A tab or resource that has lost access must receive no further data.
            return

    return StreamingResponse(events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

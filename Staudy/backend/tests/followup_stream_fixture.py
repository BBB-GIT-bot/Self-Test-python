"""Exercise the production provider adapter with controlled SSE fragments."""

import json
import os
import re
from contextlib import contextmanager
from pathlib import Path
from time import monotonic, sleep, time
from unittest.mock import patch

import httpx

from staudy import models
from tab_sessions_fixture import serve

FIRST = "第一段中文，先核对条件。\n\n"
LAST = "第二段。\n\n```sql\nSELECT 1;\n```\n\n<b>按纯文本显示</b>"


def event(delta, reason=None):
    body = json.dumps({"choices": [{"delta": delta, "finish_reason": reason}]}, ensure_ascii=False)
    return f"data: {body}\r\n\r\n".encode()


class Fragments(httpx.SyncByteStream):
    def __init__(self, turn, credential, gates):
        self.turn, self.credential, self.gates = turn, credential, gates

    def __iter__(self):
        match = re.search(r"\[stream:([a-z0-9]+):(ok|fail|blank|truncated|secret)\]", self.turn["content"])
        if not match:
            yield event({"content": FIRST + LAST})
        else:
            name, mode = match.groups()
            first = event({"reasoning_content": "思考内容不得显示", "content": FIRST})
            if mode != "blank":
                for byte in first:
                    yield bytes([byte])
            directory = self.gates / name
            directory.mkdir(exist_ok=True)
            (directory / "first").write_text(str(time()), encoding="ascii")
            limit = monotonic() + 30
            while not (directory / "release").is_file():
                if monotonic() >= limit:
                    raise httpx.ReadTimeout("Controlled gate time expired")
                sleep(.02)
            if mode == "fail":
                # A single release permits retrying the original user message.
                retried = directory / "retried"
                if not retried.is_file():
                    retried.touch()
                    return
            if mode == "truncated":
                yield event({"content": LAST}, "length")
                return
            if mode == "secret":
                yield event({"content": self.credential[:6]})
                yield event({"content": self.credential[6:]})
            elif mode != "blank":
                yield event({"content": LAST})
        yield event({}, "stop")
        yield b"data: [DONE]\r\n\r\n"


@contextmanager
def stream(method, url, *, headers, json, timeout, follow_redirects):
    assert method == "POST" and url in models.ENDPOINTS.values() and not follow_redirects
    assert json["stream"] is True and "response_format" not in json
    credential = headers["Authorization"].removeprefix("Bearer ")
    assert credential in ("browser-fixture-model-key", "synthetic-credential-for-model-test")
    turn = decode_turn(json)
    yield httpx.Response(200, headers={"content-type": "text/event-stream"},
                         stream=Fragments(turn, credential, Path(os.environ["STAUDY_TEST_STREAM_GATES"])))


def decode_turn(request):
    return json.loads(request["messages"][-1]["content"])


if __name__ == "__main__":
    with patch.object(models.httpx, "stream", stream):
        serve(followup_transport=models.stream_reply)

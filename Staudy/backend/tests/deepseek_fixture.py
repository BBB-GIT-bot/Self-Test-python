"""Provide controlled Chat Completions responses without contacting a model service."""

import json
import logging
import os
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import httpx

from staudy import models
from test_application import model_stub


@contextmanager
def completion_stream(method, url, *, headers, json: dict, timeout, follow_redirects):
    assert method == "POST" and url in models.ENDPOINTS.values() and not follow_redirects
    selection = ("DEEPSEEK" if url == models.ENDPOINTS["DEEPSEEK"] else "OPENAI", json["model"])
    provider, model = selection
    credential = headers["Authorization"].removeprefix("Bearer ")
    assert credential.startswith("synthetic-")
    system = json["messages"][0]["content"] if len(json["messages"]) > 1 else ""
    user = json["messages"][-1]["content"]
    probe = system.startswith(models.QUESTION_PROBE_PREFIX)
    if provider == "DEEPSEEK" and (probe or system.startswith(models.QUESTION_PROMPT_PREFIX)):
        assert json["response_format"] == {"type": "json_object"}
        assert json["thinking"] == {"type": "disabled"}
        assert json["max_tokens"] == (2048 if probe else 8192)
        output = _controlled_output(selection, credential, system, user, probe)
    else:
        assert "thinking" not in json
        output = model_stub(selection, credential, system, user)
    if isinstance(output, httpx.Response):
        yield output
        return
    finish, content = output if isinstance(output, tuple) else ("stop", _encode(output))
    yield httpx.Response(200, headers={"X-Request-Id": "synthetic-upstream-id"}, json={
        "model": model, "choices": [{"finish_reason": finish, "message": {
            "role": "assistant", "content": content, "reasoning_content": "synthetic reasoning to ignore",
        }}],
    })


def _encode(output):
    return json.dumps(output, ensure_ascii=False)


def _controlled_output(selection, credential, system, user, probe):
    _, model = selection
    if probe:
        payload = json.loads(user)
        assert payload["difficulty"] == "COURSE_EXAM"
        assert [payload[field] for field in ("neededSingle", "neededMultiple", "neededSubjective")] == [1, 1, 1]
        assert {chunk["id"] for chunk in payload["chunks"]} == {"synthetic-index", "synthetic-transaction"}
    if credential.endswith("-auth"):
        return httpx.Response(401)
    if model == "fixture-timeout":
        raise httpx.ReadTimeout("synthetic timeout")
    if model == "fixture-network":
        raise httpx.ConnectError("synthetic network failure")
    statuses = {"fixture-permission": 403, "fixture-balance": 402, "fixture-throttle": 429, "fixture-missing": 404}
    status = statuses.get(model)
    if status:
        return httpx.Response(status)
    if model == "fixture-format":
        return httpx.Response(400, json={"error": {"param": "response_format"}})
    result = model_stub(selection, credential, system, user)
    control = os.environ.get("STAUDY_TEST_DEEPSEEK_CONTROL_FILE")
    break_generation = (credential.endswith("-capability") and control and Path(control).is_file())
    if model == "fixture-echo" or credential.endswith("-unsupported") or break_generation:
        return {"status": "OK"}
    if model == "fixture-empty":
        return "stop", " "
    if model == "fixture-non-json":
        return "stop", "plain synthetic text"
    if model == "fixture-truncated":
        return "length", _encode(result)
    if model == "fixture-partial" or (not probe and credential.endswith("-insufficient")):
        result["questions"].pop()
    if model == "fixture-wrong-kind":
        result["questions"][2] = dict(result["questions"][0], stem="A distinct single stem")
    if model == "fixture-bad-source":
        result["questions"][0]["sourceIds"] = ["outside-fixture"]
    if model == "fixture-duplicate":
        result["questions"][1]["stem"] = result["questions"][0]["stem"]
    if model == "fixture-invalid-subjective":
        result["questions"][2]["requiredPoints"] = []
    return result


if __name__ == "__main__":
    from tab_sessions_fixture import serve

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    with patch.object(models.httpx, "stream", completion_stream):
        serve(models.complete)

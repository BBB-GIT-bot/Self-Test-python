import json
import logging
import re
from contextvars import ContextVar
from hashlib import sha256
from time import monotonic

import httpx
from fastapi import APIRouter, Request

from .accounts import actor
from .api import Problem, conflict, invalid, result, text
from .db import date_text, now, transaction

router = APIRouter()
logger = logging.getLogger(__name__)
generation_trace: ContextVar[str | None] = ContextVar("generation_trace", default=None)
QUESTION_PROMPT_PREFIX = "Generate a structured JSON question set.\n"
QUESTION_PROBE_PREFIX = "This is a short generation capability check using only synthetic material.\n"
VERSION = "optimization-1"
ENDPOINTS = {"OPENAI": "https://api.openai.com/v1/chat/completions",
             "DEEPSEEK": "https://api.deepseek.com/chat/completions"}
MESSAGES = {
    "MODEL_CONFIG_REQUIRED": "请先配置模型及 API Key。",
    "MODEL_CONSENT_REQUIRED": "请先确认该服务商的资料授权。",
    "MODEL_AUTH_FAILED": "模型服务商未通过认证，请检查 API Key。",
    "MODEL_PERMISSION_DENIED": "当前 API Key 无权调用该模型。",
    "MODEL_NOT_AVAILABLE": "模型不可用，请检查模型名称和服务权限。",
    "MODEL_PROVIDER_RATE_LIMITED": "模型服务限流或额度不足，请稍后再试。",
    "MODEL_FORMAT_UNSUPPORTED": "模型不支持所需的 JSON 格式。",
    "MODEL_GENERATION_UNSUPPORTED": "连接失败 · 出题验证未通过",
    "MODEL_UNREACHABLE": "模型服务暂不可达。",
    "MODEL_TIMEOUT": "模型调用超时，请重试。",
    "MODEL_TASK_INTERRUPTED": "上次模型任务已中断，请重试。",
    "MODEL_REPLY_INVALID": "模型没有返回有效的追问回复。",
    "MODEL_GRADING_INVALID": "模型没有返回有效的判分结果。",
    "QUESTION_SET_INCOMPLETE": "模型未生成符合要求的完整题组，请重试。",
    "TASK_QUEUE_FULL": "等待任务较多，请稍后再试。",
    "NO_EXTRACTABLE_TEXT": "未找到可提取文本，请更换资料。",
    "FILE_PARSE_FAILED": "无法解析该资料。请重试，或重新选择可正常打开的文件。",
    "FILE_TOO_COMPLEX": "资料内容超出解析范围，请拆分后重新上传。",
    "FILE_REGISTER_FAILED": "原文件已保存，资料登记未完成。请重试登记。",
    "FILE_REUPLOAD_REQUIRED": "原文件不完整，请重新上传。",
    "UPLOAD_BATCH_CLEANUP_FAILED": "草稿清理失败，将自动重试。",
    "TEST_CLEANUP_FAILED": "测试清理失败，将自动重试。",
}


def failure(code):
    if not code:
        return None
    message = ("当前模型未能生成符合要求的题组。"
               if code == "MODEL_GENERATION_UNSUPPORTED" else MESSAGES.get(code, "处理失败，请重试。"))
    return dict(code=code, message=message, retryable=code not in {"NO_EXTRACTABLE_TEXT", "FILE_TOO_COMPLEX"})


def provider(value):
    if value not in ENDPOINTS:
        raise invalid("provider", "请选择受支持的模型服务商。")
    return value


def model_selection(body):
    if not isinstance(body, dict):
        raise conflict("MODEL_CONFIG_REQUIRED", MESSAGES["MODEL_CONFIG_REQUIRED"])
    name = body.get("provider")
    if not isinstance(name, str):
        raise conflict("MODEL_CONFIG_REQUIRED", MESSAGES["MODEL_CONFIG_REQUIRED"])
    model = text(body.get("model"), "model", 200)
    if any(char.isspace() or ord(char) < 32 or 127 <= ord(char) <= 159 for char in model):
        raise invalid("model")
    return provider(name), model


def api_key(request):
    value = request.headers.get("X-Model-Api-Key", "").strip()
    if not value:
        raise conflict("MODEL_CONFIG_REQUIRED", MESSAGES["MODEL_CONFIG_REQUIRED"])
    if not re.fullmatch(r"[\x21-\x7e]{1,4096}", value):
        raise invalid("apiKey")
    return value


def consent(db, owner, name):
    row = db.one("SELECT accepted_at FROM provider_consents WHERE user_id=%s AND provider=%s AND consent_version=%s",
                 owner, name, VERSION)
    return dict(provider=name, consentVersion=VERSION, accepted=bool(row),
                acceptedAt=date_text(row["accepted_at"]) if row else None)


def authorized(db, owner, body, request):
    selection = model_selection(body)
    credential = api_key(request)
    if credential in selection[1]:
        raise invalid("model")
    if not consent(db, owner, selection[0])["accepted"]:
        raise conflict("MODEL_CONSENT_REQUIRED", MESSAGES["MODEL_CONSENT_REQUIRED"],
                       {"provider": selection[0], "consentVersion": VERSION})
    return selection, credential


class ModelError(Exception):
    def __init__(self, code):
        self.code = code


def http_error_code(status):
    return {401: "MODEL_AUTH_FAILED", 403: "MODEL_PERMISSION_DENIED",
            400: "MODEL_NOT_AVAILABLE", 422: "MODEL_NOT_AVAILABLE", 404: "MODEL_NOT_AVAILABLE",
            402: "MODEL_PROVIDER_RATE_LIMITED", 429: "MODEL_PROVIDER_RATE_LIMITED",
            408: "MODEL_TIMEOUT", 504: "MODEL_TIMEOUT"}.get(status, "MODEL_UNREACHABLE")


def upstream_events(response):
    pending = b""
    data = []
    size = 0
    start = monotonic()
    for block in response.iter_bytes():
        size += len(block)
        if size > 512 * 1024:
            raise ModelError("MODEL_REPLY_INVALID")
        if monotonic() - start > 120:
            raise ModelError("MODEL_TIMEOUT")
        lines = (pending + block).split(b"\n")
        pending = lines.pop()
        for line in lines:
            line = line.removesuffix(b"\r")
            if line.startswith(b"data:"):
                data.append(line[5:].removeprefix(b" "))
            elif not line and data:
                yield b"\n".join(data)
                data.clear()


def stream_reply(selection, credential, system, content):
    name, model = selection
    token_field = "max_completion_tokens" if name == "OPENAI" else "max_tokens"
    body = {"model": model, token_field: 8192, "stream": True,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}]}
    if name == "DEEPSEEK":
        body["thinking"] = {"type": "disabled"}
    stopped = False
    try:
        with httpx.stream("POST", ENDPOINTS[name], headers={"Authorization": f"Bearer {credential}"},
                          json=body, timeout=httpx.Timeout(30, connect=5), follow_redirects=False) as response:
            if not 200 <= response.status_code < 300:
                raise ModelError(http_error_code(response.status_code))
            if not response.headers.get("content-type", "").lower().startswith("text/event-stream"):
                raise ModelError("MODEL_REPLY_INVALID")
            for data in upstream_events(response):
                if data == b"[DONE]":
                    if stopped:
                        return
                    break
                payload = json.loads(data)
                choices = payload["choices"]
                if choices == []:
                    continue
                choice = choices[0]
                reason = choice.get("finish_reason")
                if reason not in (None, "stop"):
                    raise ModelError("MODEL_REPLY_INVALID")
                text = choice["delta"].get("content")
                if text is not None:
                    if stopped or not isinstance(text, str):
                        raise ModelError("MODEL_REPLY_INVALID")
                    if text:
                        yield text
                stopped = stopped or reason == "stop"
    except httpx.TimeoutException:
        raise ModelError("MODEL_TIMEOUT") from None
    except httpx.HTTPError:
        raise ModelError("MODEL_UNREACHABLE") from None
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        raise ModelError("MODEL_REPLY_INVALID") from None
    raise ModelError("MODEL_REPLY_INVALID")


def log_deepseek_completion(body, payload, request_id, status, credential):
    trace = generation_trace.get()
    if trace is None:
        return

    def safe_model(value):
        return (value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_./:-]{1,100}", value)
                and credential not in value else "unavailable")

    choices = payload.get("choices") if isinstance(payload, dict) else None
    choice = choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], dict) else {}
    finish = choice.get("finish_reason")
    if finish not in ("stop", "length", "content_filter", "tool_calls", "insufficient_system_resource"):
        finish = "unavailable"
    if not request_id and isinstance(payload, dict):
        request_id = payload.get("id")
    digest = (sha256(request_id[:256].encode("utf-8", errors="replace")).hexdigest()[:16]
              if isinstance(request_id, str) and request_id else "unavailable")
    logger.info("DeepSeek completion trace=%s requested=%s model=%s thinking=%s format=%s max_tokens=%s "
                "status=%s finish=%s upstream_id_hash=%s",
                trace, safe_model(body["model"]), safe_model(payload.get("model") if isinstance(payload, dict) else None),
                body["thinking"]["type"], body["response_format"]["type"], body["max_tokens"], status, finish, digest)


def complete(selection, credential, system, content):
    name, model = selection
    probe = not system
    question_probe = name == "DEEPSEEK" and system.startswith(QUESTION_PROBE_PREFIX)
    question_generation = name == "DEEPSEEK" and (question_probe or system.startswith(QUESTION_PROMPT_PREFIX))
    quick = probe or question_probe
    read_timeout = 18 if question_probe else 10 if probe else 90
    quick_deadline = 23 if question_probe else 14
    token_field = "max_completion_tokens" if name == "OPENAI" else "max_tokens"
    messages = [{"role": "system", "content": system}] if not probe else []
    messages.append({"role": "user", "content": content})
    body = {"model": model, token_field: 512 if probe else 2048 if question_probe else 8192,
            "response_format": {"type": "json_object"}, "messages": messages}
    if question_generation:
        body["thinking"] = {"type": "disabled"}
    started = monotonic()
    try:
        with httpx.stream("POST", ENDPOINTS[name], headers={"Authorization": f"Bearer {credential}"},
                          json=body, timeout=httpx.Timeout(read_timeout, connect=5),
                          follow_redirects=False) as response:
            status = response.status_code
            upstream_id = response.headers.get("x-request-id")
            data = bytearray()
            if 200 <= status < 300 or status in (400, 422):
                for segment in response.iter_bytes():
                    if quick and monotonic() - started > quick_deadline:
                        raise ModelError("MODEL_TIMEOUT")
                    data.extend(segment)
                    if len(data) > 512 * 1024:
                        raise ModelError("MODEL_FORMAT_UNSUPPORTED")
    except httpx.TimeoutException:
        if question_generation:
            log_deepseek_completion(body, None, None, "timeout", credential)
        raise ModelError("MODEL_TIMEOUT") from None
    except httpx.HTTPError:
        if question_generation:
            log_deepseek_completion(body, None, None, "unreachable", credential)
        raise ModelError("MODEL_UNREACHABLE") from None
    payload = None
    try:
        payload = json.loads(data)
    except (ValueError, UnicodeError):
        pass
    if question_generation:
        log_deepseek_completion(body, payload, upstream_id, status, credential)
    if not 200 <= status < 300:
        error = payload.get("error", {}) if isinstance(payload, dict) else {}
        if status in (400, 422) and isinstance(error, dict) and (
                error.get("param") == "response_format" or error.get("code") == "unsupported_response_format"):
            raise ModelError("MODEL_FORMAT_UNSUPPORTED")
        raise ModelError(http_error_code(status))
    try:
        choice = payload["choices"][0]
        message = choice["message"]
        if question_generation:
            if choice.get("finish_reason") == "insufficient_system_resource":
                raise ModelError("MODEL_UNREACHABLE")
            if choice.get("finish_reason") != "stop" or message.get("role") != "assistant":
                return None
        if probe and message["role"] != "assistant":
            raise ModelError("MODEL_UNREACHABLE")
        return json.loads(message["content"])
    except (AttributeError, KeyError, IndexError, TypeError, ValueError):
        if probe:
            raise ModelError("MODEL_FORMAT_UNSUPPORTED") from None
        return None


@router.post("/models/probe")
def probe(request: Request, body: dict):
    with transaction() as db:
        actor(request, db, "USER")
    selection, credential = model_selection(body), api_key(request)
    if credential in selection[1]:
        raise invalid("model")
    data = dict(provider=selection[0], model=selection[1], reachable=True)
    token = generation_trace.set(request.state.request_id)
    try:
        if selection[0] == "DEEPSEEK":
            from .generation import validate_question_generation
            validate_question_generation(request.app.state.complete, selection, credential)
            data["generationValidated"] = True
        else:
            response = request.app.state.complete(selection, credential, "", 'Reply only with this JSON object: {"status":"OK"}')
            if not isinstance(response, dict) or response.get("status") != "OK":
                raise ModelError("MODEL_FORMAT_UNSUPPORTED")
    except ModelError as exc:
        raise Problem(504 if exc.code == "MODEL_TIMEOUT" else 502, exc.code, MESSAGES[exc.code]) from None
    finally:
        generation_trace.reset(token)
    return result(request, data)


@router.get("/models/consents/{name}")
def get_consent(name: str, request: Request):
    with transaction() as db:
        owner = actor(request, db, "USER")["id"]
        return result(request, consent(db, owner, provider(name)))


@router.put("/models/consents/{name}")
def save_consent(name: str, request: Request, body: dict):
    name = provider(name)
    if body.get("consentVersion") != VERSION or body.get("accepted") is not True:
        raise invalid("consentVersion", "请确认当前版本的模型授权。")
    with transaction() as db:
        owner = actor(request, db, "USER", lock=True)["id"]
        previous = consent(db, owner, name)
        if previous["accepted"]:
            return result(request, previous)
        db.run("""INSERT INTO provider_consents(user_id,provider,consent_version,accepted_at)
            VALUES(%s,%s,%s,%s) AS incoming ON DUPLICATE KEY UPDATE
            consent_version=incoming.consent_version,accepted_at=incoming.accepted_at""", owner, name, VERSION, now())
        return result(request, consent(db, owner, name))


import re
import uuid

from fastapi import Request
from fastapi.responses import JSONResponse, Response


class Problem(Exception):
    def __init__(self, status, code, message, field=None, details=None):
        self.status = status
        self.data = dict(code=code, message=message, field=field, details=details)


def invalid(field, message="输入无效，请检查后重试。"):
    return Problem(400, "VALIDATION_ERROR", message, field)


def missing():
    return Problem(404, "RESOURCE_NOT_FOUND", "资源不存在或不可访问。")


def forbidden():
    return Problem(403, "FORBIDDEN", "当前账号无权执行此操作。")


def conflict(code="IDEMPOTENCY_CONFLICT", message="该操作已受理，请刷新后重试。", details=None):
    return Problem(409, code, message, details=details)


def ident(value, field=None):
    if isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", value):
        return uuid.UUID(value).bytes
    raise invalid(field, "请求缺少有效的操作或资源标识。")


def key(request):
    return ident(request.headers.get("Idempotency-Key"))


def text(value, field, maximum, minimum=1, strip=True):
    if not isinstance(value, str):
        raise invalid(field)
    value = value.strip() if strip else value
    if not minimum <= len(value) <= maximum or any(0xD800 <= ord(c) <= 0xDFFF for c in value):
        raise invalid(field)
    return value


def page_args(request):
    result = []
    for name, default, maximum in (("page", 1, 2147483647), ("pageSize", 20, 100)):
        try:
            value = int(request.query_params.get(name, default))
        except (ValueError, TypeError):
            raise invalid(name) from None
        if not 1 <= value <= maximum:
            raise invalid(name)
        result.append(value)
    return result


def result(request: Request, data=None, status=200):
    headers = {"Cache-Control": "no-store"}
    if status == 204:
        return Response(status_code=204, headers=headers)
    return JSONResponse({"data": data, "requestId": request.state.request_id}, status, headers)


def problem_response(request, problem):
    return JSONResponse({"error": problem.data, "requestId": request.state.request_id},
                        problem.status, {"Cache-Control": "no-store"})


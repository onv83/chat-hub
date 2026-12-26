"""Thin client for ChatHub's loopback send API.

The port and bearer token are read from the JSON file published by the running
ChatHub process (``send-api.json``). The token is never logged, returned by a
tool, or included in an error message.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

DEFAULT_API_FILE = Path(
    "C:/Users/Lenovo/chat-hub-coordination/DEV-0.6.1-20261217/profile/send-api.json"
)
API_FILE_ENV = "CHATHUB_SEND_API_FILE"
SERVICES = ("mm", "tg", "max", "ydx")

READ_TIMEOUT_S = 10.0
SEND_TIMEOUT_S = 60.0
_TOKEN_RE = re.compile(r"^[A-Za-z0-9]+$")

_ERROR_HINTS = {
    "BAD_REQUEST": "некорректный запрос (проверьте pin_id, text и client_msg_id)",
    "UNAUTHORIZED": "токен отклонён: ChatHub мог быть перезапущен",
    "NOT_ALLOWED": "отправка в этот чат не разрешена политикой ChatHub",
    "NOT_FOUND": "пин не найден среди избранных чатов ChatHub",
    "UNSUPPORTED_SERVICE": "сервис не поддерживается (допустимо: mm, tg, max, ydx)",
    "SEND_FAILED": "ChatHub не смог отправить сообщение",
    "TIMEOUT": "ChatHub не дождался подтверждения отправки",
    "RATE_LIMITED": "превышен лимит отправок ChatHub (30 в минуту)",
}


class ChatHubApiError(RuntimeError):
    """A readable, token-free error safe to show to an MCP client."""


@dataclass(frozen=True)
class Connection:
    base_url: str
    token: str = field(repr=False)


def api_file_path() -> Path:
    """Resolve the send-api.json path from the environment on every call."""
    raw = os.environ.get(API_FILE_ENV, "").strip()
    return Path(raw) if raw else DEFAULT_API_FILE


def load_connection(path: Path | None = None) -> Connection:
    """Read and validate {port, token, pid}; never return file contents in errors."""
    source = path or api_file_path()
    try:
        raw = source.read_text(encoding="utf-8")
    except OSError:
        raise ChatHubApiError(
            f"Файл ChatHub API недоступен: {source}. ChatHub запущен?"
        ) from None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        raise ChatHubApiError(f"Файл ChatHub API повреждён (не JSON): {source}") from None
    if not isinstance(data, dict):
        raise ChatHubApiError(f"Файл ChatHub API имеет неожиданный формат: {source}")

    port = data.get("port")
    token = data.get("token")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ChatHubApiError("В файле ChatHub API некорректный port.")
    if not isinstance(token, str) or not _TOKEN_RE.fullmatch(token.strip()):
        raise ChatHubApiError("В файле ChatHub API отсутствует или некорректен token.")
    return Connection(base_url=f"http://127.0.0.1:{port}", token=token.strip())


def _request(
    method: str,
    path: str,
    *,
    params: dict[str, str] | None = None,
    payload: dict[str, Any] | None = None,
    timeout: float = READ_TIMEOUT_S,
) -> tuple[int, Any]:
    connection = load_connection()
    headers = {
        "Authorization": f"Bearer {connection.token}",
        "Accept": "application/json",
    }
    try:
        # trust_env=False: loopback only, never through a proxy from the environment.
        with httpx.Client(timeout=timeout, headers=headers, trust_env=False) as http:
            response = http.request(
                method,
                f"{connection.base_url}{path}",
                params=params,
                json=payload,
            )
    except httpx.TimeoutException:
        raise ChatHubApiError(
            f"ChatHub API не ответил за {timeout:g} с ({path})."
        ) from None
    except httpx.HTTPError as exc:
        raise ChatHubApiError(
            f"ChatHub API недоступен ({type(exc).__name__}, {path})."
        ) from None
    try:
        data = response.json()
    except ValueError:
        data = None
    return response.status_code, data


def http_error_payload(status_code: int, data: Any) -> dict[str, Any]:
    """Keep the API's ok/error/detail fields and add a readable message."""
    result: dict[str, Any] = dict(data) if isinstance(data, dict) else {}
    result.setdefault("ok", False)
    result["http_status"] = status_code
    code = result.get("error")
    if not isinstance(code, str) or not code:
        code = "HTTP_ERROR"
        result["error"] = code
    hint = _ERROR_HINTS.get(code)
    if hint:
        result["message"] = hint
    elif "message" not in result:
        result["message"] = f"ChatHub API вернул HTTP {status_code}."
    return result


def describe_http_error(status_code: int, data: Any) -> str:
    info = http_error_payload(status_code, data)
    text = f"HTTP {status_code}: {info.get('error', 'HTTP_ERROR')}"
    if info.get("message"):
        text += f" — {info['message']}"
    if info.get("detail"):
        text += f" (detail={info['detail']})"
    return text


def health() -> dict[str, Any]:
    """GET /api/health; on an HTTP error return the API error fields as-is."""
    status_code, data = _request("GET", "/api/health")
    if 200 <= status_code < 300 and isinstance(data, dict):
        return data
    return http_error_payload(status_code, data)


def list_chats(service: str | None = None) -> list[dict[str, Any]]:
    """GET /api/chats and return [{pinId, service, title}] for pinned chats."""
    params: dict[str, str] | None = None
    if isinstance(service, str) and service.strip():
        params = {"service": service.strip()}
    status_code, data = _request("GET", "/api/chats", params=params)
    if not 200 <= status_code < 300:
        raise ChatHubApiError(describe_http_error(status_code, data))
    if not isinstance(data, dict) or not isinstance(data.get("chats"), list):
        raise ChatHubApiError("ChatHub API вернул неожиданный ответ /api/chats.")

    chats: list[dict[str, Any]] = []
    for item in data["chats"]:
        if not isinstance(item, dict):
            raise ChatHubApiError("ChatHub API вернул некорректный элемент /api/chats.")
        pin_id = item.get("pinId")
        item_service = item.get("service")
        title = item.get("title", "")
        if not isinstance(pin_id, str) or not isinstance(item_service, str):
            raise ChatHubApiError("ChatHub API вернул некорректный элемент /api/chats.")
        chats.append(
            {
                "pinId": pin_id,
                "service": item_service,
                "title": title if isinstance(title, str) else "",
            }
        )
    return chats


def send_message(
    pin_id: str,
    text: str,
    *,
    dry_run: bool = False,
    client_msg_id: str | None = None,
) -> dict[str, Any]:
    """POST /api/send; return the API response, adding readable text on HTTP errors."""
    if not isinstance(pin_id, str) or not pin_id.strip():
        raise ChatHubApiError("pin_id обязателен.")
    if not isinstance(text, str) or not text.strip():
        raise ChatHubApiError("text обязателен и не может быть пустым.")
    if client_msg_id is not None and (
        not isinstance(client_msg_id, str) or not client_msg_id
    ):
        raise ChatHubApiError("client_msg_id должен быть непустой строкой.")

    payload: dict[str, Any] = {
        "pinId": pin_id,
        "text": text,
        "dryRun": bool(dry_run),
    }
    if client_msg_id is not None:
        payload["clientMsgId"] = client_msg_id

    status_code, data = _request(
        "POST",
        "/api/send",
        payload=payload,
        timeout=SEND_TIMEOUT_S,
    )
    if 200 <= status_code < 300 and isinstance(data, dict):
        return data
    return http_error_payload(status_code, data)

"""Strict, read-only forwarding for ChatHub-authorized Telemost chats."""

from __future__ import annotations

import base64
import hmac
import json
import secrets
from pathlib import Path
from typing import Any, Protocol

from .policy import ConfigPolicyError, load_policy

# Every exposed tool maps to exactly one upstream read; nothing else is reachable.
_PAGE_TOOLS: dict[str, dict[str, Any]] = {
    "favorite_chat_messages_list": {
        "upstream": "telemost.list_chat_messages",
        "required": ("chat_id",),
        "optional": ("limit",),
    },
    "favorite_thread_messages_list": {
        "upstream": "telemost.list_thread_messages",
        "required": ("chat_id", "thread_id"),
        "optional": ("limit",),
    },
}
_MESSAGE_TOOL = {
    "name": "favorite_chat_message_get",
    "upstream": "telemost.get_chat_message",
    "required": ("chat_id", "message_id"),
}


class GatewayDenied(ValueError):
    """A request is outside the current local authorization policy."""


class Upstream(Protocol):
    async def call(self, name: str, arguments: dict[str, Any]) -> Any: ...


class Gateway:
    def __init__(
        self,
        config_path: Path,
        self_guid: str,
        upstream: Upstream,
        *,
        cursor_secret: bytes | None = None,
    ):
        self._config_path = config_path
        self._self_guid = self_guid
        self._upstream = upstream
        self._cursor_secret = cursor_secret or secrets.token_bytes(32)
        if len(self._cursor_secret) < 32:
            raise ValueError("cursor_secret must be at least 32 bytes")

    async def call(self, tool_name: str, arguments: object) -> Any:
        if tool_name == "favorite_chats_list":
            if not isinstance(arguments, dict) or arguments:
                raise GatewayDenied("arguments are not allowed")
            policy = self._current_policy()
            return {
                "chats": [
                    {"chat_id": chat_id, "title": title}
                    for chat_id, title in policy.favorites
                ],
            }
        if tool_name in _PAGE_TOOLS:
            return await self._page(tool_name, arguments)
        if tool_name == _MESSAGE_TOOL["name"]:
            return await self._message(arguments)
        raise GatewayDenied("tool is not available")

    async def _page(self, tool_name: str, arguments: object) -> dict[str, Any]:
        spec = _PAGE_TOOLS[tool_name]
        request = self._validate_page(tool_name, arguments)
        if "cursor" in request:
            cursor = self._decode_cursor(request["cursor"], tool_name)
            chat_id = cursor["chat_id"]
            extra = cursor["extra"]
            upstream_arguments: dict[str, Any] = {"cursor": cursor["upstream_cursor"]}
        else:
            chat_id = request["chat_id"]
            extra = {key: request[key] for key in spec["optional"] if key in request}
            upstream_arguments = dict(request)

        if not self._current_policy().allows(chat_id):
            raise GatewayDenied("chat is not in current favourites")

        upstream_result: Any = None
        failed = False
        try:
            upstream_result = await self._upstream.call(spec["upstream"], upstream_arguments)
        except Exception:
            # Outside the handler: the chained cause may carry request headers.
            failed = True
        if failed:
            raise GatewayDenied("upstream read is unavailable")
        return self._format_page(upstream_result, tool_name, chat_id, extra)

    async def _message(self, arguments: object) -> dict[str, Any]:
        request = self._validate_message(arguments)
        if not self._current_policy().allows(request["chat_id"]):
            raise GatewayDenied("chat is not in current favourites")
        upstream_result: Any = None
        failed = False
        try:
            upstream_result = await self._upstream.call(_MESSAGE_TOOL["upstream"], request)
        except Exception:
            failed = True
        if failed:
            raise GatewayDenied("upstream read is unavailable")
        if not isinstance(upstream_result, dict) or "error" in upstream_result:
            raise GatewayDenied("upstream read is unavailable")
        chat = upstream_result.get("chat")
        if not isinstance(chat, dict) or chat.get("id") != request["chat_id"]:
            raise GatewayDenied("upstream response is out of scope")
        return upstream_result

    def _current_policy(self):
        try:
            return load_policy(self._config_path, self._self_guid)
        except ConfigPolicyError as exc:
            raise GatewayDenied("current favourites are unavailable") from exc

    def _validate_page(self, tool_name: str, arguments: object) -> dict[str, Any]:
        spec = _PAGE_TOOLS[tool_name]
        if not isinstance(arguments, dict):
            raise GatewayDenied("arguments must be an object")
        if set(arguments) == {"cursor"}:
            cursor = arguments["cursor"]
            if not isinstance(cursor, str) or not cursor or len(cursor) > 8192:
                raise GatewayDenied("cursor is invalid")
            return {"cursor": cursor}

        allowed = set(spec["required"]) | set(spec["optional"])
        if set(arguments) - allowed or not set(spec["required"]) <= set(arguments):
            raise GatewayDenied("arguments are not allowed")
        result: dict[str, Any] = {}
        for key in spec["required"]:
            result[key] = self._identifier(arguments[key], key)
        if "limit" in arguments:
            result["limit"] = self._limit(arguments["limit"])
        return result

    def _validate_message(self, arguments: object) -> dict[str, Any]:
        if not isinstance(arguments, dict) or set(arguments) != set(_MESSAGE_TOOL["required"]):
            raise GatewayDenied("arguments are not allowed")
        return {
            "chat_id": self._identifier(arguments["chat_id"], "chat_id"),
            "message_id": self._identifier(arguments["message_id"], "message_id"),
        }

    @staticmethod
    def _identifier(value: object, field: str) -> Any:
        if field == "chat_id":
            if not isinstance(value, str) or not value:
                raise GatewayDenied("chat_id is invalid")
            return value
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise GatewayDenied(f"{field} is invalid")
        return value

    @staticmethod
    def _limit(value: object) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 50:
            raise GatewayDenied("limit is invalid")
        return value

    def _encode_cursor(self, tool_name: str, chat_id: str, extra: dict[str, Any], upstream_cursor: str) -> str:
        payload = {
            "chat_id": chat_id,
            "extra": extra,
            "tool": tool_name,
            "upstream_cursor": upstream_cursor,
            "version": 1,
        }
        body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        signature = hmac.digest(self._cursor_secret, body, "sha256")
        return base64.urlsafe_b64encode(signature + body).decode("ascii").rstrip("=")

    def _decode_cursor(self, encoded: str, tool_name: str) -> dict[str, Any]:
        try:
            padded = encoded + "=" * (-len(encoded) % 4)
            raw = base64.urlsafe_b64decode(padded.encode("ascii"))
            signature, body = raw[:32], raw[32:]
            expected = hmac.digest(self._cursor_secret, body, "sha256")
            if not body or not hmac.compare_digest(signature, expected):
                raise ValueError("bad signature")
            payload = json.loads(body.decode("utf-8"))
        except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise GatewayDenied("cursor is invalid") from exc

        if not isinstance(payload, dict):
            raise GatewayDenied("cursor is invalid")
        if set(payload) != {"chat_id", "extra", "tool", "upstream_cursor", "version"}:
            raise GatewayDenied("cursor is invalid")
        if payload["version"] != 1 or payload["tool"] != tool_name:
            raise GatewayDenied("cursor is invalid")
        if not isinstance(payload["chat_id"], str) or not payload["chat_id"]:
            raise GatewayDenied("cursor is invalid")
        if not isinstance(payload["upstream_cursor"], str) or not payload["upstream_cursor"]:
            raise GatewayDenied("cursor is invalid")

        allowed_extra = set(_PAGE_TOOLS[tool_name]["optional"])
        extra = payload["extra"]
        if not isinstance(extra, dict) or set(extra) - allowed_extra:
            raise GatewayDenied("cursor is invalid")
        for key, value in extra.items():
            if key == "limit":
                self._limit(value)
            else:
                raise GatewayDenied("cursor is invalid")
        return payload

    def _format_page(
        self,
        upstream_result: Any,
        tool_name: str,
        chat_id: str,
        extra: dict[str, Any],
    ) -> dict[str, Any]:
        if not isinstance(upstream_result, dict) or "error" in upstream_result:
            raise GatewayDenied("upstream read is unavailable")
        items = upstream_result.get("items")
        next_cursor = upstream_result.get("next_cursor")
        if not isinstance(items, list) or (next_cursor is not None and not isinstance(next_cursor, str)):
            raise GatewayDenied("upstream response is invalid")
        for item in items:
            chat = item.get("chat") if isinstance(item, dict) else None
            if not isinstance(chat, dict) or chat.get("id") != chat_id:
                raise GatewayDenied("upstream response is out of scope")
        return {
            "items": items,
            "next_cursor": (
                self._encode_cursor(tool_name, chat_id, extra, next_cursor)
                if next_cursor
                else None
            ),
        }

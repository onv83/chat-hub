"""Authenticated upstream adapter for the official Yandex Telemost MCP."""

from __future__ import annotations

import asyncio
import json
import os
import re
from pathlib import Path
from typing import Any

from mcp import ClientSession
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

from .gateway import Gateway
from .policy import ConfigPolicyError, read_config_document

_ENDPOINT = "https://mcp.360.yandex.net/v1/telemost/mcp"
_TOKEN_ENV = "YANDEX_TELEMOST_OAUTH_TOKEN"
_GUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


def default_config_path() -> Path:
    """ChatHub's live profile, resolved from the environment the launcher exports."""
    roaming = os.environ.get("APPDATA", "").strip()
    base = Path(roaming) if roaming else Path.home() / "AppData" / "Roaming"
    return base / "ChatHub" / "config.json"


class UpstreamFailure(RuntimeError):
    """The upstream response cannot safely be used."""


def extract_single_guid(payload: object) -> str:
    found: set[str] = set()

    def visit(value: object) -> None:
        if isinstance(value, str) and _GUID_RE.fullmatch(value):
            found.add(value.lower())
        elif isinstance(value, dict):
            for child in value.values():
                visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    visit(payload)
    if len(found) != 1:
        raise UpstreamFailure("current user identity is ambiguous")
    return found.pop()


def parse_tool_result(result: Any) -> dict[str, Any]:
    """Accept exactly one non-error JSON payload; anything ambiguous fails closed."""
    if bool(getattr(result, "isError", False)):
        raise UpstreamFailure("Telemost rejected the request")

    payloads: list[dict[str, Any]] = []
    for item in getattr(result, "content", []) or []:
        text = getattr(item, "text", None)
        if not isinstance(text, str):
            continue
        try:
            value = json.loads(text)
        except json.JSONDecodeError as exc:
            raise UpstreamFailure("Telemost returned invalid data") from exc
        if not isinstance(value, dict):
            raise UpstreamFailure("Telemost returned invalid data")
        if "error" in value:
            raise UpstreamFailure("Telemost rejected the request")
        payloads.append(value)

    if len(payloads) != 1:
        raise UpstreamFailure("Telemost returned an ambiguous response")
    return payloads[0]


class TelemostUpstream:
    def __init__(self, token: str, endpoint: str = _ENDPOINT):
        if not isinstance(token, str) or not token.strip():
            raise ValueError("Telemost OAuth token is required")
        self._token = token.strip()
        self._endpoint = endpoint

    async def call(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        result: Any = None
        failure: str | None = None
        try:
            async with create_mcp_http_client(
                headers={"Authorization": f"OAuth {self._token}"}
            ) as http_client:
                async with streamable_http_client(
                    self._endpoint,
                    http_client=http_client,
                    terminate_on_close=True,
                ) as (read_stream, write_stream):
                    async with ClientSession(read_stream, write_stream) as session:
                        await session.initialize()
                        async with asyncio.timeout(60):
                            result = await session.call_tool(name, arguments)
        except Exception:
            # Raised outside the handler so no chained traceback can carry request headers.
            failure = "Telemost request failed"

        if failure is not None:
            raise UpstreamFailure(failure)
        return parse_tool_result(result)

    async def current_user_guid(self) -> str:
        return extract_single_guid(await self.call("telemost.get_current_user", {}))


async def build_live_gateway(
    *,
    upstream_factory: Any = TelemostUpstream,
    config_path: Path | None = None,
) -> Gateway:
    path = config_path or default_config_path()
    # The profile is validated before any authenticated request leaves the machine.
    try:
        read_config_document(path)
    except ConfigPolicyError:
        raise

    token = os.environ.get(_TOKEN_ENV, "")
    if not token.strip():
        raise RuntimeError(f"{_TOKEN_ENV} is unavailable")

    upstream = upstream_factory(token)
    self_guid = await upstream.current_user_guid()
    return Gateway(path, self_guid, upstream)

"""The local stdio MCP surface for ChatHub-scoped Telemost reads."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import mcp_types as types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server

from .gateway import Gateway, GatewayDenied


def _text_result(value: Any, *, is_error: bool = False) -> types.CallToolResult:
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return types.CallToolResult(
        content=[types.TextContent(type="text", text=text)],
        structured_content=None if is_error else value,
        is_error=is_error,
    )


_READ_ONLY = types.ToolAnnotations(
    read_only_hint=True,
    destructive_hint=False,
    open_world_hint=False,
)


def _page_schema(required: dict[str, Any]) -> dict[str, Any]:
    properties = dict(required)
    properties["limit"] = {"type": "integer", "minimum": 1, "maximum": 50}
    return {
        "type": "object",
        "additionalProperties": False,
        "oneOf": [
            {"properties": properties, "required": list(required)},
            {
                "properties": {"cursor": {"type": "string", "minLength": 1}},
                "required": ["cursor"],
            },
        ],
    }


def _tools() -> list[types.Tool]:
    return [
        types.Tool(
            name="favorite_chats_list",
            description="Lists only current Yandex Telemost chats pinned in ChatHub.",
            input_schema={"type": "object", "additionalProperties": False},
            annotations=_READ_ONLY,
        ),
        types.Tool(
            name="favorite_chat_messages_list",
            description="Reads a page of messages only from a current ChatHub favorite.",
            input_schema=_page_schema({"chat_id": {"type": "string", "minLength": 1}}),
            annotations=_READ_ONLY,
        ),
        types.Tool(
            name="favorite_thread_messages_list",
            description="Reads a page of a thread only from a current ChatHub favorite.",
            input_schema=_page_schema({
                "chat_id": {"type": "string", "minLength": 1},
                "thread_id": {"type": "integer", "minimum": 1},
            }),
            annotations=_READ_ONLY,
        ),
        types.Tool(
            name="favorite_chat_message_get",
            description="Reads one message only from a current ChatHub favorite.",
            input_schema={
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "chat_id": {"type": "string", "minLength": 1},
                    "message_id": {"type": "integer", "minimum": 1},
                },
                "required": ["chat_id", "message_id"],
            },
            annotations=_READ_ONLY,
        ),
    ]


def create_server(gateway: Gateway) -> Server:
    async def list_tools(
        _ctx: Any, _params: types.PaginatedRequestParams | None
    ) -> types.ListToolsResult:
        return types.ListToolsResult(tools=_tools())

    async def call_tool(
        _ctx: Any, params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        try:
            result = await gateway.call(params.name, params.arguments or {})
        except GatewayDenied:
            return _text_result({"error": "request denied"}, is_error=True)
        except Exception:
            return _text_result({"error": "request unavailable"}, is_error=True)
        return _text_result(result)

    return Server(
        "yandex-telemost-favorites",
        version="0.1.0",
        instructions=(
            "Only ChatHub Yandex Telemost favorites are available. "
            "Changes to ChatHub favorites take effect on the next call."
        ),
        on_list_tools=list_tools,
        on_call_tool=call_tool,
    )


async def _serve() -> None:
    from .upstream import build_live_gateway

    server = create_server(await build_live_gateway())
    async with stdio_server() as (read_stream, write_stream):
        await server.run(
            read_stream,
            write_stream,
            server.create_initialization_options(),
        )


def main() -> None:
    asyncio.run(_serve())

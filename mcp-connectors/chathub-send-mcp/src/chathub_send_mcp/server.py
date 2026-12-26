"""FastMCP surface for the ChatHub local send API.

Tools:
- ``chathub_health`` — liveness of the loopback API;
- ``chathub_list_chats`` — chats currently pinned in ChatHub;
- ``chathub_send_message`` — send (or dry-run) a message to one pinned chat.
"""

from __future__ import annotations

from typing import Any

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from mcp.types import ToolAnnotations

from . import client
from .client import ChatHubApiError

_READ = ToolAnnotations(
    readOnlyHint=True,
    destructiveHint=False,
    openWorldHint=False,
)
_SEND = ToolAnnotations(
    readOnlyHint=False,
    destructiveHint=True,
    openWorldHint=False,
)

mcp = FastMCP(
    "chathub-send",
    instructions=(
        "ChatHub local send API on 127.0.0.1. Use chathub_list_chats to get pinId "
        "values, chathub_send_message with dry_run=true to validate a target without "
        "delivering, and chathub_health to check the connection."
    ),
)


@mcp.tool(annotations=_READ)
def chathub_health() -> dict[str, Any]:
    """Check that the ChatHub local send API is reachable and authorized."""
    try:
        return client.health()
    except ChatHubApiError as exc:
        raise ToolError(str(exc)) from None


@mcp.tool(annotations=_READ)
def chathub_list_chats(service: str | None = None) -> list[dict[str, Any]]:
    """List chats pinned in ChatHub as [{pinId, service, title}].

    service: optional filter — mm (Mattermost), tg (Telegram), max or ydx (Telemost).
    """
    try:
        return client.list_chats(service)
    except ChatHubApiError as exc:
        raise ToolError(str(exc)) from None


@mcp.tool(annotations=_SEND)
def chathub_send_message(
    pin_id: str,
    text: str,
    dry_run: bool = False,
    client_msg_id: str | None = None,
) -> dict[str, Any]:
    """Send a text message to a pinned ChatHub chat.

    pin_id: value from chathub_list_chats. text: message body (ChatHub trims it and
    rejects empty or longer than 4000 chars). dry_run: validate the target without
    delivering. client_msg_id: optional idempotency key — repeating the same value
    returns the original result instead of sending twice.
    """
    try:
        return client.send_message(
            pin_id,
            text,
            dry_run=dry_run,
            client_msg_id=client_msg_id,
        )
    except ChatHubApiError as exc:
        raise ToolError(str(exc)) from None


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()

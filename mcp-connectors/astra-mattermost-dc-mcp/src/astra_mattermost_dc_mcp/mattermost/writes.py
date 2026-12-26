"""Phase 2 write operations (off by default).

Two invariants here:

1. **Policy gate before the mutating call.** Each function resolves its target (a read) first so the
   gate has the channel name, then runs the gate, then writes — checked by
   `scripts/validate_write_tools_gated.py`.
2. **Confirm before send.** `send_message`, `reply_thread`, and `send_dm` do NOT send on the first
   call: without `confirm=True` they return a PREVIEW naming exactly who would receive the message
   (resolved channel/person, team, type, member count / username) plus the text. Sending happens only
   on a second call with `confirm=True`. This makes "is this going to the right place?" explicit and
   works regardless of the MCP client's own approval UI. (`add_reaction` is exempt — a reaction has no
   recipient to get wrong.)

These functions are only reached when the corresponding tool was registered (config write gates).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ..errors import ValidationError
from ..policy import validate_wire_id
from . import models, posts, resolve, users

if TYPE_CHECKING:
    from ..context import Context

_SEND_HINT = "review the target above, then call again with confirm=true to actually send."


def send_message(
    ctx: Context, *, channel: str, message: str, reply_to: str | None = None, confirm: bool = False
) -> dict[str, Any]:
    """Post to a named channel. First call previews the target; confirm=True sends."""
    entry = resolve.resolve_channel(ctx, channel)
    ctx.policy.check_write_channel(str(entry["name"]), str(entry["channel"].get("name", "")))
    text = _require_message(message)
    target = _channel_target(ctx, entry)
    if reply_to:
        target["reply_to_post_id"] = validate_wire_id(reply_to, "post")

    if not confirm:
        return _preview("send_message", target, text)

    body: dict[str, Any] = {
        "channel_id": validate_wire_id(str(entry["channel"]["id"]), "channel"),
        "message": text,
    }
    if reply_to:
        body["root_id"] = validate_wire_id(reply_to, "post")
    created = ctx.client.post("/posts", body)
    return {"posted": True, "to": target, "post": posts.shape_posts(ctx, [created])[0]}


def reply_thread(
    ctx: Context, *, channel: str, root_post_id: str, message: str, confirm: bool = False
) -> dict[str, Any]:
    """Reply within a thread (root_post_id) in a named channel. First call previews; confirm=True sends."""
    entry = resolve.resolve_channel(ctx, channel)
    ctx.policy.check_write_channel(str(entry["name"]), str(entry["channel"].get("name", "")))
    text = _require_message(message)
    root_id = validate_wire_id(root_post_id, "post")
    target = _channel_target(ctx, entry)
    target["replying_to"] = _root_preview(ctx, root_id)

    if not confirm:
        return _preview("reply_thread", target, text)

    body = {
        "channel_id": validate_wire_id(str(entry["channel"]["id"]), "channel"),
        "root_id": root_id,
        "message": text,
    }
    created = ctx.client.post("/posts", body)
    return {"posted": True, "to": target, "post": posts.shape_posts(ctx, [created])[0]}


def send_dm(ctx: Context, *, person: str, message: str, confirm: bool = False) -> dict[str, Any]:
    """Send a direct message to a person (by name). First call previews the recipient; confirm=True sends.

    Gated by MMCHAT_DM_WRITE_ENABLED (checked before anything else).
    """
    ctx.policy.ensure_dm_write_enabled()
    user = users.resolve_user_one(ctx, person)
    text = _require_message(message)
    target = {
        "recipient": models.user_display(user),
        "username": user.get("username"),
        "type": "direct message",
    }

    if not confirm:
        return _preview("send_dm", target, text)

    channel = ctx.client.post("/channels/direct", [ctx.my_user_id, str(user["id"])])
    channel_id = validate_wire_id(str(channel.get("id")), "channel")
    created = ctx.client.post("/posts", {"channel_id": channel_id, "message": text})
    return {"posted": True, "to": target, "post": posts.shape_posts(ctx, [created])[0]}


def add_reaction(ctx: Context, *, channel: str, post_id: str, emoji: str) -> dict[str, Any]:
    """Add an emoji reaction to a post in a named channel (no confirm step — reactions have no recipient)."""
    entry = resolve.resolve_channel(ctx, channel)
    ctx.policy.check_write_channel(str(entry["name"]), str(entry["channel"].get("name", "")))
    emoji_name = emoji.strip().strip(":")
    if not emoji_name:
        raise ValidationError("an emoji name is required (e.g. 'thumbsup').")
    ctx.client.post(
        "/reactions",
        {
            "user_id": ctx.my_user_id,
            "post_id": validate_wire_id(post_id, "post"),
            "emoji_name": emoji_name,
        },
    )
    return {"reacted": True, "emoji": emoji_name}


# --- helpers -----------------------------------------------------------------


def _preview(action: str, target: dict[str, Any], message: str) -> dict[str, Any]:
    """The not-yet-sent preview: who would receive it + the text + how to confirm. NOTHING is sent."""
    return {
        "preview": True,
        "sent": False,
        "action": action,
        "would_send_to": target,
        "message": message,
        "confirmation_required": _SEND_HINT,
    }


def _channel_target(ctx: Context, entry: dict[str, Any]) -> dict[str, Any]:
    """Brief, verifiable info about the destination channel for the confirmation preview."""
    ch = entry["channel"]
    target: dict[str, Any] = {
        "channel": entry["name"],
        "slug": ch.get("name"),
        "type": ch.get("type"),
        "team": entry.get("team_name"),
    }
    try:  # member count is a strong "is this the big channel?" signal — best-effort only
        stats = ctx.client.get(f"/channels/{validate_wire_id(str(ch['id']), 'channel')}/stats")
        if isinstance(stats, dict) and "member_count" in stats:
            target["member_count"] = stats["member_count"]
    except Exception:
        pass
    return target


def _root_preview(ctx: Context, root_id: str) -> dict[str, Any] | None:
    """A snippet of the post being replied to, so the confirmation shows the thread context."""
    try:
        root = ctx.client.get(f"/posts/{root_id}")
    except Exception:
        return None
    if not isinstance(root, dict) or not root.get("id"):
        return None
    text = str(root.get("message", ""))
    return {
        "author": ctx.user_name(str(root.get("user_id"))),
        "text": text if len(text) <= 140 else text[:140] + "…",
    }


def _require_message(message: str) -> str:
    text = (message or "").strip()
    if not text:
        raise ValidationError("message text must not be empty.")
    return text

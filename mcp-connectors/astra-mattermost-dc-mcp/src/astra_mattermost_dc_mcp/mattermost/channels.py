"""Teams, channels, unread signals, and the 'where am I needed' signal.

Unread is computed purely by reading (channel `total_msg_count` minus the member's read `msg_count`);
nothing here marks a channel read.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ..policy import validate_wire_id
from . import models, posts

if TYPE_CHECKING:
    from ..context import Context

_MENTION_CAP = 25  # max mention posts surfaced by needs_attention before truncating


def list_teams(ctx: Context) -> list[dict[str, Any]]:
    """My teams (already clamped to MMCHAT_ALLOWED_TEAMS), shaped flat."""
    return [
        {
            "name": t.get("display_name") or t.get("name"),
            "slug": t.get("name"),
            "team_id": t.get("id"),
        }
        for t in ctx.teams()
    ]


def _visible(ctx: Context, entry: dict[str, Any]) -> bool:
    """Policy + DM-inclusion filter for a channel entry."""
    if entry["is_dm"]:
        return ctx.policy.dm_entry_allowed(entry)
    ch = entry["channel"]
    return ctx.policy.channel_allowed(
        str(entry["name"]),
        str(ch.get("name", "")),
        str(ch.get("id", "")),
        str(entry.get("team_slug", "")),
    )


def _unread_of(entry: dict[str, Any]) -> tuple[int, int, bool]:
    """(unread_count, mention_count, muted) from the channel + its member object."""
    ch = entry["channel"]
    member = entry.get("member")
    total = int(ch.get("total_msg_count") or 0)
    read = int(member.get("msg_count") or 0) if isinstance(member, dict) else total
    unread = max(0, total - read)
    mentions = int(member.get("mention_count") or 0) if isinstance(member, dict) else 0
    muted = bool(
        isinstance(member, dict)
        and isinstance(member.get("notify_props"), dict)
        and member["notify_props"].get("mark_unread") == "mention"
    )
    return unread, mentions, muted


def list_channels(
    ctx: Context, *, only_unread: bool = False, team: str | None = None
) -> list[dict[str, Any]]:
    """My channels and DMs, with unread/mention counts. Sorted mentions-first, then unread, then recency."""
    team_needle = team.strip().casefold() if team else None
    rows: list[dict[str, Any]] = []
    for entry in ctx.channel_index():
        if not _visible(ctx, entry):
            continue
        if team_needle and str(entry.get("team_name") or "").casefold() != team_needle:
            continue
        unread, mentions, muted = _unread_of(entry)
        if only_unread and unread == 0:
            continue
        rows.append(
            models.channel_summary(
                entry["channel"],
                team_name=entry.get("team_name"),
                unread=unread,
                mention_count=mentions,
                muted=muted,
                tzname=ctx.tzname,
                dm_partner=entry["name"] if entry["is_dm"] else None,
            )
        )
    # Stable two-pass sort: recency first, then float mentions/unread to the top within equal recency.
    rows.sort(key=lambda r: r["last_post_at"] or "", reverse=True)
    rows.sort(key=lambda r: (r["mention_count"], r["unread"]), reverse=True)
    return rows


def get_unreads(ctx: Context) -> list[dict[str, Any]]:
    """Signal 'what's new': every channel/DM with unread, counts + a one-line last-message preview."""
    rows: list[dict[str, Any]] = []
    for entry in ctx.channel_index():
        if not _visible(ctx, entry):
            continue
        unread, mentions, muted = _unread_of(entry)
        if unread == 0 or muted:
            continue
        preview = _preview(ctx, str(entry["channel"].get("id")))
        rows.append(
            {
                "name": entry["name"],
                "type": models.channel_type_label(str(entry["channel"].get("type"))),
                "team": entry.get("team_name"),
                "unread": unread,
                "mention_count": mentions,
                "last_message": preview,
            }
        )
    rows.sort(key=lambda r: (r["mention_count"], r["unread"]), reverse=True)
    return rows


def needs_attention(ctx: Context) -> dict[str, Any]:
    """Where you're needed: unread @mentions (the actual posts) + DMs awaiting your reply."""
    mentions: list[dict[str, Any]] = []
    dms_awaiting: list[dict[str, Any]] = []
    truncated = False

    for entry in ctx.channel_index():
        if not _visible(ctx, entry):
            continue
        unread, mention_count, muted = _unread_of(entry)
        if unread == 0:
            continue

        if mention_count > 0 and len(mentions) < _MENTION_CAP:
            read = posts.read_channel(ctx, entry, limit=min(max(unread, mention_count), 30))
            for post in read["posts"]:
                if post["mentions_me"]:
                    mentions.append(
                        {**post, "channel": entry["name"], "team": entry.get("team_name")}
                    )
                    if len(mentions) >= _MENTION_CAP:
                        truncated = True
                        break

        if entry["is_dm"] and not muted:
            last = _preview(ctx, str(entry["channel"].get("id")))
            if last and not last["from_me"]:
                dms_awaiting.append(
                    {"person": entry["name"], "unread": unread, "last_message": last}
                )

    return {"mentions": mentions, "dms_awaiting": dms_awaiting, "truncated": truncated}


def get_channel_meta(ctx: Context, entry: dict[str, Any]) -> dict[str, Any]:
    """Metadata for a resolved channel: purpose/header/type/team + member count."""
    ch = entry["channel"]
    channel_id = validate_wire_id(str(ch.get("id")), "channel")
    member_count = None
    try:
        stats = ctx.client.get(f"/channels/{channel_id}/stats")
        if isinstance(stats, dict):
            member_count = stats.get("member_count")
    except Exception:
        member_count = None
    unread, mentions, muted = _unread_of(entry)
    return {
        "name": entry["name"],
        "slug": ch.get("name", ""),
        "type": models.channel_type_label(str(ch.get("type"))),
        "team": entry.get("team_name"),
        "purpose": ch.get("purpose", ""),
        "header": ch.get("header", ""),
        "member_count": member_count,
        "unread": unread,
        "mention_count": mentions,
        "muted": muted,
        "last_post_at": models.ms_to_iso(ch.get("last_post_at"), ctx.tzname),
    }


def _preview(ctx: Context, channel_id: str) -> dict[str, Any] | None:
    """A compact preview of a channel's most recent post: author, time, snippet, from_me."""
    post = posts.latest_post(ctx, channel_id)
    if post is None:
        return None
    author_id = str(post.get("user_id"))
    text = str(post.get("message", ""))
    return {
        "author": ctx.user_name(author_id),
        "time": models.ms_to_iso(post.get("create_at"), ctx.tzname),
        "text": text if len(text) <= 140 else text[:140] + "…",
        "from_me": author_id == ctx.my_user_id,
    }

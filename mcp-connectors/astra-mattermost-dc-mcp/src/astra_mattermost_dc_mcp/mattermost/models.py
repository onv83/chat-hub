"""Pure shaping helpers: Mattermost raw JSON → flat, human-friendly dicts a weak model can read.

No I/O here. Times are epoch-milliseconds on the wire; we render ISO-8601 in the user's timezone.
"""

from __future__ import annotations

import re
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ..errors import ValidationError

# Channel type codes on the wire.
_TYPE_LABELS = {"O": "public", "P": "private", "D": "direct", "G": "group"}


def channel_type_label(raw_type: str) -> str:
    return _TYPE_LABELS.get(raw_type, raw_type or "unknown")


def is_dm_type(raw_type: str) -> bool:
    return raw_type in ("D", "G")


def resolve_timezone(user: dict[str, Any]) -> str:
    """Return the authenticated user's confirmed IANA timezone or fail closed."""
    tz = user.get("timezone")
    if not isinstance(tz, dict):
        raise ValidationError("Mattermost user profile has no timezone.")
    if str(tz.get("useAutomaticTimezone", "")).lower() in ("true", "1"):
        name = tz.get("automaticTimezone")
    else:
        name = tz.get("manualTimezone")
    if not isinstance(name, str) or not name.strip():
        raise ValidationError("Mattermost user profile has no timezone.")
    name = name.strip()
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValidationError(f"Mattermost user profile has invalid timezone {name!r}.") from exc
    return name


def _validated_timezone(tzname: str) -> ZoneInfo:
    if not isinstance(tzname, str) or not tzname:
        raise ValidationError("Mattermost timezone is missing.")
    try:
        return ZoneInfo(tzname)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValidationError(f"Mattermost timezone is invalid {tzname!r}.") from exc


def ms_to_iso(ms: int | None, tzname: str) -> str | None:
    """Epoch-ms → ISO-8601 string in `tzname`. None/0 → None."""
    tz = _validated_timezone(tzname)
    if ms is not None and type(ms) is not int:
        raise ValidationError("Mattermost timestamp must be an integer.")
    if not ms:
        return None
    try:
        utc = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(milliseconds=ms)
        return utc.astimezone(tz).isoformat(timespec="milliseconds")
    except (OverflowError, OSError, ValueError) as exc:
        raise ValidationError("Mattermost timestamp is outside the supported range.") from exc


def day_bounds_ms(date_spec: str, tzname: str) -> tuple[int, int]:
    """(start_ms, end_ms) for a calendar day in `tzname`. Accepts today|yesterday|YYYY-MM-DD."""
    tz = _validated_timezone(tzname)
    spec = (date_spec or "today").strip().lower()
    if spec in ("", "today"):
        day = datetime.now(tz).date()
    elif spec == "yesterday":
        day = (datetime.now(tz) - timedelta(days=1)).date()
    else:
        try:
            day = date.fromisoformat(date_spec.strip())
        except ValueError as exc:
            raise ValidationError(
                f"date must be 'today', 'yesterday', or YYYY-MM-DD (got {date_spec!r})."
            ) from exc
    start = datetime(day.year, day.month, day.day, tzinfo=tz)
    end = start + timedelta(days=1)
    return int(start.timestamp() * 1000), int(end.timestamp() * 1000)


def date_to_ms(date_str: str, tzname: str) -> int:
    """Start-of-day epoch-ms for a YYYY-MM-DD date in `tzname`. Used by search after/before filters."""
    tz = _validated_timezone(tzname)
    try:
        day = date.fromisoformat(date_str.strip())
    except ValueError as exc:
        raise ValidationError(f"date must be YYYY-MM-DD (got {date_str!r}).") from exc
    return int(datetime(day.year, day.month, day.day, tzinfo=tz).timestamp() * 1000)


def user_display(user: dict[str, Any]) -> str:
    """A human label for a user: nickname, else 'First Last', else @username."""
    nick = (user.get("nickname") or "").strip()
    if nick:
        return nick
    first = (user.get("first_name") or "").strip()
    last = (user.get("last_name") or "").strip()
    full = f"{first} {last}".strip()
    if full:
        return full
    return f"@{user.get('username', 'unknown')}"


def channel_summary(
    channel: dict[str, Any],
    *,
    team_name: str | None,
    unread: int = 0,
    mention_count: int = 0,
    muted: bool = False,
    tzname: str = "UTC",
    dm_partner: str | None = None,
) -> dict[str, Any]:
    """Flat summary of a channel/DM for list/unread tools. `name` is the human display name."""
    raw_type = str(channel.get("type", ""))
    display = (
        dm_partner if dm_partner else (channel.get("display_name") or channel.get("name") or "")
    )
    return {
        "name": display,
        "slug": channel.get("name", ""),
        "type": channel_type_label(raw_type),
        "team": team_name,
        "channel_id": channel.get("id", ""),
        "unread": unread,
        "mention_count": mention_count,
        "muted": muted,
        "last_post_at": ms_to_iso(channel.get("last_post_at"), tzname),
    }


def reactions_view(post: dict[str, Any], names: dict[str, str]) -> list[dict[str, Any]]:
    """Reactions on a post, grouped by emoji, with reactors resolved to names.

    A reaction is often the WHOLE answer — «всем подойдёт время в 9?» gets a ✅, not a sentence.
    Reading only the text and the thread therefore reports people who answered as silent, which is
    worse than reporting nothing: it is an accusation drawn from missing data. The wire carries them
    for free in `metadata.reactions` (no extra call), so there is no cost to being right.

    Removed reactions linger with `delete_at != 0` — dropped here, or an un-reaction would still read
    as agreement.
    """
    meta = post.get("metadata")
    raw = meta.get("reactions") if isinstance(meta, dict) else None
    if raw is not None and not isinstance(raw, list):
        raise ValidationError("Mattermost reactions must be a list.")
    grouped: dict[str, list[str]] = {}
    for r in raw or []:
        if not isinstance(r, dict):
            raise ValidationError("Mattermost reaction must be an object.")
        deleted = r.get("delete_at", 0)
        if type(deleted) is not int:
            raise ValidationError("Mattermost reaction delete_at must be an integer.")
        emoji = r.get("emoji_name")
        uid = r.get("user_id")
        if not isinstance(emoji, str) or not emoji or not isinstance(uid, str) or not uid:
            raise ValidationError("Mattermost reaction must contain user and emoji names.")
        if deleted:
            continue
        grouped.setdefault(emoji, []).append(names.get(uid, uid))
    return [{"emoji": e, "users": sorted(u), "count": len(u)} for e, u in sorted(grouped.items())]


def post_view(
    post: dict[str, Any],
    *,
    author: str,
    tzname: str,
    mentions_me: bool,
    reactions: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Flat view of a single post."""
    return {
        "post_id": post.get("id", ""),
        "author": author,
        "time": ms_to_iso(post.get("create_at"), tzname),
        "text": post.get("message", ""),
        "root_id": post.get("root_id") or None,
        "is_reply": bool(post.get("root_id")),
        "mentions_me": mentions_me,
        "edited": bool(post.get("edit_at")),
        # Grouped by emoji, reactors by name. Empty list = nobody reacted (the wire always carries
        # `metadata`, so an empty list here is a fact, not a "not fetched").
        "reactions": reactions if reactions is not None else [],
    }


def post_mentions_me(message: str, username: str, mention_keys: list[str]) -> bool:
    """Heuristic: does this post text mention me? (@username, a mention key, or @here/@channel/@all.)

    A backstop for display; the authoritative unread-mention signal is the channel member's
    server-computed `mention_count`.
    """
    text = message.lower()
    if re.search(r"(?:^|\W)@(?:here|channel|all)\b", text):
        return True
    if username and f"@{username.lower()}" in text:
        return True
    return any(key and key.lower() in text for key in mention_keys)


def mention_keys_of(user: dict[str, Any]) -> list[str]:
    """The user's custom mention keywords from notify_props, if any."""
    props = user.get("notify_props")
    if not isinstance(props, dict):
        return []
    raw = props.get("mention_keys", "")
    return [k.strip() for k in str(raw).split(",") if k.strip()]

"""Pointed search: within ONE named channel or ONE DM (never the whole workspace).

Named (public/private) channels use Mattermost's team-scoped search with an `in:<slug>` modifier.
DMs and group DMs are team-less (team search can't target them), so those are searched client-side by
scanning the conversation's recent posts — bounded, and reported as `mode: "client"`.

`[verify in recon]`: the exact `in:`/`from:` behaviour and whether DM search is reachable via the team
search endpoint — if it is, the client-side branch can be dropped.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ..errors import ValidationError
from ..logging_setup import get_logger
from ..policy import validate_wire_id
from . import models, posts, resolve, users

if TYPE_CHECKING:
    from ..context import Context

_CLIENT_SCAN_PAGES = 10
_CLIENT_SCAN_PAGE_SIZE = 100


def search(
    ctx: Context,
    *,
    query: str,
    channel: str | None = None,
    person: str | None = None,
    team: str | None = None,
    from_user: str | None = None,
    after: str | None = None,
    before: str | None = None,
    limit: int = 50,
) -> dict[str, Any]:
    """Search messages inside one named channel or one DM. Requires `channel` or `person`."""
    if not (query or "").strip():
        raise ValidationError("a search query is required.")
    entry = resolve.resolve_target(ctx, channel=channel, person=person, team=team)
    from_username = users.resolve_user_one(ctx, from_user)["username"] if from_user else None

    if entry.get("team_id"):
        rows, mode = _server_search(ctx, entry, query, from_username, after, before, limit)
        coverage, reason = "window", "server search is limited to one page"
    else:
        metadata: dict[str, Any] = {}
        rows, mode = _client_search(
            ctx, entry, query, from_username, after, before, limit, metadata=metadata
        )
        coverage, reason = metadata["coverage"], metadata["reason"]

    return {
        "channel": entry["name"],
        "query": query,
        "mode": mode,
        "coverage": coverage,
        "reason": reason,
        "count": len(rows),
        "posts": rows,
    }


def _server_search(
    ctx: Context,
    entry: dict[str, Any],
    query: str,
    from_username: str | None,
    after: str | None,
    before: str | None,
    limit: int,
) -> tuple[list[dict[str, Any]], str]:
    team_id = validate_wire_id(str(entry["team_id"]), "team")
    channel_id = validate_wire_id(str(entry["channel"].get("id")), "channel")
    terms = [query.strip(), f"in:{entry['channel'].get('name')}"]
    if from_username:
        terms.append(f"from:{from_username}")
    if after:
        models.date_to_ms(after, ctx.tzname)  # validate shape
        terms.append(f"after:{after}")
    if before:
        models.date_to_ms(before, ctx.tzname)
        terms.append(f"before:{before}")
    try:
        envelope = ctx.client.post(
            f"/teams/{team_id}/posts/search",
            {"terms": " ".join(terms), "is_or_search": False, "per_page": limit, "page": 0},
        )
    except Exception as exc:
        raise posts.safe_upstream_error(exc) from None
    raw = posts.envelope_posts(envelope, channel_id)
    return posts.shape_posts(ctx, raw)[:limit], "server"


def _client_search(
    ctx: Context,
    entry: dict[str, Any],
    query: str,
    from_username: str | None,
    after: str | None,
    before: str | None,
    limit: int,
    *,
    metadata: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], str]:
    channel_id = validate_wire_id(str(entry["channel"].get("id")), "channel")
    needles = [t for t in query.lower().split() if t]
    after_ms = models.date_to_ms(after, ctx.tzname) if after else None
    before_ms = models.date_to_ms(before, ctx.tzname) if before else None
    from_id = None
    if from_username:
        from_id = users.resolve_user_one(ctx, from_username).get("id")

    matches: list[dict[str, Any]] = []
    coverage, reason = "full", None
    for page in range(_CLIENT_SCAN_PAGES):
        try:
            envelope = ctx.client.get(
                f"/channels/{channel_id}/posts",
                params={"page": page, "per_page": _CLIENT_SCAN_PAGE_SIZE},
            )
        except Exception as exc:
            if page == 0 or metadata is None:
                raise posts.safe_upstream_error(exc) from None
            coverage, reason = "truncated", f"page {page}: UPSTREAM_ERROR"
            break
        try:
            raw = posts.envelope_posts(envelope, channel_id)
        except ValidationError as exc:
            if page == 0 or metadata is None:
                raise
            coverage, reason = "truncated", f"page {page}: {type(exc).__name__}"
            break
        if not raw:
            break
        for post in raw:
            posts._validate_scoped_post(post, channel_id)
        for post in raw:
            if _matches(post, needles, from_id, after_ms, before_ms):
                matches.append(post)
        if len(matches) > limit or (len(matches) >= limit and len(raw) >= _CLIENT_SCAN_PAGE_SIZE):
            coverage, reason = "truncated", "result limit reached"
            break
    else:
        coverage, reason = "truncated", "page limit reached"
        get_logger().warning("search.client.truncated", extra={"channel_id": channel_id})

    if metadata is not None:
        metadata.update(coverage=coverage, reason=reason)
    matches.sort(key=lambda p: p.get("create_at", 0), reverse=True)
    return posts.shape_posts(ctx, matches[:limit]), "client"


def _matches(
    post: dict[str, Any],
    needles: list[str],
    from_id: str | None,
    after_ms: int | None,
    before_ms: int | None,
) -> bool:
    if from_id and str(post.get("user_id")) != from_id:
        return False
    created = int(post.get("create_at") or 0)
    if after_ms is not None and created < after_ms:
        return False
    if before_ms is not None and created >= before_ms:
        return False
    text = str(post.get("message", "")).lower()
    return all(n in text for n in needles)

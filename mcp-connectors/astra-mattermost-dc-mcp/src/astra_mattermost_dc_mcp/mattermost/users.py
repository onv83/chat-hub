"""User identity and never-guess name resolution."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ..errors import AmbiguousError, NotFoundError, ValidationError
from . import models

if TYPE_CHECKING:
    from ..context import Context


def whoami(ctx: Context) -> dict[str, Any]:
    """Flat identity of the authenticated user."""
    me = ctx.me
    return {
        "user_id": me.get("id", ""),
        "username": me.get("username", ""),
        "display": models.user_display(me),
        "timezone": ctx.tzname,
    }


def _search_users(ctx: Context, term: str, limit: int = 25) -> list[dict[str, Any]]:
    term = (term or "").strip()
    if not term:
        raise ValidationError("a name or username to search for is required.")
    result = ctx.client.post(
        "/users/search", {"term": term, "allow_inactive": False, "limit": limit}
    )
    return result if isinstance(result, list) else []


def resolve_user_candidates(ctx: Context, term: str) -> list[dict[str, Any]]:
    """Return every user matching `term`, shaped flat — for the `mmchat_resolve_user` tool."""
    return [
        {
            "user_id": u.get("id", ""),
            "username": u.get("username", ""),
            "display": models.user_display(u),
        }
        for u in _search_users(ctx, term)
    ]


def resolve_user_one(ctx: Context, term: str) -> dict[str, Any]:
    """Resolve `term` to exactly one user (never-guess).

    An exact username match wins outright. Otherwise 0 matches → NotFoundError, >1 → AmbiguousError
    carrying the candidates so the caller can disambiguate.
    """
    matches = _search_users(ctx, term)
    if not matches:
        raise NotFoundError(f"no Mattermost user matches {term!r}.")
    needle = term.strip().lstrip("@").casefold()
    exact = [u for u in matches if str(u.get("username", "")).casefold() == needle]
    if len(exact) == 1:
        return exact[0]
    if len(matches) == 1:
        return matches[0]
    candidates = [
        {
            "user_id": u.get("id", ""),
            "username": u.get("username", ""),
            "display": models.user_display(u),
        }
        for u in matches[:10]
    ]
    raise AmbiguousError(
        f"{term!r} matches {len(matches)} users — pick one by username.", candidates=candidates
    )

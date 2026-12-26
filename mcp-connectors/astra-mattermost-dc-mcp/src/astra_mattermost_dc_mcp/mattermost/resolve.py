"""Name-first, never-guess resolution: a channel display name → its channel; a person → the existing
DM with them. An ambiguous name yields candidates, never a guess. Policy is enforced on the resolved
target before it is handed back.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ..errors import AmbiguousError, NotFoundError, ValidationError
from . import models, users

if TYPE_CHECKING:
    from ..context import Context


def resolve_channel(ctx: Context, name: str, team: str | None = None) -> dict[str, Any]:
    """A named channel (public/private/group) by its human display name or slug. Never-guess.

    DMs with a single person are NOT resolved here — address those by `person` (resolve_dm).
    """
    needle = (name or "").strip().casefold()
    if not needle:
        raise ValidationError("a channel name is required.")
    team_needle = team.strip().casefold() if team else None

    all_named = [e for e in ctx.channel_index() if str(e["channel"].get("type")) != "D"]
    named = (
        [e for e in all_named if _entry_allowed(ctx, e)]
        if ctx.policy.favorites_active
        else all_named
    )
    if team_needle:
        named = [
            e
            for e in named
            if team_needle
            in {
                str(e.get("team_name") or "").casefold(),
                str(e.get("team_slug") or "").casefold(),
            }
        ]

    exact = [e for e in named if _names_of(e) & {needle}]
    chosen = exact or [e for e in named if any(needle in n for n in _names_of(e))]

    if not chosen:
        raise NotFoundError(
            f"no channel named {name!r} among the channels you're in"
            + (f" in team {team!r}" if team else "")
            + "."
        )
    if len(chosen) > 1:
        raise AmbiguousError(
            f"{name!r} matches {len(chosen)} channels — say which (add the team, or use the exact name).",
            candidates=[_candidate(e) for e in chosen[:10]],
        )
    entry = chosen[0]
    _enforce_channel_policy(ctx, entry)
    return entry


def resolve_dm(ctx: Context, person: str) -> dict[str, Any]:
    """The existing 1:1 DM channel with a person (resolved by name). Read-only: never creates one."""
    ctx.policy.ensure_dms_allowed()
    if ctx.policy.favorites_active:
        return _resolve_favorite_dm(ctx, person)

    user = users.resolve_user_one(ctx, person)
    user_id = str(user.get("id"))
    for entry in ctx.channel_index():
        if str(entry["channel"].get("type")) == "D" and entry.get("dm_partner_id") == user_id:
            ctx.policy.check_dm(
                username=str(user.get("username") or ""),
                channel_name=str(entry["channel"].get("name") or ""),
                channel_id=str(entry["channel"].get("id") or ""),
            )
            return entry
    raise NotFoundError(
        f"you have no direct-message conversation with {models.user_display(user)!r} "
        "(this read-only server does not start new DMs)."
    )


def _resolve_favorite_dm(ctx: Context, person: str) -> dict[str, Any]:
    """Resolve a person against pinned DM entries only; never search the global user directory."""
    needle = (person or "").strip().lstrip("@").casefold()
    if not needle:
        raise ValidationError("a person name or username is required.")

    candidates: list[dict[str, Any]] = []
    for entry in ctx.channel_index():
        if str(entry["channel"].get("type")) != "D" or not ctx.policy.dm_entry_allowed(entry):
            continue
        names = {
            str(entry.get("dm_partner_username") or "").casefold(),
            str(entry.get("name") or "").casefold(),
        } - {""}
        if any(needle == name or needle in name for name in names):
            candidates.append(entry)

    if not candidates:
        raise NotFoundError(
            f"no pinned direct-message conversation matches {person!r} in ChatHub favourites."
        )
    if len(candidates) > 1:
        raise AmbiguousError(
            f"{person!r} matches {len(candidates)} pinned direct messages — use the exact username.",
            candidates=[_candidate(entry) for entry in candidates[:10]],
        )
    return candidates[0]


def resolve_target(
    ctx: Context,
    *,
    channel: str | None = None,
    person: str | None = None,
    team: str | None = None,
) -> dict[str, Any]:
    """Exactly one of `channel` / `person` → its channel entry. For day-summary and search.

    `team` disambiguates a display name shared by several teams (e.g. "Общий канал");
    it applies to `channel` only and is ignored for a DM, which has no team.
    """
    if bool(channel) == bool(person):
        raise ValidationError("specify exactly one of `channel` or `person`.")
    if team and not channel:
        raise ValidationError("`team` applies to `channel` only; a DM has no team.")
    return resolve_channel(ctx, channel, team) if channel else resolve_dm(ctx, person or "")


# --- helpers -----------------------------------------------------------------


def _names_of(entry: dict[str, Any]) -> set[str]:
    ch = entry["channel"]
    return {
        str(entry["name"]).casefold(),
        str(ch.get("display_name") or "").casefold(),
        str(ch.get("name") or "").casefold(),
    } - {""}


def _candidate(entry: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": entry["name"],
        "team": entry.get("team_name"),
        "type": models.channel_type_label(str(entry["channel"].get("type"))),
        "channel_id": entry["channel"].get("id"),
    }


def _entry_allowed(ctx: Context, entry: dict[str, Any]) -> bool:
    """Whether this channel-index entry is inside the active read scope."""
    if entry["is_dm"]:
        return ctx.policy.dm_entry_allowed(entry)
    ch = entry["channel"]
    return ctx.policy.channel_allowed(
        str(entry["name"]),
        str(ch.get("name", "")),
        str(ch.get("id", "")),
        str(entry.get("team_slug", "")),
    )


def _enforce_channel_policy(ctx: Context, entry: dict[str, Any]) -> None:
    if entry["is_dm"]:  # a group DM (or a DM addressed by channel)
        ctx.policy.check_dm_entry(entry)
    else:
        ctx.policy.check_channel(
            str(entry["name"]),
            str(entry["channel"].get("name", "")),
            str(entry["channel"].get("id", "")),
            str(entry.get("team_slug", "")),
        )

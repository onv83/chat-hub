"""Fail-closed policy layer — a deterministic floor over the token's own permissions.

Enforced on every tool BEFORE any network call. Clamps are config-driven; an empty clamp means "no
restriction" (the user's own Mattermost permissions still apply). A policy-capable harness can narrow
further per session; this layer guarantees behaviour for a dumb client.

Matching is by BOTH the human display name and the URL slug, casefolded — so `MMCHAT_ALLOWED_CHANNELS`
accepts either "Общий канал" or its slug. The channel allowlist applies to named (public/private)
channels; DMs and group DMs have no name to allowlist and are gated by `MMCHAT_INCLUDE_DMS` instead.

When `MMCHAT_FAVORITES_FILE` is set, the live ChatHub `pinned` list becomes the authoritative scope:
only pinned Mattermost channels and DMs pass. The file is re-read when its mtime/size changes, so a
pin added or removed in ChatHub applies on the next tool call without restarting the server. The
favourites scope fails closed: a missing or never-valid source denies every channel and DM.
"""

from __future__ import annotations

from typing import Any

from .config import Config
from .errors import (
    ChannelNotAllowedError,
    DMsDisabledError,
    DMWriteDisabledError,
    TeamNotAllowedError,
    ValidationError,
    WriteChannelNotAllowedError,
    WriteDisabledError,
)
from .favorites import FavoriteSnapshot, FavoriteSource


def _key(value: object) -> str:
    return str(value or "").strip().casefold()


class Policy:
    """Holds the configured clamps and enforces them, fail-closed."""

    def __init__(self, config: Config) -> None:
        self._allowed_teams = config.allowed_teams
        self._allowed_channels = config.allowed_channels
        self._include_dms = config.include_dms
        self._read_only = config.read_only
        self._write_enabled = config.write_enabled
        self._dm_write_enabled = config.dm_write_enabled
        self._allowed_write_channels = config.allowed_write_channels
        self._favorites = (
            FavoriteSource(config.favorites_file, config.base_url)
            if config.favorites_file
            else None
        )

    # --- favourites ---------------------------------------------------------

    @property
    def favorites_active(self) -> bool:
        return self._favorites is not None

    @property
    def favorites_generation(self) -> int:
        """Changes only when the valid pinned identity set changes."""
        snapshot = self._favorites_snapshot()
        return snapshot.generation if snapshot is not None else 0

    def _favorites_snapshot(self) -> FavoriteSnapshot | None:
        return self._favorites.snapshot() if self._favorites is not None else None

    def favorites_status(self) -> FavoriteSnapshot | None:
        """Read-only status for diagnostics; no message content."""
        return self._favorites_snapshot()

    # --- reads ---------------------------------------------------------------

    def team_allowed(self, name: str, slug: str) -> bool:
        """Predicate form of `check_team` — for filtering team lists."""
        return not self._allowed_teams or self._match(self._allowed_teams, name, slug)

    def check_team(self, name: str, slug: str) -> None:
        if not self.team_allowed(name, slug):
            raise TeamNotAllowedError(
                f"team {name!r} is not in MMCHAT_ALLOWED_TEAMS — this agent is clamped to a team allowlist."
            )

    def channel_allowed(
        self,
        name: str,
        slug: str,
        channel_id: str | None = None,
        team_slug: str | None = None,
    ) -> bool:
        """Predicate form of `check_channel` — for filtering channel lists."""
        if self._favorites is not None:
            snapshot = self._favorites_snapshot()
            if snapshot is None or not snapshot.loaded:
                return False
            if _key(channel_id) and _key(channel_id) in snapshot.channel_ids:
                pass
            elif _key(team_slug) and _key(slug):
                if f"{_key(team_slug)}/{_key(slug)}" not in snapshot.channel_slugs:
                    return False
            else:
                return False
        return not self._allowed_channels or self._match(self._allowed_channels, name, slug)

    def check_channel(
        self,
        name: str,
        slug: str,
        channel_id: str | None = None,
        team_slug: str | None = None,
    ) -> None:
        if self.channel_allowed(name, slug, channel_id, team_slug):
            return
        if self._favorites is not None:
            raise ChannelNotAllowedError(
                f"channel {name!r} is not in the ChatHub favourites list — this agent is clamped to "
                "pinned Mattermost chats."
            )
        raise ChannelNotAllowedError(
            f"channel {name!r} is not in MMCHAT_ALLOWED_CHANNELS — this agent is clamped to a "
            "channel allowlist."
        )

    def dms_allowed(self) -> bool:
        if not self._include_dms:
            return False
        if self._favorites is not None:
            snapshot = self._favorites_snapshot()
            return bool(snapshot and snapshot.loaded and snapshot.dm_keys)
        return True

    def ensure_dms_allowed(self) -> None:
        """Block targeting a DM/group-DM when DMs are off or no favourite DM exists."""
        if not self._include_dms:
            raise DMsDisabledError(
                "direct messages are excluded (MMCHAT_INCLUDE_DMS=false) — this agent cannot read DMs."
            )
        if self._favorites is not None:
            snapshot = self._favorites_snapshot()
            if snapshot is None or not snapshot.loaded:
                raise DMsDisabledError(
                    "ChatHub favourites are unavailable — direct messages are denied (fail-closed)."
                )
            if not snapshot.dm_keys:
                raise DMsDisabledError(
                    "no direct messages are pinned in ChatHub favourites — DMs are denied."
                )

    def dm_allowed(
        self,
        *,
        username: str = "",
        channel_name: str = "",
        channel_id: str = "",
    ) -> bool:
        """True when this DM/group-DM identity is inside the active scope."""
        if not self._include_dms:
            return False
        if self._favorites is None:
            return True
        snapshot = self._favorites_snapshot()
        if snapshot is None or not snapshot.loaded:
            return False
        keys = {_key(username), _key(channel_name), _key(channel_id)} - {""}
        return bool(keys & snapshot.dm_keys)

    def check_dm(
        self,
        *,
        username: str = "",
        channel_name: str = "",
        channel_id: str = "",
    ) -> None:
        if self.dm_allowed(
            username=username,
            channel_name=channel_name,
            channel_id=channel_id,
        ):
            return
        if self._favorites is not None:
            raise DMsDisabledError(
                "this direct message is not in the ChatHub favourites list — the agent is clamped to "
                "pinned Mattermost chats."
            )
        raise DMsDisabledError("direct messages are disabled.")

    def dm_entry_allowed(self, entry: dict[str, Any]) -> bool:
        channel = entry.get("channel")
        channel = channel if isinstance(channel, dict) else {}
        return self.dm_allowed(
            username=str(entry.get("dm_partner_username") or ""),
            channel_name=str(channel.get("name") or ""),
            channel_id=str(channel.get("id") or ""),
        )

    def check_dm_entry(self, entry: dict[str, Any]) -> None:
        if self.dm_entry_allowed(entry):
            return
        channel = entry.get("channel")
        channel = channel if isinstance(channel, dict) else {}
        self.check_dm(
            username=str(entry.get("dm_partner_username") or ""),
            channel_name=str(channel.get("name") or ""),
            channel_id=str(channel.get("id") or ""),
        )

    # --- writes (Tier 2) -----------------------------------------------------

    def ensure_write_enabled(self) -> None:
        """Block any write unless writes are on and read-only is off."""
        if self._read_only:
            raise WriteDisabledError("writes are disabled (MMCHAT_READ_ONLY=true).")
        if not self._write_enabled:
            raise WriteDisabledError(
                "writes are disabled (set MMCHAT_WRITE_ENABLED=true to allow)."
            )

    def check_write_channel(self, name: str, slug: str) -> None:
        """Full write gate for posting to a named channel: master write switch + write-scope clamp."""
        self.ensure_write_enabled()
        if self._allowed_write_channels and not self._match(
            self._allowed_write_channels, name, slug
        ):
            raise WriteChannelNotAllowedError(
                f"channel {name!r} is not in MMCHAT_ALLOWED_WRITE_CHANNELS — writing there is blocked."
            )

    def ensure_dm_write_enabled(self) -> None:
        """Block sending a DM unless writes AND the separate DM-write gate are both on."""
        self.ensure_write_enabled()
        if not self._dm_write_enabled:
            raise DMWriteDisabledError(
                "sending direct messages is disabled (set MMCHAT_DM_WRITE_ENABLED=true to allow)."
            )

    # --- helpers -------------------------------------------------------------

    @staticmethod
    def _match(allowlist: frozenset[str], name: str, slug: str) -> bool:
        return name.casefold() in allowlist or slug.casefold() in allowlist


def validate_wire_id(value: str, kind: str) -> str:
    """Validate an id that will be spliced into a REST path (channel/team/user/post id).

    Mattermost ids are short opaque `[a-z0-9]` strings; we don't pin the exact charset, but we reject
    anything that could break out of the path (`/`, `..`, whitespace, control chars) — defense in
    depth even though ids come from Mattermost, not the user.
    """
    v = value.strip()
    if not v:
        raise ValidationError(f"{kind} id is empty.")
    if len(v) > 100 or "/" in v or ".." in v or any(c.isspace() or ord(c) < 32 for c in v):
        raise ValidationError(f"{kind} id has an unexpected shape: {v!r}")
    return v

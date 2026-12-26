"""Per-process runtime context: the client + config + policy + the current user, plus the caches
and channel enumeration shared by every tool.

Built once in `server.main()` after the token is validated (whoami). Reused across tool calls (MCP
stdio is serial). Caches things that rarely change within a session (teams, user display names, the
channel membership index); it does NOT cache live unread counts — those come fresh from the channel
member objects each time `channel_index()` is called.

`[verify in recon]` markers flag the two wire behaviours to confirm live against 10.11: (1) that the
per-team channel list includes the user's team-less DM/GM channels, and (2) that the per-team channel
members list carries those DM/GM members (for the unread math).
"""

from __future__ import annotations

from typing import Any

from .config import Config
from .mattermost import models
from .mattermost.client import MattermostClient
from .policy import Policy


class Context:
    """Holds the client, config, policy, the current user, and shared caches."""

    def __init__(
        self, config: Config, policy: Policy, client: MattermostClient, me: dict[str, Any]
    ) -> None:
        self.config = config
        self.policy = policy
        self.client = client
        self.me = me
        self._teams: list[dict[str, Any]] | None = None
        self._team_name: dict[str, str] = {}
        self._team_slug: dict[str, str] = {}
        self._user_names: dict[str, str] = {}
        self._user_usernames: dict[str, str] = {}
        self._channel_index: list[dict[str, Any]] | None = None
        self._favorites_generation = 0

    # --- identity ------------------------------------------------------------

    @property
    def my_user_id(self) -> str:
        return str(self.me.get("id", ""))

    @property
    def my_username(self) -> str:
        return str(self.me.get("username", ""))

    @property
    def tzname(self) -> str:
        return models.resolve_timezone(self.me)

    @property
    def mention_keys(self) -> list[str]:
        return models.mention_keys_of(self.me)

    # --- teams ---------------------------------------------------------------

    def teams(self) -> list[dict[str, Any]]:
        """My teams, filtered by the team allowlist. Cached for the process lifetime."""
        if self._teams is None:
            raw = self.client.get("/users/me/teams")
            teams = raw if isinstance(raw, list) else []
            self._teams = [
                t
                for t in teams
                if self.policy.team_allowed(str(t.get("display_name", "")), str(t.get("name", "")))
            ]
            for (
                t
            ) in teams:  # name map covers all teams so a channel's team resolves even if clamped
                self._team_name[str(t.get("id"))] = str(
                    t.get("display_name") or t.get("name") or ""
                )
                self._team_slug[str(t.get("id"))] = str(t.get("name") or "")
        return self._teams

    def team_name(self, team_id: str) -> str | None:
        if not team_id:
            return None
        if team_id not in self._team_name:
            self.teams()
        return self._team_name.get(team_id)

    # --- channels ------------------------------------------------------------

    def channel_index(self, refresh: bool = False) -> list[dict[str, Any]]:
        """All my channels (incl. DMs/GMs), one entry each, deduped across teams.

        Each entry: {channel, team_id, team_name, member, is_dm, name}. `member` carries the live
        unread math (msg_count / mention_count / last_viewed_at). DMs appear under each team on the
        wire; we keep the first and null their team.
        """
        if self._channel_index is not None and not refresh:
            if not self.policy.favorites_active:
                return self._channel_index
            if self.policy.favorites_generation == self._favorites_generation:
                return self._channel_index
            refresh = True

        seen: dict[str, dict[str, Any]] = {}
        dm_partner_ids: set[str] = set()
        for team in self.teams():
            team_id = str(team.get("id"))
            channels = self.client.get(f"/users/me/teams/{team_id}/channels")
            members_raw = self.client.get(f"/users/me/teams/{team_id}/channels/members")
            members = {
                str(m.get("channel_id")): m
                for m in (members_raw if isinstance(members_raw, list) else [])
            }
            for ch in channels if isinstance(channels, list) else []:
                cid = str(ch.get("id"))
                if cid in seen:
                    continue
                is_dm = models.is_dm_type(str(ch.get("type")))
                entry = {
                    "channel": ch,
                    "team_id": "" if is_dm else team_id,
                    "team_name": None if is_dm else self.team_name(team_id),
                    "team_slug": "" if is_dm else self._team_slug.get(team_id, ""),
                    "member": members.get(cid),
                    "is_dm": is_dm,
                    "name": ch.get("display_name") or ch.get("name") or "",
                }
                if str(ch.get("type")) == "D":
                    partner = self._dm_partner_id(str(ch.get("name", "")))
                    if partner:
                        dm_partner_ids.add(partner)
                        entry["dm_partner_id"] = partner
                seen[cid] = entry

        if dm_partner_ids:
            names = self.bulk_user_names(sorted(dm_partner_ids))
            for entry in seen.values():
                pid = entry.get("dm_partner_id")
                if pid:
                    entry["name"] = names.get(str(pid), entry["name"])
                    username = self._user_usernames.get(str(pid))
                    if username:
                        entry["dm_partner_username"] = username

        self._channel_index = list(seen.values())
        if self.policy.favorites_active:
            self._favorites_generation = self.policy.favorites_generation
        return self._channel_index

    def _dm_partner_id(self, dm_name: str) -> str | None:
        """A direct channel's wire name is 'userIdA__userIdB'; return the other party (or me for a
        self-DM)."""
        parts = dm_name.split("__")
        if len(parts) != 2:
            return None
        a, b = parts
        if a == self.my_user_id:
            return b
        if b == self.my_user_id:
            return a
        return a  # neither is me (shouldn't happen) — best effort

    # --- users ---------------------------------------------------------------

    def user_name(self, user_id: str) -> str:
        """Display name for a user id, cached. Falls back to the id on a lookup failure."""
        if not user_id:
            return "unknown"
        if user_id not in self._user_names:
            try:
                user = self.client.get(f"/users/{user_id}")
                self._user_names[user_id] = (
                    models.user_display(user) if isinstance(user, dict) else user_id
                )
                if isinstance(user, dict) and user.get("username"):
                    self._user_usernames[user_id] = str(user["username"])
            except Exception:
                return user_id
        return self._user_names[user_id]

    def bulk_user_names(self, user_ids: list[str]) -> dict[str, str]:
        """Resolve many user ids to display names in one request (POST /users/ids), cached."""
        missing = [uid for uid in user_ids if uid and uid not in self._user_names]
        if missing:
            try:
                users = self.client.post("/users/ids", missing)
            except Exception:
                users = []
            for user in users if isinstance(users, list) else []:
                if isinstance(user, dict) and user.get("id"):
                    uid = str(user["id"])
                    self._user_names[uid] = models.user_display(user)
                    if user.get("username"):
                        self._user_usernames[uid] = str(user["username"])
        return {uid: self._user_names.get(uid, uid) for uid in user_ids}

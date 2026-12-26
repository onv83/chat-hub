"""Dynamic access scope sourced from the user's live ChatHub favourites.

ChatHub keeps its favourite chats in ``%APPDATA%\\ChatHub\\config.json`` under
``pinned``.  Only records with ``serviceId == "mm"`` are considered here; no
message text, tokens, or service credentials are read.

The source is intentionally fail-closed: a missing, unreadable, or invalid
file yields an unloaded snapshot, which the policy layer treats as "deny all".
Three short retries absorb a transient partial write by ChatHub; a source that
stays invalid does not preserve an old grant.  A valid change, including an
empty ``pinned`` list, replaces the previous scope on the next check.

This module is pure parsing plus a small reader.  It performs no network I/O.
"""

from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import dataclass, replace
from pathlib import Path
from urllib.parse import unquote, urlsplit

_SERVICE = "mm"
_READ_ATTEMPTS = 3
_RETRY_DELAY_SECONDS = 0.01


def _key(value: object) -> str:
    return str(value or "").strip().casefold()


@dataclass(frozen=True)
class FavoriteSnapshot:
    """The parsed allowlist.  Empty sets with ``loaded=True`` mean "deny all"."""

    channel_ids: frozenset[str] = frozenset()
    channel_slugs: frozenset[str] = frozenset()  # "team-slug/channel-slug"
    dm_keys: frozenset[str] = frozenset()
    loaded: bool = False
    error: str | None = None
    io_error: bool = False
    generation: int = 0
    mtime_ns: int | None = None
    size: int | None = None


def _same_origin(url: str, base_url: str) -> bool:
    try:
        a, b = urlsplit(url), urlsplit(base_url)
    except ValueError:
        return False
    return bool(a.scheme and a.netloc) and a.scheme == b.scheme and a.netloc == b.netloc


def _parse(path: str, base_url: str, *, mtime_ns: int, size: int) -> FavoriteSnapshot:
    try:
        raw = Path(path).read_text(encoding="utf-8")
    except OSError as exc:
        return FavoriteSnapshot(
            error=f"favourites file unavailable: {type(exc).__name__}",
            io_error=True,
            mtime_ns=mtime_ns,
            size=size,
        )

    try:
        data = json.loads(raw)
    except ValueError:
        return FavoriteSnapshot(
            error="favourites file is not valid JSON", mtime_ns=mtime_ns, size=size
        )

    if not isinstance(data, dict) or not isinstance(data.get("pinned"), list):
        return FavoriteSnapshot(
            error="favourites file has no pinned list", mtime_ns=mtime_ns, size=size
        )

    channel_ids: set[str] = set()
    channel_slugs: set[str] = set()
    dm_keys: set[str] = set()
    for pin in data["pinned"]:
        if not isinstance(pin, dict) or str(pin.get("serviceId") or "") != _SERVICE:
            continue
        url = str(pin.get("url") or "")
        if not _same_origin(url, base_url):
            continue

        try:
            parts = [unquote(p) for p in urlsplit(url).path.split("/") if p]
        except ValueError:
            continue
        # ChatHub's own MM matcher accepts exactly /<team>/<channels|messages>/<token>.
        if len(parts) != 3 or parts[1] not in ("channels", "messages"):
            continue
        team, kind, token = parts[0].casefold(), parts[1], parts[2]
        if not token:
            continue

        if kind == "channels":
            # Canonical identities only: the opaque channel ID (globally unique)
            # or team-slug + channel-slug.  The display title is never an alias.
            channel_ids.add(token.casefold())
            if team:
                channel_slugs.add(f"{team}/{token.casefold()}")
            continue

        # DM: @username is the canonical identity; a group DM's channel name/id
        # is the only address ChatHub exposes.  Titles are not aliases.
        if token.startswith("@"):
            username = token[1:].strip().casefold()
            if username:
                dm_keys.add(username)
        else:
            dm_keys.add(token.casefold())

    return FavoriteSnapshot(
        channel_ids=frozenset(channel_ids),
        channel_slugs=frozenset(channel_slugs),
        dm_keys=frozenset(dm_keys),
        loaded=True,
        mtime_ns=mtime_ns,
        size=size,
    )


class FavoriteSource:
    """Read ChatHub favourites on every policy check.

    The file is small; reading it each time avoids granting indefinitely on a
    stale mtime/size pair.  The MCP stdio server is serial, but a lock keeps the
    reader safe if a future transport serves calls concurrently.
    """

    def __init__(self, path: str, base_url: str) -> None:
        self._path = path
        self._base_url = base_url
        self._lock = threading.Lock()
        self._snapshot: FavoriteSnapshot | None = None
        self._generation = 0
        self._identity: tuple[frozenset[str], frozenset[str], frozenset[str]] | None = None

    @property
    def path(self) -> str:
        return self._path

    def snapshot(self) -> FavoriteSnapshot:
        with self._lock:
            try:
                stat = os.stat(self._path)
            except OSError as exc:
                # A deleted source must not preserve an old grant.
                denied = FavoriteSnapshot(
                    error=f"favourites file unavailable: {type(exc).__name__}",
                    generation=self._generation,
                )
                self._snapshot = denied
                return denied

            last: FavoriteSnapshot | None = None
            for attempt in range(_READ_ATTEMPTS):
                last = _parse(
                    self._path,
                    self._base_url,
                    mtime_ns=stat.st_mtime_ns,
                    size=stat.st_size,
                )
                if last.loaded:
                    identity = (last.channel_ids, last.channel_slugs, last.dm_keys)
                    if self._identity is not None and identity != self._identity:
                        self._generation += 1
                    self._identity = identity
                    last = replace(last, generation=self._generation)
                    self._snapshot = last
                    return last
                if attempt + 1 < _READ_ATTEMPTS:
                    time.sleep(_RETRY_DELAY_SECONDS)

            # Any invalid source denies every chat.  The retries above absorb a
            # transient partial write; a source that stays invalid is not a
            # reason to preserve an old grant.
            self._snapshot = last
            if last is None:
                return FavoriteSnapshot(error="favourites unavailable", generation=self._generation)
            return replace(last, generation=self._generation)

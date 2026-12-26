"""Fail-closed policy derived from ChatHub's favourite-chat metadata."""

from __future__ import annotations

import json
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlparse

_GUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_GUID_RE = re.compile(rf"^{_GUID}$", re.IGNORECASE)
_GROUP_CHAT_ID_RE = re.compile(rf"^(?P<left>0|[1-9]\d*)/(?P<middle>0|[1-9]\d*)/(?P<guid>{_GUID})$", re.IGNORECASE)
_ALLOWED_HOSTS = {"telemost.yandex.ru", "telemost.360.yandex.ru"}
_MAX_CONFIG_BYTES = 1024 * 1024


class ConfigPolicyError(ValueError):
    """The current ChatHub configuration cannot safely authorize a request."""


@dataclass(frozen=True)
class FavoritePolicy:
    allowed_chat_ids: frozenset[str]
    favorites: tuple[tuple[str, str], ...]

    def allows(self, chat_id: str) -> bool:
        return isinstance(chat_id, str) and chat_id in self.allowed_chat_ids


def _guid(value: object, *, field: str) -> str:
    if not isinstance(value, str) or not _GUID_RE.fullmatch(value):
        raise ConfigPolicyError(f"invalid {field}")
    return value.lower()


def _pin_chat_id(raw_url: object, self_guid: str) -> str:
    if not isinstance(raw_url, str):
        raise ConfigPolicyError("favourite url is missing")

    parsed = urlparse(raw_url)
    if parsed.scheme != "https" or parsed.hostname not in _ALLOWED_HOSTS:
        raise ConfigPolicyError("favourite url has an untrusted origin")
    if parsed.query or parsed.fragment:
        raise ConfigPolicyError("favourite url has unsupported query or fragment")
    if parsed.username is not None or parsed.password is not None or parsed.port is not None:
        raise ConfigPolicyError("favourite url has an invalid authority")

    path = parsed.path.rstrip("/")
    if path.startswith("/chats/"):
        encoded_id = path[len("/chats/"):]
        if not encoded_id or "/" in encoded_id:
            raise ConfigPolicyError("invalid group-chat path")
        match = _GROUP_CHAT_ID_RE.fullmatch(unquote(encoded_id))
        if not match:
            raise ConfigPolicyError("invalid group-chat id")
        return f"{match.group('left')}/{match.group('middle')}/{match.group('guid').lower()}"

    if path.startswith("/user/"):
        peer_guid = _guid(path[len("/user/"):], field="direct-chat peer")
        if peer_guid == self_guid:
            raise ConfigPolicyError("direct-chat peer equals current user")
        return "_".join(sorted((self_guid, peer_guid)))

    raise ConfigPolicyError("unsupported favourite url")


def _no_duplicate_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    document: dict[str, object] = {}
    for key, value in pairs:
        if key in document:
            raise ConfigPolicyError("duplicate JSON key")
        document[key] = value
    return document


def _is_link_or_reparse(info: os.stat_result) -> bool:
    if stat.S_ISLNK(info.st_mode):
        return True
    attributes = getattr(info, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    return bool(reparse_flag and attributes & reparse_flag)


def _read_config_bytes(config_path: Path) -> bytes:
    """Read one regular file, refusing symlinks, reparse points and swapped paths."""
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = os.open(config_path, flags)
    except OSError:
        raise ConfigPolicyError("ChatHub configuration is unavailable") from None
    try:
        opened = os.fstat(descriptor)
        if not stat.S_ISREG(opened.st_mode):
            raise ConfigPolicyError("ChatHub configuration is not a regular file")
        try:
            entry = os.lstat(config_path)
        except OSError:
            raise ConfigPolicyError("ChatHub configuration is unavailable") from None
        if _is_link_or_reparse(entry):
            raise ConfigPolicyError("ChatHub configuration path is redirected")
        # The whole ancestor chain must be real directories: a junction higher up
        # redirects the profile just as effectively as a link on the file itself.
        for ancestor in config_path.parents:
            try:
                info = os.lstat(ancestor)
            except OSError:
                raise ConfigPolicyError("ChatHub configuration is unavailable") from None
            if _is_link_or_reparse(info):
                raise ConfigPolicyError("ChatHub configuration path is redirected")
        if (entry.st_dev, entry.st_ino) != (opened.st_dev, opened.st_ino):
            raise ConfigPolicyError("ChatHub configuration changed while opening")
        chunks: list[bytes] = []
        remaining = _MAX_CONFIG_BYTES + 1
        while remaining > 0:
            chunk = os.read(descriptor, min(remaining, 65536))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)
    finally:
        os.close(descriptor)


def read_config_document(config_path: Path) -> dict[str, object]:
    """Read and structurally validate the profile before anything else happens."""
    raw = _read_config_bytes(config_path)
    if len(raw) > _MAX_CONFIG_BYTES:
        raise ConfigPolicyError("ChatHub configuration is too large")
    try:
        document = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_duplicate_keys)
    except ConfigPolicyError:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ConfigPolicyError("ChatHub configuration is unavailable") from exc

    if not isinstance(document, dict) or not isinstance(document.get("pinned"), list):
        raise ConfigPolicyError("ChatHub configuration has no valid pinned list")
    return document


def load_policy(config_path: Path, self_guid: str) -> FavoritePolicy:
    """Read the current config exactly once and build an immutable authorization snapshot."""

    canonical_self = _guid(self_guid, field="current-user guid")
    document = read_config_document(config_path)

    allowed: set[str] = set()
    favorites: list[tuple[str, str]] = []
    for pin in document["pinned"]:
        if not isinstance(pin, dict):
            raise ConfigPolicyError("invalid pinned entry")
        if pin.get("serviceId") != "ydx":
            continue
        chat_id = _pin_chat_id(pin.get("url"), canonical_self)
        title = pin.get("title", "")
        if not isinstance(title, str):
            raise ConfigPolicyError("favourite title is invalid")
        allowed.add(chat_id)
        favorites.append((chat_id, title.strip()))

    return FavoritePolicy(frozenset(allowed), tuple(favorites))

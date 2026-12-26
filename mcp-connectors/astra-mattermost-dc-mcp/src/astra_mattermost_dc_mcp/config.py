"""Environment-variable configuration, loaded and validated at startup.

12-factor: every environment-varying value comes from an env var. Fails loudly on a missing/invalid
value (`ConfigError` naming the variable). TLS verification is always on; `MMCHAT_CA_BUNDLE` only
*relocates* the trust anchor, it never disables verification.

SECURITY BOUNDARY: this module deliberately does **not** read the token. The secret lives in the OS
keychain and is owned solely by `credentials.py` (its one env fallback, `MMCHAT_TOKEN`, is read there
too). Keeping the secret out of `config.py` means `repr(config)` / a traceback showing config in
locals can never leak it. See `.env.example` for the full contract and `SECURITY.md` for the model.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from urllib.parse import urlsplit

from .errors import ConfigError

_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off", ""})
_LOG_LEVELS = frozenset({"debug", "info", "warning", "warn", "error"})


@dataclass(frozen=True)
class Config:
    """Immutable, validated runtime configuration. No secret is stored here (see module docstring)."""

    base_url: str  # normalized to https://host[:port], no path, no user-info
    verify: str | bool  # True (OS trust store) or a path to a CA bundle
    timeout_seconds: float
    log_level: str
    max_results: int

    # Credential locator (NOT the secret): where credentials.py looks in the keychain.
    keyring_service: str
    account: str  # "" -> the single "default" identity

    # Read policy (fail-closed; casefolded for case-insensitive name/slug matching).
    read_only: bool
    allowed_teams: frozenset[str]
    allowed_channels: frozenset[str]
    include_dms: bool
    favorites_file: str

    # Write policy (off by default).
    write_enabled: bool
    dm_write_enabled: bool
    allowed_write_channels: frozenset[str]

    @property
    def writes_registerable(self) -> bool:
        """True when write tools should be registered at all (write master on AND not read-only)."""
        return self.write_enabled and not self.read_only

    @property
    def dm_writes_registerable(self) -> bool:
        """True when `mmchat_send_dm` should be registered (writes on AND the separate DM gate on)."""
        return self.writes_registerable and self.dm_write_enabled

    @property
    def keyring_account(self) -> str:
        """The keychain username: the configured account or the single default identity."""
        return self.account or "default"


def _require(env: Mapping[str, str], key: str) -> str:
    value = env.get(key, "").strip()
    if not value:
        raise ConfigError(f"{key} is required but not set.")
    return value


def _normalize_base_url(raw: str) -> str:
    """Accept a bare host or https URL; return scheme://host[:port]. Fail closed on downgrade/confusion.

    The scheme must be https (TLS is never optional) and the authority must carry no user-info: the
    `name@host` form parses with an *effective* host that differs from the apparent one and could send
    the Bearer to a masked destination. The host itself is not pinned (12-factor).
    """
    candidate = raw.strip()
    if "://" not in candidate:
        candidate = f"https://{candidate}"
    parts = urlsplit(candidate)
    if parts.scheme != "https":
        # Echo only the scheme, never the raw URL — it may carry an embedded credential.
        raise ConfigError(
            f"MMCHAT_BASE_URL must use https, not {parts.scheme or '(none)'!r} (TLS is never optional)."
        )
    if parts.username or parts.password or "@" in parts.netloc:
        raise ConfigError(
            "MMCHAT_BASE_URL must not contain user-info before the host — the 'name@host' form can "
            "mask the real destination host (and would leak any embedded credential)."
        )
    host = parts.hostname
    if not host:
        raise ConfigError("MMCHAT_BASE_URL has no host.")
    try:
        port = parts.port
    except ValueError as exc:
        raise ConfigError("MMCHAT_BASE_URL has an invalid port (must be 0-65535).") from exc
    authority = f"[{host}]" if ":" in host else host  # re-bracket an IPv6 literal
    port_suffix = f":{port}" if port else ""
    return f"https://{authority}{port_suffix}"


def _parse_bool(env: Mapping[str, str], key: str, default: bool) -> bool:
    raw = env.get(key)
    if raw is None:
        return default
    value = raw.strip().lower()
    if value in _TRUE_VALUES:
        return True
    if value in _FALSE_VALUES:
        return default if value == "" else False
    raise ConfigError(f"{key} must be true or false (got {raw!r}).")


def _parse_float(env: Mapping[str, str], key: str, default: float) -> float:
    raw = env.get(key)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise ConfigError(f"{key} must be a number of seconds (got {raw!r}).") from exc
    if value <= 0 or value > 300:
        raise ConfigError(f"{key} must be in (0, 300] seconds (got {value}).")
    return value


def _parse_int(env: Mapping[str, str], key: str, default: int, minimum: int, maximum: int) -> int:
    raw = env.get(key)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{key} must be an integer (got {raw!r}).") from exc
    if not (minimum <= value <= maximum):
        raise ConfigError(f"{key} must be between {minimum} and {maximum} (got {value}).")
    return value


def _parse_csv_set(env: Mapping[str, str], key: str) -> frozenset[str]:
    """Parse a comma-separated allowlist into a casefolded set; empty string -> empty set (no clamp)."""
    raw = env.get(key, "")
    return frozenset(item.strip().casefold() for item in raw.split(",") if item.strip())


def load_config(env: Mapping[str, str] | None = None) -> Config:
    """Read and validate configuration from the environment. Raises `ConfigError` on any problem."""
    e: Mapping[str, str] = os.environ if env is None else env

    log_level = e.get("MMCHAT_LOG_LEVEL", "info").strip().lower() or "info"
    if log_level not in _LOG_LEVELS:
        raise ConfigError(
            f"MMCHAT_LOG_LEVEL must be one of debug|info|warning|error (got {log_level!r})."
        )

    ca_bundle = e.get("MMCHAT_CA_BUNDLE", "").strip()
    verify: str | bool = True
    if ca_bundle:
        if not os.path.isfile(ca_bundle):
            raise ConfigError(f"MMCHAT_CA_BUNDLE points to a missing file: {ca_bundle}")
        verify = ca_bundle

    return Config(
        base_url=_normalize_base_url(_require(e, "MMCHAT_BASE_URL")),
        verify=verify,
        timeout_seconds=_parse_float(e, "MMCHAT_TIMEOUT_SECONDS", 30.0),
        log_level="warning" if log_level == "warn" else log_level,
        max_results=_parse_int(e, "MMCHAT_MAX_RESULTS", 50, minimum=1, maximum=200),
        keyring_service=e.get("MMCHAT_KEYRING_SERVICE", "").strip() or "astra-mattermost-dc-mcp",
        account=e.get("MMCHAT_ACCOUNT", "").strip(),
        read_only=_parse_bool(e, "MMCHAT_READ_ONLY", True),
        allowed_teams=_parse_csv_set(e, "MMCHAT_ALLOWED_TEAMS"),
        allowed_channels=_parse_csv_set(e, "MMCHAT_ALLOWED_CHANNELS"),
        include_dms=_parse_bool(e, "MMCHAT_INCLUDE_DMS", True),
        favorites_file=e.get("MMCHAT_FAVORITES_FILE", "").strip(),
        write_enabled=_parse_bool(e, "MMCHAT_WRITE_ENABLED", False),
        dm_write_enabled=_parse_bool(e, "MMCHAT_DM_WRITE_ENABLED", False),
        allowed_write_channels=_parse_csv_set(e, "MMCHAT_ALLOWED_WRITE_CHANNELS"),
    )

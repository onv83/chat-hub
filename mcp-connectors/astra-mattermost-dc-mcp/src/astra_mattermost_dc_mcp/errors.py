"""Typed exceptions. Each carries one short, actionable, user-facing sentence.

The token is NEVER placed in any error message produced here or anywhere else. Transport and HTTP
failures are translated into these types by `mattermost/client.py`; policy violations are raised by
`policy.py` before any network call; credential problems by `credentials.py`.
"""

from __future__ import annotations


class MMChatError(Exception):
    """Base class for every error this package raises."""


class ConfigError(MMChatError):
    """A required environment variable is missing or invalid. Raised at startup, names the variable."""


class CredentialError(MMChatError):
    """No usable token is stored (or the keychain backend failed). Tells the user to run `login`."""


class AuthError(MMChatError):
    """Mattermost rejected the token (401): the session expired or the token was revoked."""


class ConnectionError(MMChatError):
    """Mattermost was unreachable (DNS/TLS/timeout/transport). Fail closed — never fall through."""


class ApiError(MMChatError):
    """Mattermost returned a non-2xx response that isn't an auth failure."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class ValidationError(MMChatError):
    """The caller passed an invalid argument (bad id shape, missing required target, etc.)."""


class NotFoundError(MMChatError):
    """The requested channel / user / post / DM does not exist or isn't visible to this user."""


class AmbiguousError(MMChatError):
    """A human name matched more than one thing — we never guess. Carries the candidates.

    ``candidates`` is a list of flat dicts the tool returns to the caller so a human (or the agent)
    can pick; the message names the ambiguous term.
    """

    def __init__(self, message: str, *, candidates: list[dict[str, object]]) -> None:
        super().__init__(message)
        self.candidates = candidates


# --- policy (fail-closed) ----------------------------------------------------


class PolicyError(MMChatError):
    """Base for a fail-closed policy rejection (raised before any network call)."""


class TeamNotAllowedError(PolicyError):
    """The target team is outside MMCHAT_ALLOWED_TEAMS."""


class ChannelNotAllowedError(PolicyError):
    """The target channel is outside MMCHAT_ALLOWED_CHANNELS."""


class DMsDisabledError(PolicyError):
    """A DM/group-DM was targeted but MMCHAT_INCLUDE_DMS is false."""


class WriteDisabledError(PolicyError):
    """A write was attempted while writes are off (MMCHAT_READ_ONLY / MMCHAT_WRITE_ENABLED)."""


class DMWriteDisabledError(PolicyError):
    """A DM send was attempted while MMCHAT_DM_WRITE_ENABLED is false."""


class WriteChannelNotAllowedError(PolicyError):
    """A write targeted a channel outside MMCHAT_ALLOWED_WRITE_CHANNELS."""

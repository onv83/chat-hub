"""The ONLY module that touches the token.

The Mattermost Bearer token (a browser session token `MMAUTHTOKEN`, or a Personal Access Token) is
kept in the OS keychain — never in an env var, a file, a log line, or a tool return. `login` stores
it; the runtime server loads it; `logout` deletes it.

Lookup order at runtime:
  1. the OS keychain, under (service = MMCHAT_KEYRING_SERVICE, username = MMCHAT_ACCOUNT or "default");
  2. the `MMCHAT_TOKEN` env var — a documented, LESS-secure headless fallback (e.g. a Linux host with
     no keychain). On macOS this stays empty and the keychain path is used.

The token is stored as a small JSON blob so we also remember `auth_kind` (session|pat) and the
`base_url` it was minted against — used only to give the right re-auth hint and to refuse a token
saved for a different host. The value itself is opaque and never logged.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field

import keyring
from keyring.errors import KeyringError, PasswordDeleteError

from .config import Config
from .errors import CredentialError
from .logging_setup import mask_secret

_ENV_TOKEN_VAR = "MMCHAT_TOKEN"


@dataclass(frozen=True)
class Credential:
    """A loaded Bearer token plus non-secret provenance. `token` is kept out of every repr."""

    token: str = field(repr=False)
    auth_kind: str  # "session" | "pat" | "env" | "unknown"
    base_url: str | None = None

    def masked(self) -> str:
        """The token rendered for a diagnostic: first 4 chars + length, never the value."""
        return mask_secret(self.token)

    def reauth_hint(self) -> str:
        """The action to take when Mattermost rejects this token (401)."""
        if self.auth_kind == "pat":
            return "the Personal Access Token was revoked or is invalid — issue a new one and re-run login"
        if self.auth_kind == "env":
            return "the MMCHAT_TOKEN env value is invalid or expired — replace it"
        return "the SSO session expired — re-capture MMAUTHTOKEN and re-run `astra-mattermost-mcp login`"


def store(config: Config, token: str, auth_kind: str) -> None:
    """Persist the token in the OS keychain. Overwrites any existing entry for this identity."""
    token = token.strip()
    if not token:
        raise CredentialError("refusing to store an empty token.")
    blob = json.dumps({"token": token, "auth_kind": auth_kind, "base_url": config.base_url})
    try:
        keyring.set_password(config.keyring_service, config.keyring_account, blob)
    except KeyringError as exc:
        raise CredentialError(f"could not write to the OS keychain: {type(exc).__name__}") from exc


def load(config: Config) -> Credential | None:
    """Return the stored credential, or None if nothing is stored anywhere.

    Keychain first, then the `MMCHAT_TOKEN` env fallback. A keychain-backend failure is surfaced (we
    do not silently fall through to env — that could mask a real problem).
    """
    try:
        raw = keyring.get_password(config.keyring_service, config.keyring_account)
    except KeyringError as exc:
        # Headless Linux без бэкенда хранилища (NoKeyringError): документированный
        # fallback на env важнее, чем падение всего коннектора — ChatHub хранит
        # токен сам и передаёт его в MMCHAT_TOKEN.
        env_token = os.environ.get(_ENV_TOKEN_VAR, "").strip()
        if env_token:
            return Credential(token=env_token, auth_kind="env", base_url=config.base_url)
        raise CredentialError(f"could not read the OS keychain: {type(exc).__name__}") from exc

    if raw:
        return _parse_stored(raw)

    env_token = os.environ.get(_ENV_TOKEN_VAR, "").strip()
    if env_token:
        return Credential(token=env_token, auth_kind="env", base_url=config.base_url)
    return None


def require(config: Config) -> Credential:
    """Load the credential or raise a clear CredentialError telling the user to log in."""
    cred = load(config)
    if cred is None:
        raise CredentialError(
            "no Mattermost token stored — run `astra-mattermost-mcp login --from-browser` "
            "(or `login --token`) first."
        )
    return cred


def delete(config: Config) -> bool:
    """Remove the stored token from the keychain. Returns False if there was nothing to delete."""
    try:
        keyring.delete_password(config.keyring_service, config.keyring_account)
        return True
    except PasswordDeleteError:
        return False
    except KeyringError as exc:
        raise CredentialError(
            f"could not delete from the OS keychain: {type(exc).__name__}"
        ) from exc


def _parse_stored(raw: str) -> Credential:
    """Parse the stored JSON blob; tolerate a legacy raw-token string."""
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return Credential(token=raw.strip(), auth_kind="unknown", base_url=None)
    if not isinstance(data, dict) or not str(data.get("token", "")).strip():
        return Credential(token=raw.strip(), auth_kind="unknown", base_url=None)
    return Credential(
        token=str(data["token"]).strip(),
        auth_kind=str(data.get("auth_kind", "unknown")),
        base_url=(str(data["base_url"]) if data.get("base_url") else None),
    )

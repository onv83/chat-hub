"""Command-line entry point.

  astra-mattermost-mcp                 → run the MCP server over stdio (what the MCP client launches)
  astra-mattermost-mcp serve           → same, explicit
  astra-mattermost-mcp login [...]     → store a token in the OS keychain (human-run)
  astra-mattermost-mcp logout          → revoke the session + delete it from the keychain
  astra-mattermost-mcp status          → report whether a valid token is stored (never prints it)

The token is typed into a HIDDEN prompt (getpass) by a human — never a command-line argument (which
would land in shell history / the process table) and never through the AI. `login` validates the
token against `GET /users/me` before storing it.
"""

from __future__ import annotations

import argparse
import getpass
import os
import sys
from pathlib import Path

from . import credentials
from .config import load_config
from .errors import MMChatError
from .mattermost import client as mm_client
from .mattermost import models


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    command = args[0] if args and not args[0].startswith("-") else "serve"
    rest = args[1:] if args and not args[0].startswith("-") else args

    if command == "serve":
        from .server import main as serve_main

        serve_main()
        return 0

    _load_dotenv()
    try:
        if command == "login":
            return _login(rest)
        if command == "logout":
            return _logout()
        if command == "status":
            return _status()
    except MMChatError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print(f"unknown command {command!r} (use: serve | login | logout | status)", file=sys.stderr)
    return 2


def _login(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="astra-mattermost-mcp login")
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--from-browser",
        action="store_true",
        help="store a browser SESSION token (MMAUTHTOKEN from DevTools → Cookies) — the default",
    )
    group.add_argument(
        "--token",
        action="store_true",
        help="store a Personal Access Token instead of a session token",
    )
    opts = parser.parse_args(argv)
    auth_kind = "pat" if opts.token else "session"

    config = load_config()
    prompt = (
        "Paste your Personal Access Token: "
        if auth_kind == "pat"
        else "Paste your MMAUTHTOKEN session token (DevTools → Application → Cookies): "
    )
    token = getpass.getpass(prompt).strip()
    if not token:
        print("error: no token entered.", file=sys.stderr)
        return 1

    user = mm_client.fetch_me(config, token)  # validates or raises AuthError/ConnectionError
    credentials.store(config, token, auth_kind)
    print(
        f"logged in to {config.base_url} as {models.user_display(user)} "
        f"(@{user.get('username')}) — token stored in the keychain [{auth_kind}]."
    )
    return 0


def _logout() -> int:
    config = load_config()
    cred = credentials.load(config)
    if cred is None:
        print("nothing to do — no token stored.")
        return 0
    mm_client.revoke_session(config, cred.token)  # best-effort server-side revoke
    deleted = credentials.delete(config)
    print(
        "logged out — session revoked and keychain entry "
        + ("removed." if deleted else "was already absent.")
    )
    return 0


def _status() -> int:
    config = load_config()
    cred = credentials.load(config)
    if cred is None:
        print("not logged in — run `astra-mattermost-mcp login --from-browser`.")
        return 1
    try:
        user = mm_client.fetch_me(config, cred.token)
    except MMChatError as exc:
        print(f"stored token is NOT valid: {exc} ({cred.reauth_hint()})", file=sys.stderr)
        return 1
    print(
        f"logged in to {config.base_url} as {models.user_display(user)} (@{user.get('username')}); "
        f"auth_kind={cred.auth_kind}, token={cred.masked()}."
    )
    return 0


def _load_dotenv(path: str = ".env") -> None:
    """Best-effort: load simple KEY=VALUE lines from a local .env into the environment (human-run
    convenience for the CLI). Does not overwrite variables already set. No secret is required here —
    the token lives in the keychain — but MMCHAT_TOKEN (the documented fallback) is honored if present.
    """
    env_path = Path(path)
    if not env_path.is_file():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key and key not in os.environ:
            os.environ[key] = value.strip()


if __name__ == "__main__":
    raise SystemExit(main())

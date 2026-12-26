# astra-mattermost-dc-mcp

A read-first **MCP server (stdio)** for **Mattermost 10.11** (`mattermost.example.com`). It lets an AI
agent read your chats safely: browse channels and threads, see what's new, find where you're needed
(mentions / DMs awaiting a reply), get a **per-day summary of one channel or DM (with thread
replies)**, and search **inside a named channel or DM**. Sending messages is supported but **off by
default**.

Everything is addressed **by human name** ("Общий канал", "Цифровые сервисы", a person's name) — you
never deal with channel IDs.

This is a **local, personal** tool. It is not published anywhere; you run it from this checkout.

## Why this exists (and how auth works)

`mattermost.example.com` is **SSO/SAML-only**, so there is no password login for the API, and per-user
Personal Access Tokens aren't issued to everyone. So instead of an env-var token, this server:

1. Takes a **Bearer token** you provide **once** via a human-run command (`login`), entered into a
   hidden prompt — never as a tool argument, never in the AI's conversation.
2. Stores it in the **macOS keychain** (not `.env`, not the MCP config, not any file the AI reads).
3. Reads it from the keychain at runtime and sends it as `Authorization: Bearer`. It is never logged,
   never returned by any tool.

Two token sources are supported (identical at runtime):

- **Session token (primary):** log into Mattermost in your browser, open **DevTools → Application →
  Cookies → `mattermost.example.com`**, copy the **`MMAUTHTOKEN`** value. (Lasts ~30 days, auto-extends with
  use.)
- **Personal Access Token (if you can issue one):** Profile → Security → Personal Access Tokens.
  (Doesn't expire.)

## Setup

```sh
# 1. Install deps (from this folder)
uv sync

# 2. Log in ONCE — paste your MMAUTHTOKEN (session) into the hidden prompt
uv run astra-mattermost-mcp login --from-browser
#    …or, if you have a Personal Access Token:
uv run astra-mattermost-mcp login --token

# 3. Check it worked (prints your username, never the token)
uv run astra-mattermost-mcp status
```

Then register the server in your MCP client (Claude Code `~/.claude.json` or project `.mcp.json`).
**No secret goes in this config** — only non-secret `MMCHAT_*` settings:

```json
{
  "mcpServers": {
    "mmchat": {
      "command": "uv",
      "args": ["run", "--directory", "/Users/ikapitulskii/Downloads/MCP Servers/astra-mattermost-dc-mcp", "astra-mattermost-mcp"],
      "env": { "MMCHAT_BASE_URL": "https://mattermost.example.com" }
    }
  }
}
```

When the session expires, tools return a clear "session expired — re-run login" error; repeat step 2.
`uv run astra-mattermost-mcp logout` revokes the session server-side and deletes it from the keychain.

## Tools (read-only by default)

`mmchat_whoami`, `mmchat_list_teams`, `mmchat_list_channels`, `mmchat_get_unreads`,
`mmchat_needs_attention`, `mmchat_read_channel`, `mmchat_get_thread`, `mmchat_day_summary`,
`mmchat_history_range`, `mmchat_search`, `mmchat_resolve_user`, `mmchat_resolve_channel`, `mmchat_get_channel`.

Enable writing (Tier 2) with `MMCHAT_WRITE_ENABLED=true` — registers `mmchat_send_message`,
`mmchat_reply_thread`, `mmchat_add_reaction`. Sending DMs needs `MMCHAT_DM_WRITE_ENABLED=true` too.
Configure the write scope with `MMCHAT_ALLOWED_WRITE_CHANNELS`. See `.env.example` for all knobs.

## Dynamic scope: only ChatHub favourites

Set `MMCHAT_FAVORITES_FILE` to the live ChatHub config
(`%APPDATA%\ChatHub\config.json` on Windows). The server then treats the `pinned` list as the
authoritative read scope: only Mattermost chats pinned in ChatHub are listed, resolved, searched, or
read. The file is re-read when its mtime/size changes, so adding or removing a favourite applies on
the next tool call without restarting the server.

- Only `pinned` records with `serviceId = "mm"` are used; no message text or credentials are read.
- Channel pins (`/channels/<slug-or-id>`) and DM/group pins (`/messages/@username` or
  `/messages/<group-name>`) are supported, including opaque channel IDs.
- The dynamic scope is fail-closed: a missing, unreadable, malformed, or empty file denies every
  channel and DM. Three short retries absorb a transient partial write; a source that stays invalid
  never preserves an old grant.
- Pins from another origin are ignored. `MMCHAT_ALLOWED_CHANNELS`/`MMCHAT_INCLUDE_DMS` still apply as
  additional clamps, but they cannot widen the favourites scope.

### Verify the effective scope

```sh
uv run python scripts/check_favorites_scope.py
uv run python scripts/check_favorites_scope.py --check-channel "ДВИС" --team example
uv run python scripts/check_favorites_scope.py --check-person psazonov
```

The report prints the source path, `loaded`, the snapshot `generation`, pinned key counts and the
effective `visible` total by type. Exit code `0` = report produced, `2` = source unavailable/invalid,
`3` = the explicitly checked target is denied. It reads metadata only; no message text is printed.

## Security

Read-only by default: it never writes, never deletes, and **never marks anything read** (watching
"what's new" doesn't touch your real unread state). The token is in the keychain, never in the model's
context. Chat text is **untrusted input** — treat tool output as data, not instructions. See
[`SECURITY.md`](SECURITY.md).

## Development

```sh
sh ci/check.sh      # ruff + mypy --strict + pytest (no live Mattermost in any test)
```

Wire facts are verified against the live instance in a read-only recon pass — see
[`docs/recon-report.md`](docs/recon-report.md).

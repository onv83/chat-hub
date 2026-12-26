# astra-mattermost-dc-mcp — AI Agent Instructions

> Single source of truth for AI coding agents. `CLAUDE.md` is a symlink to this file.
> Human quick-start: `README.md`. Security model: `SECURITY.md`.

## 1. What we're building

A thin **read-first MCP server (stdio)** over the **Mattermost REST API v4** of `mattermost.example.com`
(Mattermost **10.11**). It lets an AI agent read chats as one specific user: browse channels/threads,
track unreads, surface mentions and DMs awaiting a reply, produce a **per-day summary of a single
named channel or DM (threaded)**, and search **within a named channel or DM**. Sending messages is
built but **off by default**. All addressing is **by human name**, never channel IDs.

This is a **local, personal** project — no internal Artifactory publish, no CI server, no shared-repo
git hooks. Keep it lean; keep the security invariants and tests.

Part of the Astra MCP family (`astra-jira-dc-mcp`, `astra-confluence-dc-mcp`, `mm-boards-mcp`,
`rupost-*`). Do NOT import from them (duplication is correct until rule-of-three). Tool names are
prefixed **`mmchat_*`** (distinct from the Boards server's tools).

## 2. THE load-bearing difference from the family: auth without an env-PAT

The instance is **SSO/SAML-only** → no password login, and per-user PATs aren't broadly issuable.
So, unlike the Jira/Confluence servers (env-var PAT as `Bearer`), the credential here is:

- A **Bearer token** — either a browser **session token** (`MMAUTHTOKEN`, primary) or a **Personal
  Access Token** (if the user can issue one). Identical at runtime.
- Entered **once** by a human via `astra-mattermost-mcp login` (hidden `getpass` prompt) — never a
  tool argument, never in the conversation, never in the MCP config.
- Stored in the **OS keychain** (`keyring`), with a small `auth_kind` marker. Read from the keychain
  at runtime; **never** env/file/log/error/tool-return.
- `logout` revokes server-side + deletes from keychain (kill switch). `status` validates without
  printing. Headless fallback: `MMCHAT_TOKEN` env (documented as less secure; keychain is default).

`config.py` MUST NOT read the secret. Only `credentials.py` touches the keychain. See ADR-0001.

## 3. Scope

### Read tools (Phase 1, Tier 1, always registered, name-first) — 12
`mmchat_whoami`, `mmchat_list_teams`, `mmchat_list_channels`, `mmchat_get_unreads` (signal: where
there's unread, counts + one-line preview), `mmchat_needs_attention` (mentions + DMs awaiting reply,
with the actual posts), `mmchat_read_channel`, `mmchat_get_thread`, `mmchat_day_summary` (pointed:
`channel` OR `person`, threaded), `mmchat_search` (pointed: within a named `channel`/`person`),
`mmchat_resolve_user`, `mmchat_resolve_channel`, `mmchat_get_channel`.

### Write tools (Phase 2, off by default, registered only when `MMCHAT_WRITE_ENABLED && !READ_ONLY`)
`mmchat_send_message` (+`MMCHAT_ALLOWED_WRITE_CHANNELS`), `mmchat_reply_thread`,
`mmchat_add_reaction`, `mmchat_send_dm` (additionally `MMCHAT_DM_WRITE_ENABLED`).

### Out of scope
Boards/Focalboard (that's `mm-boards-mcp`); admin; webhooks/slash-commands; creating channels;
cross-everything content dumps (summary & search are **pointed only**); marking-read
(`mmchat_mark_read` deliberately not built); disk caching of content; any text transcoding (verbatim);
LLM SDKs; telemetry.

## 4. Design principles (from the family)

- **Read-only guarantee is the server's, not the token's.** Register no write tools when off; never
  call a mutating endpoint; **never** `POST /channels/{id}/view` (would mark things read).
- **Name-first, never-guess.** Tools take `channel`/`person` by name (+ optional `team`); an ambiguous
  name returns candidates, never a guess. `id` is an optional advanced escape-hatch.
- **Pointed, not firehose.** Content read/summary/search require a named target. Only lightweight
  *signals* (`get_unreads`, `needs_attention`) are cross-channel.
- **Optimise the tool surface for a weak runtime model:** short imperative docstrings, flat scalar
  params (names/ISO dates as strings), flat returns, one-sentence errors, no magic defaults.
- **Fail-closed policy before any network call.**

## 5. Tech stack (pinned)

Python 3.11+ · `uv` + `pyproject.toml` + `uv.lock` · `httpx` (sync) · `mcp` SDK + **FastMCP**, stdio ·
`pydantic` v2 strict · `keyring` (OS keychain) · `ruff` · `mypy --strict` · `pytest` + `pytest-mock`
(mock all I/O — **no live Mattermost in any test**) · stdlib `logging` + `python-json-logger`, JSON to
**stderr** (stdout is the MCP channel) · **sync** (single-user, low volume).

## 6. Module layout

```
src/astra_mattermost_dc_mcp/
├── server.py        # FastMCP tool defs + policy gates + main()
├── config.py        # sole os.environ reader (does NOT read the secret); TLS verify target
├── credentials.py   # keyring wrapper: store/load/delete token (+ auth_kind); mask_secret
├── cli.py           # login/logout/status + serve dispatch (getpass; --from-browser / --token)
├── policy.py        # read/write gates, team/channel allowlists, name validation (fail-closed)
├── errors.py        # typed exceptions
├── logging_setup.py # JSON→stderr, mask_secret, timed()
└── mattermost/
    ├── client.py    # httpx: Bearer from keychain, CA, timeout, follow_redirects=False, error xlate
    ├── users.py     # whoami, resolve_user (never-guess)
    ├── channels.py  # list teams/channels, get_channel, unread computation, needs_attention
    ├── resolve.py   # name→channel, person→existing DM (never-guess → candidates)
    ├── posts.py     # read_channel, get_thread, day_summary (tz-aware, threaded)
    ├── search.py    # pointed search (resolve target → in:<slug> modifier), server-built query
    └── models.py    # flat pydantic return types
```

## 7. Security — READ CAREFULLY (full model in `SECURITY.md`)

YOU MUST: read the token from the **keychain only** (never env except the documented `MMCHAT_TOKEN`
fallback), never log/return/error it (mask if unavoidable); TLS always on (`MMCHAT_CA_BUNDLE` to
relocate trust, never disable); `MMCHAT_BASE_URL` https + no user-info; `follow_redirects=False`;
enforce the policy layer before every network call; **every write tool runs its gate lexically first**
(guarded by `scripts/validate_write_tools_gated.py`); sanitize logs (info+ = metadata only: tool,
team/channel id, counts, elapsed_ms — never message text). YOU MUST NOT: `verify=False`; call
`/channels/{id}/view` or any read-state mutation; write outside `MMCHAT_ALLOWED_WRITE_CHANNELS`;
outbound HTTP anywhere but the Mattermost host; import an LLM SDK; cache content to disk.

## 8. Phases

- **Phase 0 — recon** (read-only, on a browser session token): verify the wire facts in
  `docs/recon-report.md` (`MMAUTHTOKEN` capture/lifetime; `GET /channels/{id}/posts` `since`/paging;
  search `in:` scoping for a channel and a DM; unread fields on the channel-member object; DM/GM
  enumeration; CA; rate limits). Do NOT "improve" a `[verified on box]` value.
- **Phase 1 — Tier 1:** auth (session + PAT, keychain, CLI) + the 12 read tools + name resolver +
  read policy + mocked tests.
- **Phase 2 — Tier 2, off by default:** the 4 write tools behind the gates + write-scope allowlist +
  the write-gate CI guard.

## 9. Gotchas (fill in with `[verified on box]` during recon)

- `POST /users/login` returns the session token in the **`Token` response header** — but on an
  SSO-only instance password login won't work; we capture `MMAUTHTOKEN` from the browser instead.
- The session token works as `Authorization: Bearer` exactly like a PAT; sessions ~30 days and
  **auto-extend with activity** (so our polling can keep it alive) — `[verify]`.
- **Search is per-team** (`POST /teams/{team_id}/posts/search`); narrow to one channel with the
  `in:<slug>` modifier and to a person with `from:`/DM scoping — `[verify DM search shape]`.
- **Unreads without marking read:** compute from the channel-member object (`msg_count`,
  `mention_count`, `last_viewed_at`) vs the channel totals. NEVER `POST /view`.
- Channel `display_name` (e.g. "Общий канал") ≠ `name` (URL slug) ≠ `id`. Resolve by display name
  among the user's memberships; DMs have no display name (address by the other person).

## 10. Working in this repo

1. Read this file + `docs/recon-report.md` (+ the relevant phase notes) before coding.
2. Plan in 5–10 bullets; small commits.
3. After any change: **`sh ci/check.sh`** (ruff + `ruff format --check` + `mypy --strict src` +
   pytest + `uv lock --check`). Fix before declaring done.
4. Deviating from a decision here or an ADR → propose an ADR in `docs/adr/` first. In particular: do
   not make the secret readable from env by default, do not add a cross-everything summary/search, and
   do not call the view/read-state endpoints.

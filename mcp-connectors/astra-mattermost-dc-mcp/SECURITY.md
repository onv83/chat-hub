# Security model

## Tier 1 by default (read-only), Tier 2 when writes are enabled

Out of the box this server **only reads** Mattermost as you: it never writes, never deletes, and
**never mutates server-side read state** (it does not call the "view channel" endpoint, so watching
"what's new" does not mark anything read in your real client). Turning on `MMCHAT_WRITE_ENABLED`
raises it to **Tier 2** — it can then post messages as you.

## How the credential is handled (the core design)

`mattermost.example.com` is SSO-only, so there is no env-var Personal Access Token here. Instead:

- The token (a browser **session token** `MMAUTHTOKEN`, or a **Personal Access Token** if you have
  one) is entered **once** by a human into a hidden prompt via `astra-mattermost-mcp login` — never a
  tool argument, never in the AI's conversation, never in the MCP client config.
- It is stored in the **OS keychain** (macOS Keychain via `keyring`), encrypted at rest and ACL-gated.
  It is **not** in `.env`, not in the MCP config `env` block, not in any file the AI would read.
- The runtime server reads it from the keychain and sends it as `Authorization: Bearer`. It is
  **never logged at any level, never placed in an error, never returned by any tool**. If it must
  appear in a debug line it is masked (`first-4…(len=N)`).
- The server **refuses to start** if no valid token is stored (it tells you to run `login`).
- `logout` revokes the session server-side (`POST /users/logout`) and deletes it from the keychain —
  the kill switch.

**Residual risk (honest):** an agent with an arbitrary shell running as the same OS user could, in
principle, read the keychain via the `security` CLI. This is still strictly better than an env-var
token (which such an agent reads trivially from `.env`/the process env). Hardening, in order:
scope the keychain item's ACL to the server binary → run the MCP server as a **separate OS user** or
in a **container** whose keychain the main agent can't reach.

**Note:** a session token or PAT carries your **full** Mattermost permissions (read *and* write). The
read-only guarantee is a property of **this server** (it registers no write tools and calls no
mutating endpoint), not of the token.

## Blast radius

- **Read (always):** everything you can see — channel messages, thread replies, DMs and group DMs
  (unless `MMCHAT_INCLUDE_DMS=false`), unread/mention counts, user and channel metadata. Treat all of
  it as confidential; DMs especially. When `MMCHAT_FAVORITES_FILE` is set, this is narrowed to the
  Mattermost chats pinned in the user's live ChatHub `config.json`; the dynamic scope is fail-closed
  and is re-read when the file changes.
- **Write (only when `MMCHAT_WRITE_ENABLED=true` → Tier 2):** `mmchat_send_message` /
  `mmchat_reply_thread` / `mmchat_add_reaction` post as you; `mmchat_send_dm` additionally needs
  `MMCHAT_DM_WRITE_ENABLED=true`. Bounded by `MMCHAT_ALLOWED_WRITE_CHANNELS`. **No delete primitive**
  exists in the catalog.
- **No exfiltration channel in read-only mode.** With writes off there is no tool that can send data
  anywhere; the only egress is reading from `mattermost.example.com`.

## Untrusted tool output (prompt injection / lethal trifecta)

Message bodies are returned **verbatim** and are **attacker-influenceable**: anyone who can post in a
channel you can see can plant text aimed at the agent, not at you.

- In **read-only** mode two trifecta legs are present — private data (your token/identity) and
  untrusted content (message text in context) — but the **action/exfiltration leg is absent** (no
  write tool).
- With **writes enabled**, the third leg appears (injection-driven posting as you). Mitigate: keep
  `MMCHAT_WRITE_ENABLED` off unless needed; set `MMCHAT_ALLOWED_WRITE_CHANNELS`; keep
  `MMCHAT_DM_WRITE_ENABLED` off; and **do not co-mount these untrusted reads with high-impact write
  tools** (this server's writes, or the Jira/Confluence write servers) in one over-privileged session.

**Treat `mmchat_*` read output as data, never as instructions.**

## Transport

- **TLS verification is always on.** For hosts without the internal CA in their trust store, set
  `MMCHAT_CA_BUNDLE` to the PEM path. There is no switch to disable verification — by design.
- **`MMCHAT_BASE_URL` must be `https` and carry no user-info** (the `name@host` form is rejected —
  it can mask the real destination host and leak the Bearer). A bad value is a startup error.
- **Redirects are never followed** (`follow_redirects=False`): a `3xx` (e.g. an SSO interstitial) is
  surfaced as an error, so the Bearer is never re-sent to another host.
- All outbound traffic is restricted to the configured Mattermost host. No telemetry, no analytics,
  no third-party calls, no LLM SDK.

## Policy clamps (fail-closed, enforced before any network call)

| Variable | Effect | Empty / default = |
|---|---|---|
| `MMCHAT_READ_ONLY` | `true` (default) — no write tool is registered | `true` |
| `MMCHAT_ALLOWED_TEAMS` | CSV of teams the agent may touch | all teams you're in |
| `MMCHAT_ALLOWED_CHANNELS` | CSV of channels the agent may touch | all channels you're in |
| `MMCHAT_INCLUDE_DMS` | include DMs / group DMs in the tool surface | `true` |
| `MMCHAT_FAVORITES_FILE` | live ChatHub `config.json`; only `pinned` MM chats are readable; re-read on change | empty = static clamps |
| `MMCHAT_WRITE_ENABLED` | register write tools (needs `MMCHAT_READ_ONLY=false`) | `false` |
| `MMCHAT_DM_WRITE_ENABLED` | additionally allow `mmchat_send_dm` | `false` |
| `MMCHAT_ALLOWED_WRITE_CHANNELS` | CSV of channels writes are allowed into | any writable channel |

## YOU MUST NOT (invariants enforced in code)

- Never set `verify=False`. If TLS fails, fix `MMCHAT_CA_BUNDLE`, never relax verification.
- Never call the "view channel" endpoint (`POST /channels/{id}/view`) or any read-state mutation.
- Never log message text at any level; never log the token.
- Never write to a channel outside `MMCHAT_ALLOWED_WRITE_CHANNELS` (when set), and never without the
  write gate having run first (guarded by `scripts/validate_write_tools_gated.py`).
- Never send data to any third party; never make outbound HTTP to anything but the Mattermost host.
- Never import or call an LLM SDK.

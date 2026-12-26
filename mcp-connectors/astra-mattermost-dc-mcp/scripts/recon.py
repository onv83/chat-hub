#!/usr/bin/env python3
"""Read-only live diagnostic for Phase 0 recon. Requires a token already stored via `login`.

Prints METADATA only (names, counts, booleans) to verify the wire facts in docs/recon-report.md —
never message bodies, never the token. Run: uv run python scripts/recon.py
"""

from __future__ import annotations

import sys

from astra_mattermost_dc_mcp import credentials
from astra_mattermost_dc_mcp.config import load_config
from astra_mattermost_dc_mcp.context import Context
from astra_mattermost_dc_mcp.errors import MMChatError
from astra_mattermost_dc_mcp.mattermost import client as mm_client
from astra_mattermost_dc_mcp.mattermost import models
from astra_mattermost_dc_mcp.policy import Policy


def main() -> int:
    try:
        config = load_config()
        cred = credentials.require(config)
        me = mm_client.fetch_me(config, cred.token)
    except MMChatError as exc:
        print(f"recon aborted: {exc}", file=sys.stderr)
        return 1

    client = mm_client.MattermostClient(config, cred.token, cred.reauth_hint())
    ctx = Context(config, Policy(config), client, me)

    print(
        f"whoami: @{me.get('username')} ({models.user_display(me)}) tz={ctx.tzname} auth={cred.auth_kind}"
    )
    teams = ctx.teams()
    print(f"teams: {len(teams)} -> {[t.get('display_name') for t in teams][:10]}")

    index = ctx.channel_index()
    dms = [e for e in index if e["channel"].get("type") == "D"]
    gms = [e for e in index if e["channel"].get("type") == "G"]
    named = [e for e in index if e["channel"].get("type") in ("O", "P")]
    dm_with_member = [e for e in dms if e.get("member")]
    print(f"channels: total={len(index)} named={len(named)} DMs={len(dms)} GMs={len(gms)}")
    print(
        f"  members present overall: {sum(1 for e in index if e.get('member'))}/{len(index)}; "
        f"DMs with a member obj: {len(dm_with_member)}/{len(dms)}  <-- unread math needs this"
    )

    unread_sample: list[tuple[str, int, int]] = []
    for e in index:
        ch, m = e["channel"], (e.get("member") or {})
        total = int(ch.get("total_msg_count") or 0)
        read = int(m.get("msg_count") or 0) if m else total
        unread = max(0, total - read)
        if unread:
            unread_sample.append((str(e["name"]), unread, int(m.get("mention_count") or 0)))
    print(f"unread sample (name, unread, mentions): {unread_sample[:8]}")

    if named:
        cid = str(named[0]["channel"]["id"])
        env = client.get(f"/channels/{cid}/posts", params={"per_page": 5})
        order = env.get("order", []) if isinstance(env, dict) else []
        has_posts_map = isinstance(env, dict) and "posts" in env
        print(f"posts fetch on '{named[0]['name']}': {len(order)} ids, envelope_ok={has_posts_map}")

    client.close()
    print("recon OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Read-only report of the effective ChatHub favourites scope.

Prints counts, the source path, the snapshot generation, and (optionally) whether
one named channel/person is currently allowed.  It never prints message text or
the token.  Exit codes: 0 = report produced, 2 = favourites unavailable/invalid,
3 = the explicitly checked target is denied, 1 = other error.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections import Counter
from pathlib import Path

from astra_mattermost_dc_mcp import credentials
from astra_mattermost_dc_mcp.config import load_config
from astra_mattermost_dc_mcp.context import Context
from astra_mattermost_dc_mcp.errors import MMChatError
from astra_mattermost_dc_mcp.mattermost import channels, resolve
from astra_mattermost_dc_mcp.mattermost import client as mm_client
from astra_mattermost_dc_mcp.policy import Policy


def _default_favorites() -> str:
    override = os.environ.get("MMCHAT_FAVORITES_FILE", "").strip()
    if override:
        return override
    appdata = os.environ.get("APPDATA", "").strip()
    if appdata:
        return str(Path(appdata) / "ChatHub" / "config.json")
    return ""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--favorites-file", default=_default_favorites())
    parser.add_argument(
        "--base-url", default=os.environ.get("MMCHAT_BASE_URL", "https://mattermost.example.com")
    )
    parser.add_argument("--check-channel", default=None)
    parser.add_argument("--team", default=None)
    parser.add_argument("--check-person", default=None)
    args = parser.parse_args()

    if not args.favorites_file:
        print("favourites file is not configured", file=sys.stderr)
        return 2
    if args.check_channel and args.check_person:
        parser.error("use either --check-channel or --check-person, not both")

    cfg = load_config(
        {
            "MMCHAT_BASE_URL": args.base_url,
            "MMCHAT_READ_ONLY": "true",
            "MMCHAT_FAVORITES_FILE": args.favorites_file,
        }
    )
    cred = credentials.require(cfg)
    me = mm_client.fetch_me(cfg, cred.token)
    client = mm_client.MattermostClient(cfg, cred.token, cred.reauth_hint())
    try:
        ctx = Context(cfg, Policy(cfg), client, me)
        snapshot = ctx.policy.favorites_status()
        rows = channels.list_channels(ctx)
        counts = Counter(str(r.get("type")) for r in rows)
        print(f"source={args.favorites_file}")
        print(
            f"loaded={bool(snapshot and snapshot.loaded)} "
            f"generation={ctx.policy.favorites_generation} "
            f"channel_ids={len(snapshot.channel_ids) if snapshot else 0} "
            f"channel_slugs={len(snapshot.channel_slugs) if snapshot else 0} "
            f"dm_keys={len(snapshot.dm_keys) if snapshot else 0}"
        )
        print(
            f"visible={len(rows)} "
            + " ".join(
                f"{key}={counts.get(key, 0)}" for key in ("public", "private", "direct", "group")
            )
        )
        if snapshot is not None and snapshot.error:
            print(f"error={snapshot.error}", file=sys.stderr)
        if snapshot is None or not snapshot.loaded:
            return 2

        if args.check_channel:
            try:
                resolve.resolve_channel(ctx, args.check_channel, args.team)
                print(f"check_channel={args.check_channel!r} ALLOWED")
            except MMChatError as exc:
                print(f"check_channel={args.check_channel!r} DENIED ({type(exc).__name__})")
                return 3
        if args.check_person:
            try:
                resolve.resolve_dm(ctx, args.check_person)
                print(f"check_person={args.check_person!r} ALLOWED")
            except MMChatError as exc:
                print(f"check_person={args.check_person!r} DENIED ({type(exc).__name__})")
                return 3
        return 0
    finally:
        client.close()


if __name__ == "__main__":
    raise SystemExit(main())

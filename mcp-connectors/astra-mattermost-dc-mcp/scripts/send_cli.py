"""CLI bridge to the Mattermost package's Phase-2 writes.

Why this exists: a Hermes chat snapshots its MCP tool catalog at start. A chat opened before
MMCHAT_WRITE_ENABLED was turned on has no write tools even though the server now registers them.
This bridge runs the same package code (same policy gate, same two-step preview) in-process.

Two-step by design: without --send the command ONLY previews who would receive what.

    python scripts/send_cli.py --channel "Астра | Общий" --text-file draft.txt          # preview
    python scripts/send_cli.py --channel "Астра | Общий" --text-file draft.txt --send   # send
    python scripts/send_cli.py --person i.ivanov --text "..." --send
    python scripts/send_cli.py --channel "..." --reply-to <root_post_id> --text "..."

Env must carry the same flags the MCP server gets (MMCHAT_BASE_URL, MMCHAT_READ_ONLY=false,
MMCHAT_WRITE_ENABLED=true, MMCHAT_DM_WRITE_ENABLED=true).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from astra_mattermost_dc_mcp import credentials  # noqa: E402
from astra_mattermost_dc_mcp.config import load_config  # noqa: E402
from astra_mattermost_dc_mcp.context import Context  # noqa: E402
from astra_mattermost_dc_mcp.mattermost import writes  # noqa: E402
from astra_mattermost_dc_mcp.mattermost.client import MattermostClient, fetch_me  # noqa: E402
from astra_mattermost_dc_mcp.policy import Policy  # noqa: E402

REAUTH_HINT = "session expired — run the hidden `login --from-browser` once, then retry."


def _text(args: argparse.Namespace) -> str:
    if args.text_file:
        return Path(args.text_file).read_text(encoding="utf-8").strip()
    return (args.text or "").strip()


def main() -> int:
    ap = argparse.ArgumentParser(description="Preview or send one Mattermost message.")
    target = ap.add_mutually_exclusive_group(required=True)
    target.add_argument("--channel", help="channel display name or slug")
    target.add_argument("--person", help="username or display name for a direct message")
    ap.add_argument("--reply-to", help="thread root post id (channel only)")
    ap.add_argument("--text", help="message text")
    ap.add_argument("--text-file", help="read message text from a UTF-8 file (preferred for RU text)")
    ap.add_argument("--send", action="store_true", help="actually send; without it only a preview prints")
    args = ap.parse_args()

    if args.reply_to and not args.channel:
        print(json.dumps({"error": "--reply-to needs --channel"}, ensure_ascii=False))
        return 2
    message = _text(args)
    if not message:
        print(json.dumps({"error": "empty message text"}, ensure_ascii=False))
        return 2

    cfg = load_config()
    cred = credentials.require(cfg)
    me = fetch_me(cfg, cred.token)
    ctx = Context(cfg, Policy(cfg), MattermostClient(cfg, cred.token, REAUTH_HINT), me)

    try:
        if args.person:
            result = writes.send_dm(ctx, person=args.person, message=message, confirm=args.send)
        elif args.reply_to:
            result = writes.reply_thread(
                ctx, channel=args.channel, root_post_id=args.reply_to, message=message, confirm=args.send
            )
        else:
            result = writes.send_message(ctx, channel=args.channel, message=message, confirm=args.send)
    except Exception as exc:  # noqa: BLE001 - surface the typed error verbatim
        print(json.dumps({"error": type(exc).__name__, "detail": str(exc)}, ensure_ascii=False))
        return 1
    finally:
        ctx.client.close()

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Isolated real FastMCP search fixture; never loads a live context or opens the network."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(sys.argv[1]) / "src"))
from astra_mattermost_dc_mcp import server  # noqa: E402
from mcp.types import CallToolRequest, TextContent  # noqa: E402

mode, trace_path = sys.argv[2:4]


def trace(event):
    with open(trace_path, "a", encoding="utf-8") as stream:
        stream.write(json.dumps(event) + "\n")


class SyntheticClient:
    def get(self, path, params=None):
        page = params["page"]
        trace({"path": path, "page": page})
        if page == 1 and mode in ("deep-error", "deep-malformed"):
            if mode == "deep-error":
                raise RuntimeError("SYNTHETIC_UPSTREAM_MARKER")
            return {"order": ["SYNTHETIC_UPSTREAM_MARKER"], "posts": {}}
        if page:
            return {"order": [], "posts": {}}
        rows = [
            {"id": f"post-{i}", "channel_id": "c-synthetic", "user_id": "u-synthetic",
             "message": "needle" if i == 0 else "other", "create_at": 1767355200000,
             "root_id": "", "metadata": {"reactions": []}}
            for i in range(100)
        ]
        return {"order": [p["id"] for p in rows], "posts": {p["id"]: p for p in rows}}


ctx = SimpleNamespace(client=SyntheticClient(), config=SimpleNamespace(max_results=200), tzname="UTC",
                      my_username="me", mention_keys=[], bulk_user_names=lambda ids: {x: "Author" for x in ids})
server._CTX = ctx


def resolve_target(_ctx, *, channel=None, person=None, team=None):
    trace({"channel": channel, "person": person, "team": team})
    if channel != "synthetic-channel" or person is not None or team is not None:
        raise ValueError("synthetic scope denied")
    return {"name": channel, "team_id": None,
            "channel": {"id": "c-synthetic", "name": "synthetic-channel", "type": "D"}}


server.resolve.resolve_target = resolve_target
mcp = server.build_server(SimpleNamespace(writes_registerable=False))
original = mcp._mcp_server.request_handlers[CallToolRequest]


async def wrapped(request):
    trace({"tool": request.params.name, "arguments": request.params.arguments})
    result = await original(request)
    if mode in ("text-only", "error-envelope", "malformed-text"):
        payload = result.root
        if mode == "text-only":
            payload = payload.model_copy(update={"structuredContent": None})
        else:
            payload = payload.model_copy(update={"structuredContent": None,
                "isError": mode == "error-envelope",
                "content": [TextContent(type="text", text="SYNTHETIC_RAW_MARKER")]})
        result = result.model_copy(update={"root": payload})
    return result


mcp._mcp_server.request_handlers[CallToolRequest] = wrapped
mcp.run()

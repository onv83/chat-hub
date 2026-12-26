"""Smoke tests for chathub-send-mcp against a fake loopback ChatHub API.

No live ChatHub, no real messages: the fake server only checks the request
shape and returns canned responses.
"""

from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import ClassVar
from urllib.parse import parse_qs, urlsplit

import pytest

from chathub_send_mcp import client
from chathub_send_mcp.client import ChatHubApiError

TOKEN = "testtoken123"
CHATS = [
    {"pinId": "p-mm-1", "service": "mm", "title": "Общий канал"},
    {"pinId": "p-mm-2", "service": "mm", "title": "Алекс"},
    {"pinId": "p-tg-1", "service": "tg", "title": "Saved Messages"},
]


class FakeChatHub(BaseHTTPRequestHandler):
    sent_payloads: ClassVar[list[dict]] = []

    def log_message(self, *args) -> None:  # silence stderr
        pass

    def _json(self, status: int, body: dict) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _authorized(self) -> bool:
        if self.headers.get("Authorization") == f"Bearer {TOKEN}":
            return True
        self._json(401, {"ok": False, "error": "UNAUTHORIZED"})
        return False

    def do_GET(self) -> None:
        if not self._authorized():
            return
        parsed = urlsplit(self.path)
        if parsed.path == "/api/health":
            self._json(
                200,
                {
                    "ok": True,
                    "app": "ChatHub",
                    "version": "0.6.1-test",
                    "services": ["mm", "tg", "max", "ydx"],
                },
            )
            return
        if parsed.path == "/api/chats":
            query = parse_qs(parsed.query)
            service = query.get("service", [""])[0]
            if service and service not in {"mm", "tg", "max", "ydx"}:
                self._json(400, {"ok": False, "error": "UNSUPPORTED_SERVICE"})
                return
            chats = [c for c in CHATS if not service or c["service"] == service]
            self._json(200, {"ok": True, "chats": chats})
            return
        self._json(404, {"ok": False, "error": "NOT_FOUND"})

    def do_POST(self) -> None:
        if not self._authorized():
            return
        if urlsplit(self.path).path != "/api/send":
            self._json(404, {"ok": False, "error": "NOT_FOUND"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._json(400, {"ok": False, "error": "BAD_REQUEST"})
            return
        type(self).sent_payloads.append(body)

        if body.get("pinId") == "p-missing":
            self._json(404, {"ok": False, "error": "NOT_FOUND"})
            return
        if not isinstance(body.get("text"), str) or not body["text"].strip():
            self._json(400, {"ok": False, "error": "BAD_REQUEST"})
            return
        if body.get("dryRun") is True:
            self._json(
                200,
                {
                    "ok": True,
                    "status": "dry-run",
                    "target": {
                        "service": "mm",
                        "pinId": body["pinId"],
                        "title": "Общий канал",
                    },
                },
            )
            return
        self._json(
            200,
            {
                "ok": True,
                "status": "sent",
                "service": "mm",
                "pinId": body["pinId"],
                "messageId": "m-1",
            },
        )


@pytest.fixture()
def api_file(tmp_path, monkeypatch):
    FakeChatHub.sent_payloads = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeChatHub)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    path = tmp_path / "send-api.json"
    path.write_text(
        json.dumps({"port": server.server_address[1], "token": TOKEN, "pid": 4242}),
        encoding="utf-8",
    )
    monkeypatch.setenv(client.API_FILE_ENV, str(path))
    yield path
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)


def test_health(api_file) -> None:
    assert client.health() == {
        "ok": True,
        "app": "ChatHub",
        "version": "0.6.1-test",
        "services": ["mm", "tg", "max", "ydx"],
    }


def test_list_chats_all_and_filtered(api_file) -> None:
    assert client.list_chats() == CHATS
    assert client.list_chats("mm") == CHATS[:2]
    assert client.list_chats("tg") == [CHATS[2]]
    assert client.list_chats("max") == []


def test_send_dry_run_and_sent_shape(api_file) -> None:
    dry = client.send_message("p-mm-1", "проверка", dry_run=True)
    assert dry["ok"] is True
    assert dry["status"] == "dry-run"
    assert dry["target"]["pinId"] == "p-mm-1"

    sent = client.send_message("p-mm-1", "проверка", client_msg_id="smoke-1")
    assert sent == {
        "ok": True,
        "status": "sent",
        "service": "mm",
        "pinId": "p-mm-1",
        "messageId": "m-1",
    }
    assert FakeChatHub.sent_payloads[-1] == {
        "pinId": "p-mm-1",
        "text": "проверка",
        "dryRun": False,
        "clientMsgId": "smoke-1",
    }


def test_send_http_error_keeps_api_fields_and_adds_text(api_file) -> None:
    result = client.send_message("p-missing", "текст")
    assert result["ok"] is False
    assert result["error"] == "NOT_FOUND"
    assert result["http_status"] == 404
    assert "пин не найден" in result["message"]


def test_bad_token_is_readable_and_not_echoed(api_file) -> None:
    api_file.write_text(
        json.dumps({"port": json.loads(api_file.read_text())["port"], "token": "wrong"}),
        encoding="utf-8",
    )
    health = client.health()
    assert health["ok"] is False
    assert health["error"] == "UNAUTHORIZED"
    assert health["http_status"] == 401

    with pytest.raises(ChatHubApiError) as excinfo:
        client.list_chats()
    assert "UNAUTHORIZED" in str(excinfo.value)
    assert "wrong" not in str(excinfo.value)


def test_missing_api_file_is_readable(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv(client.API_FILE_ENV, str(tmp_path / "absent.json"))
    with pytest.raises(ChatHubApiError) as excinfo:
        client.health()
    assert "ChatHub запущен?" in str(excinfo.value)


def test_fastmcp_tools_registered() -> None:
    from chathub_send_mcp.server import mcp

    tools = asyncio.run(mcp.list_tools())
    assert {tool.name for tool in tools} == {
        "chathub_health",
        "chathub_list_chats",
        "chathub_send_message",
    }

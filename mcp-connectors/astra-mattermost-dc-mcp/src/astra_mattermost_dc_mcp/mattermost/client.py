"""The single httpx client for the Mattermost REST API v4.

One client per process, reused across tool calls — sync and serial, because MCP stdio is serial. The
Bearer token (loaded from the OS keychain by `credentials.py`) authenticates every request; it is set
once as a header and never logged. TLS verification is always on; redirects are never followed (an
SSO/proxy `3xx` must not re-send the Bearer to another host).

Also hosts the two token-lifecycle helpers used by the CLI (`fetch_me`, `revoke_session`), which build
a throwaway client because they run before/around the stored credential.
"""

from __future__ import annotations

from typing import Any, Final

import httpx

from ..config import Config
from ..errors import ApiError, AuthError, ConnectionError, NotFoundError
from ..logging_setup import get_logger

_API: Final[str] = "/api/v4"
_MAX_PAGES: Final[int] = 200  # defensive ceiling on page/per_page loops


class MattermostClient:
    """Thin sync wrapper over httpx for the Mattermost v4 API."""

    def __init__(self, config: Config, token: str, reauth_hint: str) -> None:
        self._host = config.base_url
        self._reauth_hint = reauth_hint
        self._client = httpx.Client(
            base_url=f"{config.base_url}{_API}",
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            verify=config.verify,
            timeout=httpx.Timeout(config.timeout_seconds),
            follow_redirects=False,
        )

    def close(self) -> None:
        self._client.close()

    # --- verbs ---------------------------------------------------------------

    def get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        """GET and return parsed JSON; translate non-2xx into typed errors."""
        response = self._send("GET", path, params=params)
        self._check(response)
        return self._json(response)

    def post(self, path: str, json_body: Any = None) -> Any:
        """POST a JSON body (object OR array) and return parsed JSON (`{}` for an empty body).

        Used by search (`{terms}`), the bulk user lookup (`[ids]` — a JSON array), and writes.
        """
        response = self._send("POST", path, json=json_body if json_body is not None else {})
        self._check(response)
        if response.status_code == 204 or not response.content:
            return {}
        return self._json(response)

    def paginate_list(
        self, path: str, params: dict[str, Any] | None = None, *, per_page: int = 60
    ) -> list[dict[str, Any]]:
        """Follow Mattermost `page`/`per_page` pagination for an endpoint that returns a JSON array.

        Stops on a short/empty page; bounded by `_MAX_PAGES` (a backend that never shortens is
        truncated with a stderr warning, not looped forever).
        """
        collected: list[dict[str, Any]] = []
        base = dict(params or {})
        for page in range(_MAX_PAGES):
            chunk = self.get(path, params={**base, "page": page, "per_page": per_page})
            if not isinstance(chunk, list) or not chunk:
                break
            collected.extend(chunk)
            if len(chunk) < per_page:
                break
        else:
            get_logger().warning(
                "paginate.truncated",
                extra={"path": path, "max_pages": _MAX_PAGES, "collected": len(collected)},
            )
        return collected

    # --- internals -----------------------------------------------------------

    def _send(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        try:
            return self._client.request(method, path, **kwargs)
        except httpx.ConnectError as exc:
            if _looks_like_tls(exc):
                raise ConnectionError(
                    "TLS verification failed — set MMCHAT_CA_BUNDLE to the internal CA PEM "
                    "(verification is never disabled by design)."
                ) from exc
            raise ConnectionError(
                f"cannot reach {httpx.URL(self._host).host} — check the network/VPN."
            ) from exc
        except (
            httpx.ConnectTimeout,
            httpx.ReadTimeout,
            httpx.WriteTimeout,
            httpx.PoolTimeout,
        ) as exc:
            raise ConnectionError("request to Mattermost timed out.") from exc
        except httpx.TransportError as exc:
            raise ConnectionError(f"Mattermost request failed: {type(exc).__name__}.") from exc

    def _check(self, response: httpx.Response) -> None:
        if response.is_success:
            return
        if response.status_code == 401:
            raise AuthError(f"authentication failed (HTTP 401) — {self._reauth_hint}.")
        if response.status_code == 404:
            raise NotFoundError(self._parse_error(response))
        raise ApiError(self._parse_error(response), status_code=response.status_code)

    @staticmethod
    def _json(response: httpx.Response) -> Any:
        try:
            return response.json()
        except ValueError as exc:
            raise ApiError(
                f"Mattermost returned a non-JSON response (HTTP {response.status_code})."
            ) from exc

    @staticmethod
    def _parse_error(response: httpx.Response) -> str:
        """Return a status-only message; response bodies are untrusted."""
        return f"Mattermost request failed with HTTP {response.status_code}."


def fetch_me(config: Config, token: str) -> dict[str, Any]:
    """GET /users/me with the given token. Used by the CLI to validate a token before storing it.

    Raises AuthError on 401 (bad/expired token), ConnectionError on transport failure — the same
    fail-closed behaviour as the runtime client, but built throwaway (no stored credential yet).
    """
    try:
        with httpx.Client(
            base_url=f"{config.base_url}{_API}",
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            verify=config.verify,
            timeout=httpx.Timeout(config.timeout_seconds),
            follow_redirects=False,
        ) as client:
            response = client.get("/users/me")
    except httpx.ConnectError as exc:
        if _looks_like_tls(exc):
            raise ConnectionError(
                "TLS verification failed — set MMCHAT_CA_BUNDLE to the internal CA PEM."
            ) from exc
        raise ConnectionError(f"cannot reach {httpx.URL(config.base_url).host}.") from exc
    except httpx.TransportError as exc:
        raise ConnectionError(f"Mattermost request failed: {type(exc).__name__}.") from exc

    if response.status_code == 401:
        raise AuthError("Mattermost rejected this token (HTTP 401) — it is invalid or expired.")
    if not response.is_success:
        raise ApiError(MattermostClient._parse_error(response), status_code=response.status_code)
    user = response.json()
    if not isinstance(user, dict) or not user.get("id"):
        raise ApiError("Mattermost /users/me returned an unexpected shape.")
    return user


def revoke_session(config: Config, token: str) -> None:
    """POST /users/logout with the token — revokes the session server-side. Best-effort (a already
    dead session is fine; the caller still clears the keychain)."""
    try:
        with httpx.Client(
            base_url=f"{config.base_url}{_API}",
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            verify=config.verify,
            timeout=httpx.Timeout(config.timeout_seconds),
            follow_redirects=False,
        ) as client:
            client.post("/users/logout")
    except httpx.HTTPError:
        pass  # server-side revoke is best-effort; the local keychain delete is the real kill switch


def _looks_like_tls(exc: Exception) -> bool:
    """Best-effort detection of a TLS/cert failure inside a transport error chain."""
    seen: Exception | None = exc
    while seen is not None:
        text = str(seen).upper()
        if "CERTIFICATE" in text or "SSL" in text or "TLS" in text:
            return True
        cause = seen.__cause__ or seen.__context__
        seen = cause if isinstance(cause, Exception) else None
    return False

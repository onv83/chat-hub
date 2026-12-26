"""Structured JSON logging to stderr.

stdout is the MCP channel, so every log line goes to stderr as one JSON object carrying at least:
timestamp, level, event. Callers pass operation metadata via the `timed()` context manager or
`extra=`; they MUST NOT pass message content.

Redaction policy (SECURITY.md):
* The token never appears at any level — use `mask_secret()` if it must be referenced at all.
* At info and above: only operation metadata (tool name, team/channel id, counts, elapsed_ms).
  NEVER message text, DM contents, search terms, or the token.
"""

from __future__ import annotations

import logging
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from pythonjsonlogger.json import JsonFormatter

_LOGGER_NAME = "astra_mattermost_dc_mcp"


def setup_logging(level: str) -> logging.Logger:
    """Configure the package logger to emit JSON lines to stderr.

    Safe to call repeatedly: existing handlers are cleared first so repeated setup (e.g. across test
    runs) does not duplicate output.
    """
    logger = logging.getLogger(_LOGGER_NAME)
    for handler in list(logger.handlers):
        logger.removeHandler(handler)

    handler = logging.StreamHandler(stream=sys.stderr)
    handler.setFormatter(
        JsonFormatter(
            "%(asctime)s %(levelname)s %(name)s %(message)s",
            rename_fields={"asctime": "timestamp", "levelname": "level", "message": "event"},
            timestamp=False,
        )
    )
    logger.addHandler(handler)
    logger.setLevel(level.upper())
    logger.propagate = False
    return logger


def get_logger() -> logging.Logger:
    """Return the package logger. Call setup_logging() once at startup first."""
    return logging.getLogger(_LOGGER_NAME)


def mask_secret(value: str) -> str:
    """Render a secret as `<first-4>…(len=N)` so it can be referenced without leaking.

    Used only where a token must appear in a diagnostic; never logs the value.
    """
    if not value:
        return "<empty>"
    return f"{value[:4]}…(len={len(value)})"


@contextmanager
def timed(event: str, **fields: Any) -> Iterator[dict[str, Any]]:
    """Time a block; yield a dict the caller can extend with safe metadata fields.

    On success, logs `<event>` at info with elapsed_ms plus the collected fields. On exception, logs
    `<event>.failure` at error with the exception class name (never the message body, never a stack,
    never the token) and re-raises. Only pass non-sensitive metadata (tool name, ids, counts).
    """
    extra: dict[str, Any] = dict(fields)
    start = time.perf_counter()
    log = get_logger()
    try:
        yield extra
    except Exception as exc:
        elapsed_ms = int((time.perf_counter() - start) * 1000)
        log.error(
            f"{event}.failure",
            extra={**extra, "elapsed_ms": elapsed_ms, "error_class": type(exc).__name__},
        )
        raise
    else:
        elapsed_ms = int((time.perf_counter() - start) * 1000)
        log.info(event, extra={**extra, "elapsed_ms": elapsed_ms})

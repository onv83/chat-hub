#!/usr/bin/env python3
"""Anti-drift guard: every write op in `mattermost/writes.py` MUST run a policy gate lexically before
its first mutating network call.

A write op is any public (non-`_`) function in that module. A gate is a call to one of the policy
methods below. A mutating call is `ctx.client.post(...)`. If a write op reaches a `post` without a
prior gate on some line, that's a fail-closed violation → non-zero exit (wired into ci/check.sh).

Pure stdlib (ast); no third-party imports so it runs in any environment.
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

_GATES = {"ensure_write_enabled", "check_write_channel", "ensure_dm_write_enabled"}
_WRITES = (
    Path(__file__).resolve().parent.parent
    / "src"
    / "astra_mattermost_dc_mcp"
    / "mattermost"
    / "writes.py"
)


def _gate_lines(fn: ast.FunctionDef) -> list[int]:
    lines = []
    for node in ast.walk(fn):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in _GATES
        ):
            lines.append(node.lineno)
    return lines


def _post_lines(fn: ast.FunctionDef) -> list[int]:
    lines = []
    for node in ast.walk(fn):
        # match ctx.client.post(...) — a mutating call in this module
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "post"
            and isinstance(node.func.value, ast.Attribute)
            and node.func.value.attr == "client"
        ):
            lines.append(node.lineno)
    return lines


def main() -> int:
    tree = ast.parse(_WRITES.read_text(encoding="utf-8"), filename=str(_WRITES))
    violations: list[str] = []
    checked = 0
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef) or node.name.startswith("_"):
            continue
        checked += 1
        posts = _post_lines(node)
        gates = _gate_lines(node)
        if not posts:
            continue
        if not gates:
            violations.append(f"{node.name}: mutating post() with NO policy gate")
        elif min(gates) > min(posts):
            violations.append(
                f"{node.name}: policy gate (L{min(gates)}) is AFTER post() (L{min(posts)})"
            )

    if violations:
        print("write-gate guard FAILED:", file=sys.stderr)
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
        return 1
    print(f"write-gate guard OK ({checked} write ops checked).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

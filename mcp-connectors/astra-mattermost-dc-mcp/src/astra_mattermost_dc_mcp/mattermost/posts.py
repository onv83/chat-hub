"""Reading posts: recent channel history, full threads, and the pointed per-day summary.

All read-only (GET). Nothing here ever marks a channel read (no `POST /channels/{id}/view`).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ..errors import ApiError, AuthError, ConnectionError, NotFoundError, ValidationError
from ..policy import validate_wire_id
from . import models

if TYPE_CHECKING:
    from ..context import Context

_MAX_WINDOW_PAGES = 20  # day-summary page ceiling (per_page=100 → up to ~2000 posts/day)
_MAX_RANGE_PAGES = 200  # bounded range read: up to 20,000 posts per call
_WINDOW_PAGE_SIZE = 100


def latest_post(ctx: Context, channel_id: str) -> dict[str, Any] | None:
    """The single most recent post in a channel (for unread previews). None if empty."""
    envelope = ctx.client.get(
        f"/channels/{validate_wire_id(channel_id, 'channel')}/posts", params={"per_page": 1}
    )
    order, posts = _envelope(envelope, channel_id)
    if not order:
        return None
    for post_id in order:
        post = posts[post_id]
        _validate_scoped_post(post, channel_id)
    return posts[order[0]]


def read_channel(
    ctx: Context, entry: dict[str, Any], *, limit: int, include_thread_replies: bool = True
) -> dict[str, Any]:
    """The last `limit` posts of a channel/DM, oldest→newest, authors resolved, mentions flagged."""
    channel_id = validate_wire_id(str(entry["channel"].get("id")), "channel")
    envelope = ctx.client.get(f"/channels/{channel_id}/posts", params={"per_page": limit})
    order, posts = _envelope(envelope, channel_id)
    ids = list(reversed(order))  # order is newest→oldest; render chronologically
    selected: list[dict[str, Any]] = []
    for pid in ids:
        _validate_scoped_post(posts[pid], channel_id)
        selected.append(posts[pid])
    if not include_thread_replies:
        selected = [post for post in selected if not post.get("root_id")]
    shaped = _shape_posts(ctx, selected)
    return {
        "channel": entry["name"],
        "channel_id": channel_id,
        "type": models.channel_type_label(str(entry["channel"].get("type"))),
        "count": len(shaped),
        "posts": shaped,
    }


def get_thread(ctx: Context, entry: dict[str, Any], post_id: str) -> dict[str, Any]:
    """A full thread (root + all replies), oldest→newest. `post_id` may be the root or any reply."""
    pid = validate_wire_id(post_id, "post")
    expected_channel = validate_wire_id(str(entry["channel"].get("id")), "channel")
    anchor = ctx.client.get(f"/posts/{pid}")
    if not isinstance(anchor, dict):
        raise NotFoundError(f"post {pid!r} was not found.")
    if str(anchor.get("channel_id")) != expected_channel:
        raise NotFoundError(f"post {pid!r} does not belong to the selected channel.")
    if _validated_post_id(anchor) != pid:
        raise ValidationError("Mattermost thread anchor id does not match the requested post.")
    _validated_create_at(anchor)
    envelope = ctx.client.get(f"/posts/{pid}/thread")
    order, posts = _envelope(envelope, expected_channel)
    matching: list[dict[str, Any]] = []
    for i in order:
        _validate_scoped_post(posts[i], expected_channel)
        matching.append(posts[i])
    ordered = sorted(matching, key=_validated_create_at)
    shaped = _shape_posts(ctx, ordered)
    return {"channel": entry["name"], "count": len(shaped), "posts": shaped}


def day_summary(
    ctx: Context, entry: dict[str, Any], *, date_spec: str, include_thread_context: bool
) -> dict[str, Any]:
    """A single channel/DM's activity for one calendar day, grouped into threads (root + replies)."""
    channel_id = validate_wire_id(str(entry["channel"].get("id")), "channel")
    start_ms, end_ms = models.day_bounds_ms(date_spec, ctx.tzname)
    in_window, coverage, reason = _collect_between(ctx, channel_id, start_ms, end_ms)

    # Group by thread root. A post's root is its root_id, else itself.
    by_root: dict[str, list[dict[str, Any]]] = {}
    for post in in_window:
        root_id = post.get("root_id") or post.get("id")
        by_root.setdefault(str(root_id), []).append(post)

    # Fetch roots that are older than the window for context (so replies show what they answer).
    roots: dict[str, dict[str, Any]] = {}
    in_window_ids = {p.get("id") for p in in_window}
    for root_id in by_root:
        if root_id in in_window_ids:
            roots[root_id] = next(p for p in in_window if p.get("id") == root_id)
        elif include_thread_context:
            root_wire_id = validate_wire_id(root_id, "post")
            try:
                fetched = ctx.client.get(f"/posts/{root_wire_id}")
            except Exception:
                raise ValidationError("Mattermost thread context root unavailable.") from None
            else:
                roots[root_id] = _validated_context_root(fetched, channel_id, root_id)

    # Resolve every author once.
    all_posts = list(in_window) + [r for r in roots.values() if r.get("id") not in in_window_ids]
    authors = _author_names(ctx, all_posts)

    conversations: list[dict[str, Any]] = []
    for root_id, replies in sorted(
        by_root.items(), key=lambda kv: _root_sort_key(kv[0], roots, kv[1])
    ):
        window_replies = sorted(
            (p for p in replies if p.get("id") != root_id), key=lambda p: p.get("create_at", 0)
        )
        root_post = roots.get(root_id)
        root_in_window = root_id in in_window_ids
        shaped_root = _shape_one(ctx, root_post, authors) if root_post else None
        shaped_replies = [_shape_one(ctx, r, authors) for r in window_replies]
        mentions_me = bool(
            (shaped_root and shaped_root["mentions_me"])
            or any(r["mentions_me"] for r in shaped_replies)
        )
        conversations.append(
            {
                "root": shaped_root,
                "root_from_earlier": not root_in_window,
                "replies": shaped_replies,
                "reply_count": len(shaped_replies),
                "mentions_me": mentions_me,
            }
        )

    return {
        "channel": entry["name"],
        "date": date_spec or "today",
        "timezone": ctx.tzname,
        "total_posts": len(in_window),
        "conversation_count": len(conversations),
        "coverage": coverage,
        "reason": reason,
        "conversations": conversations,
    }


def history_range(
    ctx: Context,
    entry: dict[str, Any],
    *,
    after: str,
    before: str,
    include_thread_context: bool = True,
) -> dict[str, Any]:
    """Read one channel/DM for a bounded date range, oldest→newest.

    ``after`` is inclusive and ``before`` is exclusive. Both are calendar dates in the
    authenticated user's Mattermost timezone. The wire is read with one bounded page stream;
    a failure after the first page preserves collected posts and reports ``truncated``.
    """
    channel_id = validate_wire_id(str(entry["channel"].get("id")), "channel")
    start_ms = models.date_to_ms(after, ctx.tzname)
    end_ms = models.date_to_ms(before, ctx.tzname)
    if end_ms <= start_ms:
        raise ValidationError("before must be later than after.")

    raw_posts, coverage, reason = _collect_between_result(
        ctx, channel_id, start_ms, end_ms, max_pages=_MAX_RANGE_PAGES
    )
    shaped_posts, threads = _shape_range(ctx, raw_posts, include_thread_context, channel_id)
    return {
        "channel": entry["name"],
        "channel_id": channel_id,
        "type": models.channel_type_label(str(entry["channel"].get("type"))),
        "after": after.strip(),
        "before": before.strip(),
        "timezone": ctx.tzname,
        "count": len(shaped_posts),
        "coverage": coverage,
        "reason": reason,
        "posts": shaped_posts,
        "threads": threads,
    }


def _shape_range(
    ctx: Context,
    in_window: list[dict[str, Any]],
    include_thread_context: bool,
    channel_id: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Shape range posts and group them into threads, optionally fetching older roots."""
    by_root: dict[str, list[dict[str, Any]]] = {}
    for post in in_window:
        root_id = str(post.get("root_id") or post.get("id"))
        by_root.setdefault(root_id, []).append(post)

    roots: dict[str, dict[str, Any]] = {}
    in_window_ids = {str(post.get("id")) for post in in_window}
    for root_id, replies in by_root.items():
        if root_id in in_window_ids:
            roots[root_id] = next(post for post in replies if str(post.get("id")) == root_id)
        elif include_thread_context:
            root_wire_id = validate_wire_id(root_id, "post")
            try:
                fetched = ctx.client.get(f"/posts/{root_wire_id}")
            except Exception:
                raise ValidationError("Mattermost thread context root unavailable.") from None
            else:
                roots[root_id] = _validated_context_root(fetched, channel_id, root_id)

    all_posts = list(in_window) + [
        root for root in roots.values() if str(root.get("id")) not in in_window_ids
    ]
    authors = _author_names(ctx, all_posts)
    shaped_posts = [_shape_one(ctx, post, authors) for post in in_window]
    shaped_by_id = {str(post["post_id"]): post for post in shaped_posts}
    threads: list[dict[str, Any]] = []
    for root_id, replies in sorted(
        by_root.items(), key=lambda item: _root_sort_key(item[0], roots, item[1])
    ):
        root = roots.get(root_id)
        window_replies = sorted(
            (post for post in replies if str(post.get("id")) != root_id),
            key=lambda post: post.get("create_at", 0),
        )
        shaped_root = None
        if root:
            shaped_root = shaped_by_id.get(root_id)
            if shaped_root is None:
                root_authors = _author_names(ctx, [root])
                shaped_root = _shape_one(ctx, root, root_authors)
        shaped_replies = [shaped_by_id[str(post["id"])] for post in window_replies]
        threads.append(
            {
                "root": shaped_root,
                "root_from_earlier": root_id not in in_window_ids,
                "replies": shaped_replies,
                "reply_count": len(shaped_replies),
                "mentions_me": bool(
                    (shaped_root and shaped_root["mentions_me"])
                    or any(reply["mentions_me"] for reply in shaped_replies)
                ),
            }
        )
    return shaped_posts, threads


def shape_posts(ctx: Context, raw_posts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Public: shape a list of raw posts (author names + mention flags). Used by search."""
    return _shape_posts(ctx, raw_posts)


def envelope_posts(envelope: Any, expected_channel: str | None = None) -> list[dict[str, Any]]:
    """Public: flatten a posts envelope ({order, posts}) into a chronological raw-post list."""
    order, posts = _envelope(envelope, expected_channel)
    return [posts[i] for i in reversed(order) if i in posts]


# --- internals ---------------------------------------------------------------


def _validate_scoped_post(post: dict[str, Any], expected_channel: str) -> None:
    if post.get("channel_id") != expected_channel:
        raise ValidationError("posts response contains a foreign or missing channel_id.")
    _validated_post_id(post)
    _validated_create_at(post)
    models.reactions_view(post, {})


def _validated_post_id(post: dict[str, Any]) -> str:
    value = post.get("id")
    if type(value) is not str or not value:
        raise ValidationError("Mattermost matching post must contain a nonempty string id.")
    return value


def _envelope(
    envelope: Any, expected_channel: str | None = None
) -> tuple[list[str], dict[str, dict[str, Any]]]:
    if not isinstance(envelope, dict):
        raise ValidationError("Mattermost posts response must be an object envelope.")
    order = envelope.get("order")
    posts = envelope.get("posts")
    if not isinstance(order, list) or not isinstance(posts, dict):
        raise ValidationError("Mattermost posts response must contain list order and object posts.")
    if not all(isinstance(post_id, str) and post_id for post_id in order):
        raise ValidationError("Mattermost posts response order must contain string post ids.")
    if not all(isinstance(post_id, str) for post_id in posts):
        raise ValidationError("Mattermost posts response posts keys must be string post ids.")
    if any(not isinstance(post, dict) for post in posts.values()):
        raise ValidationError("Mattermost posts response posts values must be objects.")
    if any(post_id not in posts for post_id in order):
        raise ValidationError("Mattermost posts response order references a missing post.")
    for post_id, post in posts.items():
        if _validated_post_id(post) != post_id:
            raise ValidationError("Mattermost posts response map key does not match post id.")
        if expected_channel is not None:
            _validate_scoped_post(post, expected_channel)
    return order, posts


def _collect_between(
    ctx: Context, channel_id: str, start_ms: int, end_ms: int
) -> tuple[list[dict[str, Any]], str, str | None]:
    """Posts with create_at in [start_ms, end_ms), including paging coverage metadata."""
    return _collect_between_result(ctx, channel_id, start_ms, end_ms)


def _validated_create_at(post: dict[str, Any]) -> int:
    value = post.get("create_at")
    if type(value) is not int:
        raise ValidationError("Mattermost post create_at must be an integer timestamp.")
    try:
        models.ms_to_iso(value, "UTC")
    except ValidationError as exc:
        raise ValidationError("Mattermost post create_at is outside the supported range.") from exc
    return value


def _validated_context_root(
    fetched: Any, expected_channel: str, expected_root_id: str
) -> dict[str, Any]:
    if not isinstance(fetched, dict):
        raise ValidationError("Mattermost thread context root must be an object.")
    root_id = fetched.get("id")
    if not isinstance(root_id, str) or not root_id:
        raise ValidationError("Mattermost thread context root must contain a nonempty id.")
    if root_id != expected_root_id:
        raise ValidationError(
            "Mattermost thread context root id does not match the requested root."
        )
    if str(fetched.get("channel_id")) != expected_channel:
        raise ValidationError("Mattermost thread context root has a foreign or missing channel_id.")
    _validated_create_at(fetched)
    models.reactions_view(fetched, {})
    return fetched


def safe_upstream_error(exc: Exception) -> Exception:
    """Translate untrusted request exceptions without exposing their messages."""
    if isinstance(exc, AuthError):
        return AuthError("Mattermost authentication failed; sign in again.")
    if isinstance(exc, NotFoundError):
        return NotFoundError("Mattermost resource not found.")
    if isinstance(exc, ConnectionError):
        return ConnectionError("Mattermost connection failed.")
    if isinstance(exc, ApiError):
        status = exc.status_code if type(exc.status_code) is int else None
        return ApiError("Mattermost request failed.", status_code=status)
    return ApiError("Mattermost upstream request failed.")


def _collect_between_result(
    ctx: Context,
    channel_id: str,
    start_ms: int,
    end_ms: int,
    *,
    max_pages: int = _MAX_WINDOW_PAGES,
) -> tuple[list[dict[str, Any]], str, str | None]:
    """Collect a bounded range and report whether paging completed or was truncated."""
    collected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for page in range(max_pages):
        try:
            envelope = ctx.client.get(
                f"/channels/{channel_id}/posts",
                params={"page": page, "per_page": _WINDOW_PAGE_SIZE},
            )
        except Exception as exc:
            if page == 0:
                raise safe_upstream_error(exc) from None
            return collected, "truncated", f"page {page}: UPSTREAM_ERROR"
        try:
            order, posts = _envelope(envelope, channel_id)
        except ValidationError:
            if page == 0:
                raise
            return collected, "truncated", f"page {page}: INVALID_POSTS_RESPONSE"
        if not order:
            collected.sort(key=lambda post: post.get("create_at", 0))
            return collected, "full", None
        oldest_create = None
        try:
            for pid in order:
                post = posts[pid]
                if post.get("channel_id") != channel_id:
                    raise ValidationError(
                        "posts response contains a foreign or missing channel_id."
                    )
                post_id = _validated_post_id(post)
                created = _validated_create_at(post)
                oldest_create = created if oldest_create is None else min(oldest_create, created)
                if start_ms <= created < end_ms and post_id not in seen:
                    seen.add(post_id)
                    collected.append(post)
        except ValidationError:
            if page == 0:
                raise
            return collected, "truncated", f"page {page}: INVALID_POSTS_RESPONSE"
        if oldest_create is not None and oldest_create < start_ms:
            collected.sort(key=lambda post: post.get("create_at", 0))
            return collected, "full", None
    collected.sort(key=lambda post: post.get("create_at", 0))
    return collected, "truncated", f"page limit {max_pages} reached"


def _root_sort_key(
    root_id: str, roots: dict[str, dict[str, Any]], replies: list[dict[str, Any]]
) -> int:
    root = roots.get(root_id)
    if root:
        return _validated_create_at(root)
    return min((_validated_create_at(reply) for reply in replies), default=0)


def _reactor_ids(posts: list[dict[str, Any]]) -> set[str]:
    """User ids that only ever appear as reactors — they must be resolved too, or a reaction comes
    back naming a raw id nobody can read."""
    ids: set[str] = set()
    for p in posts:
        meta = p.get("metadata")
        for r in (meta.get("reactions") if isinstance(meta, dict) else None) or []:
            if isinstance(r, dict) and r.get("user_id"):
                ids.add(str(r["user_id"]))
    return ids


def _author_names(ctx: Context, posts: list[dict[str, Any]]) -> dict[str, str]:
    """Resolve every name a shaped post needs — authors AND reactors — in one bulk call."""
    ids = {str(p.get("user_id")) for p in posts if p.get("user_id")} | _reactor_ids(posts)
    return ctx.bulk_user_names(sorted(ids))


def _shape_posts(ctx: Context, posts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    authors = _author_names(ctx, posts)
    return [_shape_one(ctx, p, authors) for p in posts]


def _shape_one(ctx: Context, post: dict[str, Any], authors: dict[str, str]) -> dict[str, Any]:
    if not post:
        raise ValidationError("cannot shape an empty post.")
    author = authors.get(str(post.get("user_id")), str(post.get("user_id")))
    mentions_me = models.post_mentions_me(
        str(post.get("message", "")), ctx.my_username, ctx.mention_keys
    )
    return models.post_view(
        post,
        author=author,
        tzname=ctx.tzname,
        mentions_me=mentions_me,
        reactions=models.reactions_view(post, authors),
    )

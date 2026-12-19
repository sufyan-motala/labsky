"""labsky-feed: show what the agent is doing on a labsky wall display, without showing what it is working on.

Hooks only enqueue a short sanitized line; a daemon thread ships batches to POST <LABSKY_URL>/api/events.
Silent (no thread, no network) until LABSKY_URL and LABSKY_EVENT_TOKEN are set. See README.md.
"""
from __future__ import annotations

from . import feed as _feed

FEED = _feed.Feed()
HANDLERS = _feed.Handlers(FEED)


def register(ctx) -> None:
    for name in ("on_tool_start", "post_tool_call", "on_session_start", "on_session_end", "subagent_start",
                 "subagent_stop", "pre_llm_call", "post_llm_call", "pre_approval_request",
                 "post_approval_response"):
        ctx.register_hook(name, getattr(HANDLERS, name))

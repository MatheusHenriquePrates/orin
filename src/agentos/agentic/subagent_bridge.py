"""Small files that carry the background-subagent controls between Orin's processes.

The API runs in one process and the agent in another, so a flag one of them keeps in memory never reaches the other:
the "send to background" button would answer 200 and free nobody, and "send now" with ``keep_subagents=true`` would
still cancel background subagents. Each conversation / turn uses tiny files here:

* ``<digest>.wait``: the agent's process says its main turn is waiting for background work (removed when it stops).
* ``<digest>.turn``: the agent's process says a releasable main turn is alive in this conversation.
* ``<digest>.release``: the API asks that turn to move to the background (removed when consumed or when the turn starts/ends).
* ``turn-<digest>.keep``: the API asks the worker to keep background subagents alive when cancelling that turn.

Nothing is written where the display mode is memory-only (in-memory databases and tests).
"""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
from typing import Any

from agentos.process_identity import process_created, same_process


def _bridge_dir(engine: Any = None) -> Path | None:
    from .background_watchdog import _resolve_modes_file_path

    modes = _resolve_modes_file_path(engine)
    if modes is None:
        return None
    return modes.parent / "subagent-bridge"


def _file(conversation_id: str, kind: str, *, engine: Any = None) -> Path | None:
    root = _bridge_dir(engine)
    if root is None or not conversation_id:
        return None
    digest = hashlib.sha256(conversation_id.encode("utf-8")).hexdigest()[:24]
    return root / f"{digest}.{kind}"


def _turn_file(turn_id: str, kind: str, *, engine: Any = None) -> Path | None:
    root = _bridge_dir(engine)
    if root is None or not turn_id:
        return None
    digest = hashlib.sha256(turn_id.encode("utf-8")).hexdigest()[:24]
    return root / f"turn-{digest}.{kind}"


def _write(path: Path | None, text: str) -> bool:
    if path is None:
        return False
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    except OSError:
        return False
    return True


def _write_owner(path: Path | None) -> bool:
    return _write(path, json.dumps({"pid": os.getpid(), "created": process_created(os.getpid())}))


def _owner_alive(path: Path | None) -> bool:
    if path is None:
        return False
    try:
        owner = json.loads(path.read_text(encoding="utf-8"))
        return same_process(int(owner["pid"]), owner["created"])
    except (OSError, ValueError, KeyError, TypeError):
        return False


def _remove(path: Path | None) -> bool:
    if path is None:
        return False
    try:
        path.unlink()
    except OSError:
        return False
    return True


@contextmanager
def waiting(conversation_id: str) -> Iterator[None]:
    """Announce, while the block runs, that this process holds the conversation's main turn waiting."""
    path = _file(conversation_id, "wait")
    _write_owner(path)
    try:
        yield
    finally:
        _remove(path)


def someone_waits(conversation_id: str) -> bool:
    """Whether a live process announced a wait; a file left by a process that died does not count."""
    return _owner_alive(_file(conversation_id, "wait"))


def mark_turn_active(conversation_id: str) -> bool:
    """Announce that this process runs a live releasable main turn for ``conversation_id``."""
    return _write_owner(_file(conversation_id, "turn"))


def unmark_turn_active(conversation_id: str) -> bool:
    """Clear the active main turn marker for ``conversation_id``."""
    return _remove(_file(conversation_id, "turn"))


@contextmanager
def active_turn(conversation_id: str) -> Iterator[None]:
    """Context manager announcing a live releasable main turn across processes."""
    mark_turn_active(conversation_id)
    try:
        yield
    finally:
        unmark_turn_active(conversation_id)


def turn_is_active(conversation_id: str) -> bool:
    """Whether a live process announced an active main turn; a stale file from a dead process does not count."""
    return _owner_alive(_file(conversation_id, "turn"))


def ask_release(conversation_id: str) -> bool:
    """Ask a waiting or live main turn to go to the background. False when none is alive."""
    return (someone_waits(conversation_id) or turn_is_active(conversation_id)) and _write(
        _file(conversation_id, "release"), "1"
    )


def release_asked(conversation_id: str) -> bool:
    path = _file(conversation_id, "release")
    return path is not None and path.is_file()


def take_release(conversation_id: str) -> bool:
    """Consume the request; also used to drop a stale one."""
    return _remove(_file(conversation_id, "release"))


def mark_keep_subagents(turn_id: str, *, engine: Any = None) -> bool:
    """Mark ``turn_id`` so a worker in another process preserves background subagents on cancel."""
    return _write(_turn_file(str(turn_id or ""), "keep", engine=engine), "1")


def keep_subagents_marked(turn_id: str, *, engine: Any = None) -> bool:
    """Whether another process marked ``turn_id`` as keep_subagents before cancelling it."""
    path = _turn_file(str(turn_id or ""), "keep", engine=engine)
    return path is not None and path.is_file()


def clear_keep_subagents(turn_id: str, *, engine: Any = None) -> bool:
    """Remove the per-turn keep_subagents marker once handled or overwritten by a hard cancel."""
    return _remove(_turn_file(str(turn_id or ""), "keep", engine=engine))

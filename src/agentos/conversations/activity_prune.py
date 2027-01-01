"""Two-phase, lock-friendly pruning of transient settled activity events."""
from __future__ import annotations

import logging
import time
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.engine import Engine

from agentos.conversations.sequence import is_sqlite_lock_error, sqlite_immediate_begin
from agentos.persistence.postgres.schema import conversation_activity_events, conversation_turns

_LOGGER = logging.getLogger("agentos.conversations.chat")

PRUNE_PROBE_WINDOW = 500
PRUNE_DELETE_MICRO_BATCH = 500
PRUNE_MICRO_BATCH_YIELD_SECONDS = 0.02
PRUNE_BUSY_TIMEOUT_MS = 5000
PRUNE_EARLY_STOP_GRACE_HOURS = 24
_SETTLED_TURN_STATES: tuple[str, ...] = ("completed", "failed", "cancelled")


def _utc(dt: datetime | str) -> datetime:
    if isinstance(dt, str):
        dt = datetime.fromisoformat(dt.replace("Z", "+00:00"))
    return dt.astimezone(UTC) if dt.tzinfo is not None else dt.replace(tzinfo=UTC)


def build_prune_window_stmt(
    conversation_id: str,
    event_type: str,
    *,
    cursor_id: int,
    limit: int,
):
    """Select one ascending window using ``ix_conversation_activity_conv_type_id``."""
    return (
        select(
            conversation_activity_events.c.id,
            conversation_activity_events.c.turn_id,
            conversation_activity_events.c.created_at,
        )
        .where(
            conversation_activity_events.c.conversation_id == conversation_id,
            conversation_activity_events.c.event_type == event_type,
            conversation_activity_events.c.id > cursor_id,
        )
        .order_by(conversation_activity_events.c.id.asc())
        .limit(limit)
    )


def collect_transient_activity_ids_batch(
    engine: Engine,
    *,
    eligible_by_conv: dict[str, set[str]],
    event_types: Sequence[str],
    early_stop_cutoff: datetime,
    batch_size: int,
    pair_cursors: dict[tuple[str, str], int],
    exhausted_pairs: set[tuple[str, str]],
    matched_pairs: set[tuple[str, str]],
) -> list[int]:
    """Phase 1 (read-only): collect up to ``batch_size`` candidate row IDs without a write lock."""
    batch_ids: list[int] = []
    with engine.connect() as c:
        for conversation_id, turn_ids in eligible_by_conv.items():
            if len(batch_ids) >= batch_size:
                break
            for event_type in event_types:
                if len(batch_ids) >= batch_size:
                    break
                pair_key = (conversation_id, event_type)
                if pair_key in exhausted_pairs:
                    continue
                cursor_id = pair_cursors.get(pair_key, 0)
                while len(batch_ids) < batch_size:
                    remaining = batch_size - len(batch_ids)
                    probe_limit = (
                        max(remaining, PRUNE_PROBE_WINDOW)
                        if pair_key in matched_pairs
                        else PRUNE_PROBE_WINDOW
                    )
                    rows = c.execute(
                        build_prune_window_stmt(
                            conversation_id,
                            event_type,
                            cursor_id=cursor_id,
                            limit=probe_limit,
                        )
                    ).all()
                    if not rows:
                        exhausted_pairs.add(pair_key)
                        break

                    matched_in_window = False
                    all_newer_than_early_cutoff = True
                    hit_batch_cap = False
                    for row_id, row_turn_id, row_created_at in rows:
                        rid = int(row_id)
                        cursor_id = rid
                        if str(row_turn_id) in turn_ids:
                            batch_ids.append(rid)
                            matched_in_window = True
                            matched_pairs.add(pair_key)
                            if len(batch_ids) >= batch_size:
                                hit_batch_cap = True
                                break
                        elif all_newer_than_early_cutoff:
                            if row_created_at is None or _utc(row_created_at) <= early_stop_cutoff:
                                all_newer_than_early_cutoff = False

                    pair_cursors[pair_key] = cursor_id
                    if hit_batch_cap:
                        break
                    if len(rows) < probe_limit:
                        exhausted_pairs.add(pair_key)
                        break
                    if not matched_in_window and all_newer_than_early_cutoff:
                        exhausted_pairs.add(pair_key)
                        break
    return batch_ids


def prune_transient_activity_events_for_engine(
    engine: Engine,
    *,
    event_types: Sequence[str],
    older_than_days: int = 7,
    batch_size: int = 2000,
    max_batches: int = 10,
    now: datetime | None = None,
) -> int:
    """Delete strictly transient streaming activity rows from settled turns older than ``older_than_days``.

    Phase 1 runs pure read queries (``engine.connect()``, no write lock) indexed by
    ``ix_conversation_activity_conv_type_id (conversation_id, event_type, id)``.
    Phase 2 deletes collected IDs in micro-batches of up to 500 rows with brief
    yields on SQLite so workers and heartbeats never contend against long scans.
    """
    effective_days = max(1, int(older_than_days))
    effective_batch = max(1, int(batch_size))
    effective_max_batches = max(1, int(max_batches))
    reference_now = _utc(now) if now is not None else datetime.now(UTC)
    cutoff = reference_now - timedelta(days=effective_days)
    early_stop_cutoff = cutoff + timedelta(hours=PRUNE_EARLY_STOP_GRACE_HOURS)
    is_sqlite = engine.dialect.name == "sqlite"

    try:
        with engine.connect() as c:
            eligible_rows = c.execute(
                select(
                    conversation_turns.c.turn_id,
                    conversation_turns.c.conversation_id,
                ).where(
                    conversation_turns.c.state.in_(_SETTLED_TURN_STATES),
                    conversation_turns.c.finished_at.is_not(None),
                    conversation_turns.c.finished_at < cutoff,
                )
            ).all()
    except Exception as exc:
        if is_sqlite and is_sqlite_lock_error(exc):
            _LOGGER.warning("transient sqlite lock while listing turns for activity prune: %s", exc)
            return 0
        raise

    if not eligible_rows:
        return 0

    eligible_by_conv: dict[str, set[str]] = {}
    for turn_id, conversation_id in eligible_rows:
        eligible_by_conv.setdefault(str(conversation_id), set()).add(str(turn_id))

    pair_cursors: dict[tuple[str, str], int] = {}
    exhausted_pairs: set[tuple[str, str]] = set()
    matched_pairs: set[tuple[str, str]] = set()
    total_deleted = 0

    for batch_idx in range(effective_max_batches):
        try:
            batch_ids = collect_transient_activity_ids_batch(
                engine,
                eligible_by_conv=eligible_by_conv,
                event_types=event_types,
                early_stop_cutoff=early_stop_cutoff,
                batch_size=effective_batch,
                pair_cursors=pair_cursors,
                exhausted_pairs=exhausted_pairs,
                matched_pairs=matched_pairs,
            )
        except Exception as exc:
            if is_sqlite and is_sqlite_lock_error(exc):
                _LOGGER.warning(
                    "transient sqlite lock while scanning activity events after deleting %d row(s): %s",
                    total_deleted,
                    exc,
                )
                return total_deleted
            raise

        if not batch_ids:
            break

        batch_deleted = 0
        for offset in range(0, len(batch_ids), PRUNE_DELETE_MICRO_BATCH):
            chunk = batch_ids[offset : offset + PRUNE_DELETE_MICRO_BATCH]
            try:
                with sqlite_immediate_begin(engine, busy_timeout_ms=PRUNE_BUSY_TIMEOUT_MS) as c:
                    result = c.execute(
                        delete(conversation_activity_events).where(
                            conversation_activity_events.c.id.in_(chunk)
                        )
                    )
                    batch_deleted += int(result.rowcount or 0)
            except Exception as exc:
                if is_sqlite and is_sqlite_lock_error(exc):
                    _LOGGER.warning(
                        "transient sqlite lock while deleting activity events after deleting %d row(s): %s",
                        total_deleted + batch_deleted,
                        exc,
                    )
                    return total_deleted + batch_deleted
                raise

            has_more_chunks = offset + PRUNE_DELETE_MICRO_BATCH < len(batch_ids)
            has_more_batches = len(batch_ids) >= effective_batch and batch_idx + 1 < effective_max_batches
            if is_sqlite and (has_more_chunks or has_more_batches):
                time.sleep(PRUNE_MICRO_BATCH_YIELD_SECONDS)

        total_deleted += batch_deleted
        if len(batch_ids) < effective_batch:
            break

    return total_deleted

"""Unit tests for lock-free indexed activity pruning and non-blocking scheduler maintenance."""
from __future__ import annotations

import logging
import sqlite3
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from sqlalchemy import event, insert, select, update
from sqlalchemy.exc import OperationalError

from agentos.conversations import activity_prune as prune_mod
from agentos.conversations.chat import PostgresChatStore
from agentos.persistence.postgres.schema import (
    conversation_activity_events,
    conversation_dispatches,
    conversation_turns,
    conversations,
    metadata,
)
from agentos.persistence.sqlite import create_local_engine, optimize_database, sqlite_url
from agentos.workers import scheduler as scheduler_mod


@pytest.fixture()
def sqlite_engine(tmp_path: Path):
    engine = create_local_engine(sqlite_url(tmp_path / "prune_test.db"))
    metadata.create_all(engine)
    yield engine
    engine.dispose()


def _create_turn(
    store: PostgresChatStore,
    engine,
    *,
    conversation_id: str | None = None,
    state: str,
    finished_at: datetime | None,
    key: str,
) -> tuple[str, str]:
    res = store.create(
        user_id="u1",
        conversation_id=conversation_id,
        message=f"msg-{key}",
        provider="openrouter",
        model_id="model-1",
        idempotency_key=key,
    )
    ts = finished_at or datetime.now(UTC)
    with engine.begin() as c:
        c.execute(
            update(conversation_turns)
            .where(conversation_turns.c.turn_id == res.turn_id)
            .values(state=state, finished_at=finished_at, updated_at=ts)
        )
        c.execute(
            update(conversation_dispatches)
            .where(conversation_dispatches.c.turn_id == res.turn_id)
            .values(state=state, updated_at=ts)
        )
        c.execute(
            update(conversations)
            .where(conversations.c.conversation_id == res.conversation_id)
            .values(state=state, updated_at=ts)
        )
    return res.conversation_id, res.turn_id


def _event_row(
    *,
    event_id: str,
    conversation_id: str,
    turn_id: str,
    sequence: int,
    event_type: str,
    created_at: datetime,
) -> dict[str, object]:
    return {
        "event_id": event_id,
        "conversation_id": conversation_id,
        "user_id": "u1",
        "workspace_id": None,
        "turn_id": turn_id,
        "execution_id": f"exec-{turn_id}",
        "agent_id": "main",
        "parent_agent_id": None,
        "event_type": event_type,
        "sequence": sequence,
        "summary": event_type,
        "payload": {},
        "visibility": "public",
        "created_at": created_at,
    }


def test_prune_preserves_tool_events_and_splits_sqlite_micro_batches(
    sqlite_engine,
    monkeypatch,
) -> None:
    store = PostgresChatStore(sqlite_engine)
    now = datetime.now(UTC)
    old_time = now - timedelta(days=10)
    recent_time = now - timedelta(days=2)

    cid, t_old = _create_turn(store, sqlite_engine, state="completed", finished_at=old_time, key="k-old")
    _, t_failed = _create_turn(
        store, sqlite_engine, conversation_id=cid, state="failed", finished_at=old_time, key="k-fail"
    )
    _, t_recent = _create_turn(
        store, sqlite_engine, conversation_id=cid, state="completed", finished_at=recent_time, key="k-rec"
    )
    _, t_paused = _create_turn(
        store, sqlite_engine, conversation_id=cid, state="paused", finished_at=None, key="k-pause"
    )

    rows: list[dict[str, object]] = []
    for idx in range(1100):
        rows.append(
            _event_row(
                event_id=f"old-delta-{idx}",
                conversation_id=cid,
                turn_id=t_old,
                sequence=10 + idx,
                event_type="assistant.delta",
                created_at=old_time,
            )
        )
    rows.extend(
        [
            _event_row(
                event_id="old-tool-started",
                conversation_id=cid,
                turn_id=t_old,
                sequence=2000,
                event_type="tool.started",
                created_at=old_time,
            ),
            _event_row(
                event_id="old-tool-finished",
                conversation_id=cid,
                turn_id=t_old,
                sequence=2001,
                event_type="tool.finished",
                created_at=old_time,
            ),
            _event_row(
                event_id="failed-prog",
                conversation_id=cid,
                turn_id=t_failed,
                sequence=10,
                event_type="tool.progressed",
                created_at=old_time,
            ),
            _event_row(
                event_id="recent-delta",
                conversation_id=cid,
                turn_id=t_recent,
                sequence=10,
                event_type="assistant.delta",
                created_at=recent_time,
            ),
            _event_row(
                event_id="paused-delta",
                conversation_id=cid,
                turn_id=t_paused,
                sequence=10,
                event_type="assistant.delta",
                created_at=old_time,
            ),
        ]
    )
    with sqlite_engine.begin() as c:
        c.execute(insert(conversation_activity_events), rows)

    sleeps: list[float] = []
    monkeypatch.setattr(prune_mod.time, "sleep", lambda seconds: sleeps.append(seconds))

    delete_param_counts: list[int] = []

    def _on_before_execute(_conn, _cursor, statement, parameters, _context, _executemany):
        if statement.lstrip().upper().startswith("DELETE FROM CONVERSATION_ACTIVITY_EVENTS"):
            delete_param_counts.append(len(parameters))

    event.listen(sqlite_engine, "before_cursor_execute", _on_before_execute)
    try:
        # 1101 eligible rows total; batch_size=1100, max_batches=1 leaves 1 row for next run.
        first_deleted = store.prune_transient_activity_events(
            older_than_days=7, batch_size=1100, max_batches=1
        )
        assert first_deleted == 1100
        # 1100 rows split into 500 + 500 + 100 micro-batches with yields between them.
        assert delete_param_counts == [500, 500, 100]
        assert len(sleeps) == 2

        second_deleted = store.prune_transient_activity_events(
            older_than_days=7, batch_size=1100, max_batches=1
        )
        assert second_deleted == 1

        # Third call finds 0 candidates and executes zero DELETE statements.
        delete_count_before = len(delete_param_counts)
        assert store.prune_transient_activity_events(older_than_days=7, batch_size=1100, max_batches=1) == 0
        assert len(delete_param_counts) == delete_count_before
    finally:
        event.remove(sqlite_engine, "before_cursor_execute", _on_before_execute)

    with sqlite_engine.connect() as c:
        remaining = {
            r[0]
            for r in c.execute(
                select(conversation_activity_events.c.event_id).where(
                    conversation_activity_events.c.conversation_id == cid
                )
            ).all()
        }
    assert "old-tool-started" in remaining
    assert "old-tool-finished" in remaining
    assert "recent-delta" in remaining
    assert "paused-delta" in remaining
    assert "failed-prog" not in remaining
    assert "old-delta-0" not in remaining


def test_prune_mixed_conversation_early_stops_and_handles_backdated_finished_at(sqlite_engine) -> None:
    store = PostgresChatStore(sqlite_engine)
    now = datetime.now(UTC)
    old_time = now - timedelta(days=10)
    recent_time = now - timedelta(days=1)

    # Mixed conversation: 25 old events followed by 1,200 recent events (> cutoff + 24h).
    cid_mixed, t_old = _create_turn(store, sqlite_engine, state="completed", finished_at=old_time, key="mix-old")
    _, t_recent = _create_turn(
        store, sqlite_engine, conversation_id=cid_mixed, state="completed", finished_at=recent_time, key="mix-rec"
    )
    mixed_rows = [
        _event_row(
            event_id=f"mix-old-{i}",
            conversation_id=cid_mixed,
            turn_id=t_old,
            sequence=10 + i,
            event_type="assistant.delta",
            created_at=old_time,
        )
        for i in range(25)
    ] + [
        _event_row(
            event_id=f"mix-rec-{i}",
            conversation_id=cid_mixed,
            turn_id=t_recent,
            sequence=10 + i,
            event_type="assistant.delta",
            created_at=recent_time,
        )
        for i in range(1200)
    ]

    # Backdated-turn conversation: turn.finished_at is 10d ago, but events keep created_at=now.
    cid_backdated, t_backdated = _create_turn(
        store, sqlite_engine, state="cancelled", finished_at=old_time, key="back-old"
    )
    _, t_backdated_recent = _create_turn(
        store, sqlite_engine, conversation_id=cid_backdated, state="completed", finished_at=recent_time, key="back-rec"
    )
    backdated_rows = [
        _event_row(
            event_id=f"back-old-{i}",
            conversation_id=cid_backdated,
            turn_id=t_backdated,
            sequence=10 + i,
            event_type="assistant.delta",
            created_at=now,
        )
        for i in range(4)
    ] + [
        _event_row(
            event_id=f"back-rec-{i}",
            conversation_id=cid_backdated,
            turn_id=t_backdated_recent,
            sequence=10 + i,
            event_type="assistant.delta",
            created_at=now,
        )
        for i in range(4)
    ]

    with sqlite_engine.begin() as c:
        c.execute(insert(conversation_activity_events), mixed_rows + backdated_rows)

    mixed_delta_queries = 0

    def _count_mixed_delta(_conn, _cursor, statement, parameters, _context, _executemany):
        nonlocal mixed_delta_queries
        if "FROM conversation_activity_events" in statement and isinstance(parameters, tuple):
            if cid_mixed in parameters and "assistant.delta" in parameters:
                mixed_delta_queries += 1

    event.listen(sqlite_engine, "before_cursor_execute", _count_mixed_delta)
    try:
        deleted = store.prune_transient_activity_events(older_than_days=7, batch_size=2000, max_batches=5)
    finally:
        event.remove(sqlite_engine, "before_cursor_execute", _count_mixed_delta)

    assert deleted == 25 + 4
    # Window 1 finds the 25 old + 475 recent; Window 2 sees 500 recent (> cutoff+24h) and early-stops.
    assert mixed_delta_queries == 2

    with sqlite_engine.connect() as c:
        remaining_mixed = c.execute(
            select(conversation_activity_events.c.event_id).where(
                conversation_activity_events.c.conversation_id == cid_mixed,
                conversation_activity_events.c.event_type == "assistant.delta",
            )
        ).scalars().all()
        remaining_backdated = c.execute(
            select(conversation_activity_events.c.event_id).where(
                conversation_activity_events.c.conversation_id == cid_backdated,
                conversation_activity_events.c.event_type == "assistant.delta",
            )
        ).scalars().all()

    assert len(remaining_mixed) == 1200
    assert sorted(remaining_backdated) == [f"back-rec-{i}" for i in range(4)]


def test_prune_query_plan_uses_conv_type_id_index_without_scan_or_temp_btree(sqlite_engine) -> None:
    store = PostgresChatStore(sqlite_engine)
    old_time = datetime.now(UTC) - timedelta(days=10)
    recent_time = datetime.now(UTC) - timedelta(days=1)
    cid, t_old = _create_turn(store, sqlite_engine, state="completed", finished_at=old_time, key="eqp-target")

    # Seed realistic multi-conversation distribution so sqlite_stat1 reflects normal selectivity.
    rows: list[dict[str, object]] = [
        _event_row(
            event_id=f"eqp-ev-{i}",
            conversation_id=cid,
            turn_id=t_old,
            sequence=10 + i,
            event_type="assistant.delta",
            created_at=old_time,
        )
        for i in range(50)
    ]
    for conv_idx in range(10):
        other_cid = f"noise-conv-{conv_idx}"
        for seq_idx in range(30):
            rows.append(
                _event_row(
                    event_id=f"noise-{conv_idx}-{seq_idx}",
                    conversation_id=other_cid,
                    turn_id=f"noise-turn-{conv_idx}",
                    sequence=1 + seq_idx,
                    event_type="tool.finished" if seq_idx % 2 == 0 else "assistant.delta",
                    created_at=recent_time,
                )
            )

    with sqlite_engine.begin() as c:
        c.execute(insert(conversation_activity_events), rows)

    # Populate sqlite_stat1 just like production after PRAGMA optimize.
    assert optimize_database(sqlite_engine).ok is True

    captured: list[tuple[str, object]] = []

    def _capture(_conn, _cursor, statement, parameters, _context, _executemany):
        upper = statement.lstrip().upper()
        if upper.startswith("SELECT") and "CONVERSATION_ACTIVITY_EVENTS" in upper:
            captured.append((statement, parameters))

    event.listen(sqlite_engine, "before_cursor_execute", _capture)
    try:
        deleted = store.prune_transient_activity_events(older_than_days=7, batch_size=2000, max_batches=2)
    finally:
        event.remove(sqlite_engine, "before_cursor_execute", _capture)

    assert deleted == 50
    assert captured, "expected at least one indexed SELECT on conversation_activity_events"

    with sqlite_engine.connect() as c:
        raw_conn = c.connection.driver_connection
        for statement, parameters in captured:
            cur = raw_conn.cursor()
            try:
                cur.execute(f"EXPLAIN QUERY PLAN {statement}", parameters)
                plan_lines = [str(row[-1]) for row in cur.fetchall()]
            finally:
                cur.close()
            plan = " | ".join(plan_lines)
            assert "ix_conversation_activity_conv_type_id" in plan, plan
            assert "SCAN conversation_activity_events" not in plan, plan
            assert "TEMP B-TREE" not in plan.upper(), plan


def test_prune_transient_activity_events_handles_transient_sqlite_lock(
    sqlite_engine,
    monkeypatch,
    caplog,
) -> None:
    store = PostgresChatStore(sqlite_engine)
    old_time = datetime.now(UTC) - timedelta(days=10)
    cid, t_old = _create_turn(store, sqlite_engine, state="completed", finished_at=old_time, key="lock-1")
    with sqlite_engine.begin() as c:
        c.execute(
            insert(conversation_activity_events),
            [
                _event_row(
                    event_id=f"lock-ev-{i}",
                    conversation_id=cid,
                    turn_id=t_old,
                    sequence=10 + i,
                    event_type="assistant.delta",
                    created_at=old_time,
                )
                for i in range(600)
            ],
        )

    real_begin = prune_mod.sqlite_immediate_begin
    call_count = 0

    def _flaky_begin(engine, *, busy_timeout_ms=None):
        nonlocal call_count
        call_count += 1
        if call_count == 2:
            raise OperationalError("DELETE ...", {}, sqlite3.OperationalError("database is locked"))
        return real_begin(engine, busy_timeout_ms=busy_timeout_ms)

    monkeypatch.setattr(prune_mod, "sqlite_immediate_begin", _flaky_begin)
    monkeypatch.setattr(prune_mod.time, "sleep", lambda _s: None)

    with caplog.at_level(logging.WARNING, logger="agentos.conversations.chat"):
        deleted = store.prune_transient_activity_events(older_than_days=7, batch_size=1000, max_batches=2)

    # First micro-batch of 500 succeeded; second hit transient lock and returned partial progress safely.
    assert deleted == 500
    assert any("transient sqlite lock" in rec.message for rec in caplog.records)


def test_scheduler_maintenance_prunes_non_blocking_respects_delay_and_busy_states(
    sqlite_engine,
) -> None:
    assert scheduler_mod.PRUNE_INITIAL_DELAY_SECONDS == 180.0

    started = threading.Event()
    release = threading.Event()
    caller_thread_id = threading.get_ident()
    worker_thread_ids: list[int] = []

    chat_store = MagicMock()

    def _slow_prune(*, batch_size: int, max_batches: int) -> int:
        worker_thread_ids.append(threading.get_ident())
        started.set()
        release.wait(timeout=5.0)
        return batch_size * max_batches

    chat_store.prune_transient_activity_events.side_effect = _slow_prune
    pipeline_store = MagicMock()

    boot_mono = 500.0
    initial_due = boot_mono + scheduler_mod.PRUNE_INITIAL_DELAY_SECONDS
    prune_state: dict[str, object] = {
        "future": None,
        "next_prune_mono": initial_due,
        "next_pipeline_prune_mono": initial_due,
        "next_pulse_prune_mono": initial_due,
    }
    pulse_state: dict[str, object] = {"future": None}
    optimize_state: dict[str, object] = {"future": None, "next_run_mono": 0.0}

    with ThreadPoolExecutor(max_workers=1) as executor:
        # Before PRUNE_INITIAL_DELAY_SECONDS elapses, nothing is submitted.
        assert (
            scheduler_mod._maybe_run_maintenance_prunes(
                chat_store=chat_store,
                pipeline_store=pipeline_store,
                engine=sqlite_engine,
                executor=executor,
                state=prune_state,
                now_mono=boot_mono + 60.0,
                pulse_state=pulse_state,
                optimize_state=optimize_state,
            )
            is False
        )

        # While Pulse is running, maintenance prunes must wait.
        busy_pulse: Future[None] = Future()
        pulse_state["future"] = busy_pulse
        assert (
            scheduler_mod._maybe_run_maintenance_prunes(
                chat_store=chat_store,
                pipeline_store=pipeline_store,
                engine=sqlite_engine,
                executor=executor,
                state=prune_state,
                now_mono=initial_due + 1.0,
                pulse_state=pulse_state,
                optimize_state=optimize_state,
            )
            is False
        )
        pulse_state["future"] = None

        # While PRAGMA optimize is running, maintenance prunes must wait.
        busy_opt: Future[None] = Future()
        optimize_state["future"] = busy_opt
        assert (
            scheduler_mod._maybe_run_maintenance_prunes(
                chat_store=chat_store,
                pipeline_store=pipeline_store,
                engine=sqlite_engine,
                executor=executor,
                state=prune_state,
                now_mono=initial_due + 1.0,
                pulse_state=pulse_state,
                optimize_state=optimize_state,
            )
            is False
        )
        optimize_state["future"] = None

        # Once due and idle, submits non-blocking on maintenance_executor.
        assert (
            scheduler_mod._maybe_run_maintenance_prunes(
                chat_store=chat_store,
                pipeline_store=pipeline_store,
                engine=sqlite_engine,
                executor=executor,
                state=prune_state,
                now_mono=initial_due + 1.0,
                pulse_state=pulse_state,
                optimize_state=optimize_state,
            )
            is True
        )
        assert started.wait(timeout=3.0)
        assert worker_thread_ids == [worker_thread_ids[0]]
        assert worker_thread_ids[0] != caller_thread_id

        # While in flight, neither another prune nor PRAGMA optimize is enqueued.
        assert (
            scheduler_mod._maybe_run_maintenance_prunes(
                chat_store=chat_store,
                pipeline_store=pipeline_store,
                engine=sqlite_engine,
                executor=executor,
                state=prune_state,
                now_mono=initial_due + 2.0,
                pulse_state=pulse_state,
                optimize_state=optimize_state,
            )
            is False
        )
        assert (
            scheduler_mod._maybe_optimize_database(
                sqlite_engine,
                executor,
                optimize_state,
                now_mono=initial_due + 2.0,
                pulse_state=pulse_state,
                prune_state=prune_state,
            )
            is False
        )

        release.set()
        in_flight = prune_state["future"]
        assert isinstance(in_flight, Future)
        in_flight.result(timeout=5.0)

        # Next tick harvests updated schedules without re-submitting immediately.
        assert (
            scheduler_mod._maybe_run_maintenance_prunes(
                chat_store=chat_store,
                pipeline_store=pipeline_store,
                engine=sqlite_engine,
                executor=executor,
                state=prune_state,
                now_mono=initial_due + 3.0,
                pulse_state=pulse_state,
                optimize_state=optimize_state,
            )
            is False
        )
        assert prune_state["future"] is None
        assert prune_state["next_prune_mono"] == pytest.approx(
            initial_due + 1.0 + scheduler_mod.ACTIVITY_PRUNE_BACKLOG_INTERVAL_SECONDS
        )
        assert prune_state["next_pipeline_prune_mono"] == pytest.approx(
            initial_due + 1.0 + scheduler_mod.PIPELINE_PRUNE_INTERVAL_SECONDS
        )
        assert prune_state["next_pulse_prune_mono"] == pytest.approx(
            initial_due + 1.0 + scheduler_mod.PULSE_EVENT_PRUNE_INTERVAL_SECONDS
        )
        pipeline_store.prune.assert_called_once()


def test_scheduler_prune_helpers_warn_and_reschedule_on_sqlite_lock(caplog) -> None:
    lock_err = OperationalError("DELETE ...", {}, sqlite3.OperationalError("database is locked"))

    chat_store = MagicMock()
    chat_store.prune_transient_activity_events.side_effect = lock_err
    pipeline_store = MagicMock()
    pipeline_store.prune.side_effect = lock_err

    with caplog.at_level(logging.WARNING, logger="agentos.workers.scheduler"):
        next_act = scheduler_mod._maybe_prune_activity_events(chat_store, now_mono=200.0, next_prune_mono=0.0)
        next_pipe = scheduler_mod._maybe_prune_pipeline_runs(pipeline_store, now_mono=200.0, next_prune_mono=0.0)

    assert next_act == pytest.approx(200.0 + scheduler_mod.ACTIVITY_PRUNE_BACKLOG_INTERVAL_SECONDS)
    assert next_pipe == pytest.approx(200.0 + scheduler_mod.PIPELINE_PRUNE_INTERVAL_SECONDS)
    assert sum(1 for r in caplog.records if "transient sqlite lock" in r.message) >= 2


def test_run_scheduler_loop_does_not_prune_on_boot_tick(sqlite_engine, monkeypatch) -> None:
    stop_event = threading.Event()
    prune_called = False

    def _forbid_prune(*_args, **_kwargs):
        nonlocal prune_called
        prune_called = True
        return 0.0

    monkeypatch.setattr(scheduler_mod, "_maybe_prune_activity_events", _forbid_prune)
    monkeypatch.setattr(scheduler_mod, "_maybe_prune_pipeline_runs", _forbid_prune)
    monkeypatch.setattr(scheduler_mod, "_maybe_prune_pulse_events", _forbid_prune)
    monkeypatch.setattr(scheduler_mod, "_maybe_run_pulse_cycles", lambda *_a, **_k: False)
    monkeypatch.setattr(scheduler_mod, "_maybe_run_instruction_lint", lambda *_a, **_k: [])
    monkeypatch.setattr(scheduler_mod, "_reconcile_pending_pulse_action_dispatches", lambda *_a, **_k: [])

    real_heartbeat = scheduler_mod.ScheduledChatService.heartbeat

    def _heartbeat_and_stop(self, worker_id: str):
        try:
            return real_heartbeat(self, worker_id)
        finally:
            stop_event.set()

    monkeypatch.setattr(scheduler_mod.ScheduledChatService, "heartbeat", _heartbeat_and_stop)

    scheduler_mod.run_scheduler_loop(
        stop_event,
        engine=sqlite_engine,
        configure_logging=False,
        poll_seconds=0.01,
        notification_router=None,
    )
    assert prune_called is False

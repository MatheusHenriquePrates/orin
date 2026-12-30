"""The API and the agent run in different processes: the background controls must cross from one to the other."""
from __future__ import annotations

from collections.abc import Iterator
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

import pytest

from agentos.agentic import subagent_bridge
from agentos.agentic.background_agents import BACKGROUND_AGENTS
from agentos.agentic.background_wait import wait_for_background_work
from agentos.agentic.background_watchdog import get_subagent_mode, set_modes_storage_path_for_tests

CHAT = "chat_bridge"


@pytest.fixture(autouse=True)
def _background_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ORIN_DEFAULT_SUBAGENT_MODE", raising=False)


@pytest.fixture
def modes_file(tmp_path: Path) -> Iterator[Path]:
    path = tmp_path / "subagent_modes.json"
    set_modes_storage_path_for_tests(path)
    yield path
    set_modes_storage_path_for_tests(None)


def _other_process(modes: Path, code: str) -> str:
    """Run ``code`` in another Python process that uses the same data folder, like the API does."""
    prelude = "from agentos.agentic.background_agents import BACKGROUND_AGENTS as B\nfrom agentos.agentic.background_watchdog import *\n"
    env = {**os.environ, "ORIN_SUBAGENT_MODES_PATH": str(modes), "PYTHONPATH": os.pathsep.join(p for p in sys.path if p)}
    result = subprocess.run([sys.executable, "-c", prelude + code], capture_output=True, text=True, env=env, timeout=60, check=True)
    return result.stdout.strip()


class _WithARunningJob:
    """A toolset whose background job never ends, so only a release can free the turn."""

    def awaited_background_processes(self) -> list[dict[str, object]]:
        return [{"pid": 1, "label": "render"}]


def test_a_mode_chosen_in_another_process_is_seen_at_once(modes_file: Path) -> None:
    assert get_subagent_mode(CHAT) == "background"
    _other_process(modes_file, f"set_subagent_mode({CHAT!r}, 'inline')")
    assert get_subagent_mode(CHAT) == "inline"
    _other_process(modes_file, f"set_subagent_mode({CHAT!r}, 'background')")
    assert get_subagent_mode(CHAT) == "background"


def test_the_button_pressed_in_another_process_frees_the_waiting_turn(modes_file: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from agentos.agentic import background_wait

    monkeypatch.setattr(background_wait, "awaited_processes", lambda _toolset: [{"pid": 1, "label": "render"}])
    monkeypatch.setattr(background_wait, "_process_finished", lambda _toolset: False)
    waiter = threading.Thread(
        target=wait_for_background_work,
        args=(CHAT, _WithARunningJob()),
        kwargs={"timeout": 50, "cancelled": lambda: False},
        daemon=True,
    )
    waiter.start()
    deadline = time.monotonic() + 5
    while not subagent_bridge.someone_waits(CHAT) and time.monotonic() < deadline:
        time.sleep(0.02)
    assert waiter.is_alive()

    code = f"print(B.has_active_wait({CHAT!r}), B.request_release_to_background({CHAT!r}))"
    assert _other_process(modes_file, code) == "True True"

    waiter.join(timeout=10)
    assert not waiter.is_alive()
    assert BACKGROUND_AGENTS.consume_release_to_background(CHAT) is True
    assert BACKGROUND_AGENTS.consume_release_to_background(CHAT) is False
    assert not BACKGROUND_AGENTS.has_active_wait(CHAT)


def test_a_release_with_nobody_waiting_leaves_nothing_behind(modes_file: Path) -> None:
    assert _other_process(modes_file, f"print(B.request_release_to_background({CHAT!r}))") == "False"
    assert not BACKGROUND_AGENTS.is_release_requested(CHAT)


def test_a_wait_left_by_a_dead_process_does_not_count(modes_file: Path) -> None:
    with subagent_bridge.waiting(CHAT):
        marker = next((modes_file.parent / "subagent-bridge").glob("*.wait"))
        owner = json.loads(marker.read_text(encoding="utf-8"))
        marker.write_text(json.dumps({**owner, "created": "another start"}), encoding="utf-8")
        assert not subagent_bridge.someone_waits(CHAT)


def test_a_turn_marker_left_by_a_dead_process_does_not_count(modes_file: Path) -> None:
    with subagent_bridge.active_turn(CHAT):
        marker = next((modes_file.parent / "subagent-bridge").glob("*.turn"))
        owner = json.loads(marker.read_text(encoding="utf-8"))
        marker.write_text(json.dumps({**owner, "created": "another start"}), encoding="utf-8")
        assert not subagent_bridge.turn_is_active(CHAT)
        assert not subagent_bridge.ask_release(CHAT)


def test_release_from_other_process_frees_check_subagent_wait_without_cancelling_subagent(
    modes_file: Path, tmp_path: Path
) -> None:
    """Two real OS processes: process B clicks release while process A's main turn is blocked in check_subagent."""
    from concurrent.futures import Future

    from agentos.agentic.background_agents import BackgroundAgentEntry
    from agentos.agentic.background_watchdog import set_subagent_mode
    from agentos.agentic.session import TurnSession
    from agentos.agentic.tools._shared import ToolOutcome
    from agentos.persistence.postgres.conversation_agents import ConversationAgentStore
    from agentos.persistence.postgres.schema import metadata
    from agentos.persistence.sqlite import create_local_engine

    conv_id = "chat_two_proc_check"
    set_subagent_mode(conv_id, "inline")

    engine = create_local_engine(f"sqlite:///{(tmp_path / 'bridge_check.db').as_posix()}")
    metadata.create_all(engine)

    class _MinStore:
        def history_for_turn(self, _turn):
            return []

        def record_activity(self, *_a, **_kw):
            return None

    turn = {
        "turn_id": "turn-two-proc-1",
        "conversation_id": conv_id,
        "user_id": "u1",
        "provider": "openai",
        "model_id": "gpt-4o",
    }
    session = TurnSession(
        turn=turn,
        store=_MinStore(),
        agents_store=ConversationAgentStore(engine, conversation_id=conv_id, user_id="u1"),
        memory_store=None,
        provider_factory=lambda: None,
        workspace_root=tmp_path,
    )

    sub_future: Future[ToolOutcome] = Future()
    sub_cancel = threading.Event()
    aid = "agent:two-proc-worker"
    BACKGROUND_AGENTS.register(
        BackgroundAgentEntry(
            agent_id=aid,
            conversation_id=conv_id,
            name="worker",
            output_file=".orin/agent-outputs/worker.md",
            status="running",
            started_at=time.monotonic(),
            finished_at=None,
            summary="",
            cancel=sub_cancel,
            future=sub_future,
        )
    )
    session._background_subagents[aid] = {
        "future": sub_future,
        "agent_id": aid,
        "agent_name": "worker",
        "subagent_type": "general",
        "cancel": sub_cancel,
        "output_file": ".orin/agent-outputs/worker.md",
    }

    result_box: dict[str, object] = {}
    entered = threading.Event()

    def _run_check() -> None:
        BACKGROUND_AGENTS.begin_turn(conv_id)
        try:
            entered.set()
            t0 = time.monotonic()
            out = session._check_subagent(aid, wait_seconds=60)
            result_box["elapsed"] = time.monotonic() - t0
            result_box["outcome"] = out
        finally:
            BACKGROUND_AGENTS.end_turn(conv_id)

    try:
        worker = threading.Thread(target=_run_check, daemon=True)
        worker.start()
        assert entered.wait(timeout=3.0)
        deadline = time.monotonic() + 3.0
        while not subagent_bridge.turn_is_active(conv_id) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert subagent_bridge.turn_is_active(conv_id)
        assert not subagent_bridge.someone_waits(conv_id)

        # Separate OS process (like the API server) triggers release_waiting while main is stuck in check_subagent.
        t_click = time.monotonic()
        assert _other_process(modes_file, f"print(B.request_release_to_background({conv_id!r}))") == "True"

        worker.join(timeout=3.0)
        assert not worker.is_alive(), "Main turn stuck in check_subagent did not exit within 3s"
        assert (time.monotonic() - t_click) < 3.0
        out = result_box["outcome"]
        assert isinstance(out, ToolOutcome)
        assert out.status == "succeeded"
        assert out.payload["status"] == "running"
        # Subagent must NOT be cancelled.
        assert not sub_cancel.is_set()
        assert not sub_future.cancelled()
        assert BACKGROUND_AGENTS.running(conv_id)
    finally:
        BACKGROUND_AGENTS.clear_for_tests()
        engine.dispose()


def test_release_from_other_process_frees_read_process_output_for_main_only(
    modes_file: Path, tmp_path: Path
) -> None:
    """Two real OS processes: release frees main's read_process_output(block=true) without killing the job,
    and never interrupts a subagent's read_process_output(block=true)."""
    from agentos.agentic.agent_tools import AgentToolset
    from agentos.agentic.workspace import ConversationWorkspace

    conv_id = "chat_two_proc_read_out"
    ws = ConversationWorkspace(tmp_path / "ws", conv_id)
    main_toolset = AgentToolset(ws, conversation_id=conv_id, initiator_kind="person")
    sub_toolset = AgentToolset(ws, conversation_id=conv_id, initiator_kind="subagent")

    proc = subprocess.Popen(
        [sys.executable, "-c", "import time; print('started', flush=True); time.sleep(30)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    try:
        log_file = ws.root / ".orin" / "logs" / f"proc-{proc.pid}.log"
        log_file.parent.mkdir(parents=True, exist_ok=True)
        log_file.write_text("started\n", encoding="utf-8")
        manifest_path = ws.root / ".orin" / "logs" / "processes.json"
        manifest_path.write_text(
            json.dumps({str(proc.pid): {"command": "sleep 30", "log_path": str(log_file), "started_at": "2026-01-01"}}),
            encoding="utf-8",
        )

        # 1) Main agent blocked in read_process_output(block=True) exits promptly on cross-process release.
        res_box: dict[str, object] = {}
        started_wait = threading.Event()

        def _main_wait() -> None:
            BACKGROUND_AGENTS.begin_turn(conv_id)
            try:
                started_wait.set()
                res_box["result"] = main_toolset.read_process_output(pid=proc.pid, block=True, wait_seconds=30)
            finally:
                BACKGROUND_AGENTS.end_turn(conv_id)

        t = threading.Thread(target=_main_wait, daemon=True)
        t.start()
        assert started_wait.wait(timeout=3.0)
        time.sleep(0.1)
        t_click = time.monotonic()
        assert _other_process(modes_file, f"print(B.request_release_to_background({conv_id!r}))") == "True"
        t.join(timeout=3.0)
        assert not t.is_alive()
        assert (time.monotonic() - t_click) < 3.0
        res = res_box["result"]
        assert isinstance(res, dict) and res["payload"]["running"] is True
        # The background process itself must still be alive (never cut mid-command).
        assert proc.poll() is None

        # 2) Subagent blocked in read_process_output(block=True) ignores a main-turn release request.
        BACKGROUND_AGENTS.begin_turn(conv_id)
        try:
            assert _other_process(modes_file, f"print(B.request_release_to_background({conv_id!r}))") == "True"
            t0 = time.monotonic()
            sub_res = sub_toolset.read_process_output(pid=proc.pid, block=True, wait_seconds=1)
            elapsed = time.monotonic() - t0
            assert elapsed >= 0.75, f"Subagent wait should NOT be aborted by main release (got {elapsed:.2f}s)"
            assert isinstance(sub_res, dict) and sub_res["payload"]["running"] is True
        finally:
            BACKGROUND_AGENTS.end_turn(conv_id)
    finally:
        BACKGROUND_AGENTS.clear_for_tests()
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


def test_stale_release_is_dropped_on_turn_start_and_turn_end(modes_file: Path) -> None:
    """A release from turn 1 (or a leftover .release file) must never spill into turn 2."""
    conv_id = "chat_stale_release"
    # 1) Release requested during turn 1 and never consumed is dropped by end_turn.
    BACKGROUND_AGENTS.begin_turn(conv_id)
    assert _other_process(modes_file, f"print(B.request_release_to_background({conv_id!r}))") == "True"
    assert BACKGROUND_AGENTS.is_release_requested(conv_id) is True
    BACKGROUND_AGENTS.end_turn(conv_id)
    assert BACKGROUND_AGENTS.is_release_requested(conv_id) is False
    assert not subagent_bridge.release_asked(conv_id)
    assert not subagent_bridge.turn_is_active(conv_id)

    # 2) Even if a stale .release file was manually left on disk before turn 2 begins, begin_turn drops it.
    stale_path = subagent_bridge._file(conv_id, "release")
    assert stale_path is not None
    stale_path.parent.mkdir(parents=True, exist_ok=True)
    stale_path.write_text("1", encoding="utf-8")
    assert subagent_bridge.release_asked(conv_id) is True

    BACKGROUND_AGENTS.begin_turn(conv_id)
    try:
        assert BACKGROUND_AGENTS.is_release_requested(conv_id) is False
        assert not subagent_bridge.release_asked(conv_id)
    finally:
        BACKGROUND_AGENTS.end_turn(conv_id)


def test_keep_subagents_crosses_processes_and_cleans_up_while_plain_cancel_stops_subagents(
    modes_file: Path, tmp_path: Path
) -> None:
    """Two real OS processes: API cancels with keep_subagents=True (writes bridge file before state=cancelling),
    worker in another process reads it, preserves the running subagent, and clears the marker."""
    from concurrent.futures import Future

    from agentos.agentic.background_agents import BackgroundAgentEntry
    from agentos.agentic.session import TurnSession
    from agentos.agentic.tools._shared import ToolOutcome
    from agentos.conversations.chat import ChatApplication, PostgresChatStore
    from agentos.persistence.postgres.conversation_agents import ConversationAgentStore
    from agentos.persistence.postgres.schema import conversation_turns, metadata
    from agentos.persistence.sqlite import create_local_engine
    from sqlalchemy import select, update

    db_path = tmp_path / "keep_cross_proc.db"
    engine = create_local_engine(f"sqlite:///{db_path.as_posix()}")
    metadata.create_all(engine)
    store = PostgresChatStore(engine)
    app = ChatApplication(store)

    try:
        # --- Case 1: cancel with keep_subagents=True from another process ---
        created = app.create(
            user_id="u1",
            message="start work",
            provider="openai",
            model_id="gpt-4o",
            idempotency_key="idem-keep-1",
        )
        conv_id = created.conversation_id
        turn_id = created.turn_id
        with engine.begin() as c:
            c.execute(update(conversation_turns).where(conversation_turns.c.turn_id == turn_id).values(state="running"))

        cancel_code = (
            "from agentos.conversations.chat import PostgresChatStore\n"
            "from agentos.persistence.sqlite import create_local_engine\n"
            f"eng = create_local_engine('sqlite:///{db_path.as_posix()}')\n"
            "st = PostgresChatStore(eng)\n"
            f"out = st.request_cancel({conv_id!r}, 'u1', keep_subagents=True)\n"
            "eng.dispose()\n"
            "print(len(out['cancelling']))\n"
        )
        assert _other_process(modes_file, cancel_code) == "1"

        # Worker process sees both cancelling state AND keep_subagents marker via the bridge.
        with engine.connect() as c:
            st_row = c.execute(select(conversation_turns.c.state).where(conversation_turns.c.turn_id == turn_id)).first()
            assert st_row is not None and st_row.state in {"cancelling", "cancelled"}
        assert store.keep_subagents_requested(turn_id) is True
        assert subagent_bridge.keep_subagents_marked(turn_id) is True

        sub_cancel = threading.Event()
        sub_future: Future[ToolOutcome] = Future()
        aid = "agent:keep-me"
        BACKGROUND_AGENTS.register(
            BackgroundAgentEntry(
                agent_id=aid,
                conversation_id=conv_id,
                name="keeper",
                output_file=".orin/agent-outputs/keeper.md",
                status="running",
                started_at=time.monotonic(),
                finished_at=None,
                summary="",
                cancel=sub_cancel,
                future=sub_future,
            )
        )
        session = TurnSession(
            turn={"turn_id": turn_id, "conversation_id": conv_id, "user_id": "u1", "provider": "openai", "model_id": "gpt-4o", "state": "cancelling"},
            store=store,
            chat_store=store,
            agents_store=ConversationAgentStore(engine, conversation_id=conv_id, user_id="u1"),
            memory_store=None,
            provider_factory=lambda: None,
            workspace_root=tmp_path,
            cancelled=lambda _t: True,
        )
        session._background_subagents[aid] = {
            "future": sub_future,
            "agent_id": aid,
            "agent_name": "keeper",
            "subagent_type": "general",
            "cancel": sub_cancel,
            "output_file": ".orin/agent-outputs/keeper.md",
        }
        assert session._keep_subagents_requested() is True
        session.close_background_subagents()

        # Subagent survived and marker was cleaned up after closing.
        assert not sub_cancel.is_set()
        assert BACKGROUND_AGENTS.get(conv_id, aid).status == "running"
        assert subagent_bridge.keep_subagents_marked(turn_id) is False

        # --- Case 2: cancel WITHOUT keep_subagents from another process still stops the subagent ---
        created2 = app.send(
            "u1",
            conv_id,
            "hard stop",
            "idem-keep-2",
            provider="openai",
            model_id="gpt-4o",
        )
        turn_id2 = created2.turn_id
        with engine.begin() as c:
            c.execute(update(conversation_turns).where(conversation_turns.c.turn_id == turn_id2).values(state="running"))

        hard_cancel_code = (
            "from agentos.conversations.chat import PostgresChatStore\n"
            "from agentos.persistence.sqlite import create_local_engine\n"
            f"eng = create_local_engine('sqlite:///{db_path.as_posix()}')\n"
            "st = PostgresChatStore(eng)\n"
            f"out = st.request_cancel({conv_id!r}, 'u1', keep_subagents=False)\n"
            "eng.dispose()\n"
            "print(len(out['cancelling']))\n"
        )
        assert _other_process(modes_file, hard_cancel_code) == "1"
        assert store.keep_subagents_requested(turn_id2) is False
        assert subagent_bridge.keep_subagents_marked(turn_id2) is False

        session2 = TurnSession(
            turn={"turn_id": turn_id2, "conversation_id": conv_id, "user_id": "u1", "provider": "openai", "model_id": "gpt-4o", "state": "cancelling"},
            store=store,
            chat_store=store,
            agents_store=ConversationAgentStore(engine, conversation_id=conv_id, user_id="u1"),
            memory_store=None,
            provider_factory=lambda: None,
            workspace_root=tmp_path,
            cancelled=lambda _t: True,
        )
        session2._background_subagents[aid] = {
            "future": sub_future,
            "agent_id": aid,
            "agent_name": "keeper",
            "subagent_type": "general",
            "cancel": sub_cancel,
            "output_file": ".orin/agent-outputs/keeper.md",
        }
        session2.close_background_subagents()
        assert sub_cancel.is_set()
        assert BACKGROUND_AGENTS.get(conv_id, aid).status == "stopped"
    finally:
        BACKGROUND_AGENTS.clear_for_tests()
        engine.dispose()


def test_keep_subagents_marker_is_written_before_state_becomes_cancelling(
    modes_file: Path, tmp_path: Path
) -> None:
    """Guarantees race-freedom: at the exact instant SQL UPDATE sets state='cancelling', the marker is already on disk."""
    from sqlalchemy import event, update

    from agentos.conversations.chat import ChatApplication, PostgresChatStore
    from agentos.persistence.postgres.schema import conversation_turns, metadata
    from agentos.persistence.sqlite import create_local_engine

    db_path = tmp_path / "keep_order.db"
    engine = create_local_engine(f"sqlite:///{db_path.as_posix()}")
    metadata.create_all(engine)
    store = PostgresChatStore(engine)
    app = ChatApplication(store)

    try:
        created = app.create(
            user_id="u1",
            message="ordering check",
            provider="openai",
            model_id="gpt-4o",
            idempotency_key="idem-order-1",
        )
        turn_id = created.turn_id
        with engine.begin() as c:
            c.execute(update(conversation_turns).where(conversation_turns.c.turn_id == turn_id).values(state="running"))

        observed_marked_at_update: list[bool] = []

        @event.listens_for(engine, "before_cursor_execute")
        def _spy(_conn, _cursor, statement, _parameters, _context, _executemany):
            if "UPDATE conversation_turns" in statement and "state" in statement:
                observed_marked_at_update.append(subagent_bridge.keep_subagents_marked(turn_id, engine=engine))

        store.request_cancel(created.conversation_id, "u1", keep_subagents=True)
        assert observed_marked_at_update, "Expected UPDATE conversation_turns during request_cancel"
        assert observed_marked_at_update[0] is True
    finally:
        subagent_bridge.clear_keep_subagents(turn_id, engine=engine)
        engine.dispose()

"""Tests for always-background subagents, mode lock, consecutive poll counting (free & alongside modes),
pure-wait shell command detection, internal sync exclusions, and structured output delivery on wake.
"""
from __future__ import annotations

import json
from pathlib import Path
import threading
import time
from typing import Any

from fastapi.testclient import TestClient
import pytest

from agentos.agentic.agent_tools import AgentToolset
from agentos.agentic.background_agents import (
    BACKGROUND_AGENTS,
    BackgroundAgentEntry,
    format_subagent_notifications,
)
from agentos.agentic.background_handoff import (
    BACKGROUND_CHECK_STILL_RUNNING_NOTE,
    BACKGROUND_POLLING_CLOSING_INSTRUCTION,
    SUBAGENT_BACKGROUND_PROMPT_BULLET,
    evaluate_background_handoff_after_tools,
    format_background_subagent_started,
    is_pure_wait_shell_command,
)
from agentos.agentic.background_watchdog import (
    clear_for_tests as clear_watchdog_for_tests,
    get_subagent_mode,
    set_modes_storage_path_for_tests,
    set_subagent_mode,
    subagent_mode_locked,
)
from agentos.agentic.provider_stream import NormalizedStreamItem, StreamKind
from agentos.agentic.runtime import AgenticLimits, AgenticTurnRuntime
from agentos.agentic.session import SubagentCaller, TurnSession, build_system_prompt
from agentos.agentic.settings import AgentRuntimeSettingsStore
from agentos.agentic.structured_output import canonical_json
from agentos.agentic.tools._shared import ToolDefinition, ToolOutcome
from agentos.agentic.workspace import ConversationWorkspace
from agentos.api.gateway import ApiServices, create_app
from agentos.api.security import AuthenticatedPrincipal, InMemorySecurityService
from agentos.code_mode.system_prompt import CodePromptOptions, render_code_system_prompt
from agentos.conversations.chat import ChatApplication, PostgresChatStore
from agentos.persistence.postgres.conversation_agents import ConversationAgentStore
from agentos.persistence.postgres.schema import metadata
from agentos.persistence.sqlite import create_local_engine
from agentos.providers.claude_cli.native_loop import isolated_cli_note


@pytest.fixture(autouse=True)
def _clean_bg(monkeypatch: pytest.MonkeyPatch):
    # These tests cover the shipped default: subagents locked to the background.
    monkeypatch.delenv("ORIN_SUBAGENT_MODE_LOCKED", raising=False)
    monkeypatch.delenv("ORIN_DEFAULT_SUBAGENT_MODE", raising=False)
    BACKGROUND_AGENTS.clear_for_tests()
    clear_watchdog_for_tests()
    yield
    BACKGROUND_AGENTS.clear_for_tests()
    clear_watchdog_for_tests()


def _text_batch(text: str) -> list[NormalizedStreamItem]:
    return [
        NormalizedStreamItem(StreamKind.TEXT, 1, text=text),
        NormalizedStreamItem(StreamKind.FINISH, 2, finish_reason="stop"),
    ]


def _tool_call_step(call_id: str, name: str, args_json: str) -> list[NormalizedStreamItem]:
    return [
        NormalizedStreamItem(
            StreamKind.TOOL_CALL,
            1,
            tool_call_id=call_id,
            tool_name=name,
            arguments_delta=args_json,
        ),
        NormalizedStreamItem(StreamKind.FINISH, 2, finish_reason="tool_calls"),
    ]


class _BlockingChildProvider:
    """Blocks until ``release`` is set so we can assert a launch returned immediately in the background."""

    def __init__(self, release: threading.Event, started: threading.Event, answer: str = "child finished") -> None:
        self._release = release
        self._started = started
        self._answer = answer

    def stream(self, _request: dict[str, Any]):
        self._started.set()
        self._release.wait(timeout=60.0)
        return iter(_text_batch(self._answer))


class _MinStore:
    def __init__(self, engine: Any = None) -> None:
        self._engine = engine

    def history_for_turn(self, _turn: Any) -> list[dict[str, Any]]:
        return []

    def record_activity(self, *_a: Any, **_kw: Any) -> None:
        return None


def _make_session(
    tmp_path: Path,
    *,
    conv_id: str,
    child_provider_factory: Any,
    conversation_mode: str = "chat",
    turn_extra: dict[str, Any] | None = None,
) -> tuple[TurnSession, Any]:
    engine = create_local_engine(f"sqlite:///{(tmp_path / f'{conv_id}.db').as_posix()}")
    metadata.create_all(engine)
    turn: dict[str, Any] = {
        "turn_id": f"turn-{conv_id}",
        "assistant_message_id": f"msg-{conv_id}",
        "conversation_id": conv_id,
        "user_id": "u1",
        "provider": "openai",
        "model_id": "gpt-4o",
        "conversation_mode": conversation_mode,
        "code_mode": "code" if conversation_mode == "code" else "chat",
        **(turn_extra or {}),
    }
    session = TurnSession(
        turn=turn,
        store=_MinStore(engine),
        agents_store=ConversationAgentStore(engine, conversation_id=conv_id, user_id="u1"),
        memory_store=None,
        provider_factory=lambda: _BlockingChildProvider(threading.Event(), threading.Event()),
        child_provider_factory=child_provider_factory,
        workspace_root=tmp_path / f"ws-{conv_id}",
        conversation_mode=conversation_mode,
    )
    return session, engine


# ==============================================================================
# Requirement 1: Always-background launch for main agent + sync internal callers
# ==============================================================================


def test_main_run_subagent_and_agent_tool_force_background_when_omitted_or_false(tmp_path: Path) -> None:
    release = threading.Event()
    started = threading.Event()
    # The session keeps the factory it was built with, so each launch swaps the event it reports to.
    current = {"started": started}
    session, engine = _make_session(
        tmp_path,
        conv_id="conv-force-bg",
        conversation_mode="code",
        child_provider_factory=lambda _m: _BlockingChildProvider(release, current["started"], "work done"),
    )
    try:
        # 1) Omitted run_in_background returns immediately with running background subagent.
        t0 = time.monotonic()
        out_omitted = session._run_subagent("explore", "Inspect module A")
        elapsed = time.monotonic() - t0
        assert elapsed < 1.0, f"run_subagent blocked for {elapsed:.2f}s"
        assert out_omitted.status == "succeeded"
        assert out_omitted.payload.get("background") is True
        assert out_omitted.payload.get("status") == "running"
        assert out_omitted.payload.get("agent_id")
        assert "started in the background" in out_omitted.content
        assert started.wait(timeout=15.0)

        # 2) Explicit run_in_background=False is still forced to background for the main agent.
        started2 = threading.Event()
        current["started"] = started2
        t0 = time.monotonic()
        out_false = session._run_subagent("general", "Inspect module B", run_in_background=False)
        elapsed2 = time.monotonic() - t0
        assert elapsed2 < 1.0, f"run_subagent(False) blocked for {elapsed2:.2f}s"
        assert out_false.status == "succeeded"
        assert out_false.payload.get("background") is True
        assert out_false.payload.get("status") == "running"
        assert started2.wait(timeout=15.0)

        # 3) Public Claude/Code tool name `Agent` without run_in_background also launches in background.
        started3 = threading.Event()
        current["started"] = started3
        toolset = session._toolset(subagents=True, code_mode_active=True)
        toolset._public_tool_names = True
        t0 = time.monotonic()
        out_agent = toolset.invoke("Agent", {"subagent_type": "Explore", "prompt": "Inspect module C"})
        elapsed3 = time.monotonic() - t0
        assert elapsed3 < 1.0, f"Agent tool blocked for {elapsed3:.2f}s"
        assert out_agent.status == "succeeded"
        assert out_agent.payload.get("background") is True
        assert out_agent.payload.get("status") == "running"
        assert started3.wait(timeout=15.0)
    finally:
        release.set()
        session.close_background_subagents()
        engine.dispose()


def test_ask_agent_and_ask_agents_force_background_and_return_agent_ids(tmp_path: Path) -> None:
    release = threading.Event()
    started_events: list[threading.Event] = []

    def _factory(_m: str | None = None):
        ev = threading.Event()
        started_events.append(ev)
        return _BlockingChildProvider(release, ev, "done")

    session, engine = _make_session(tmp_path, conv_id="conv-ask-agents-bg", child_provider_factory=_factory)
    try:
        assert session._create_agent("Pesquisador", "Pesquisa").status == "succeeded"
        assert session._create_agent("Redator", "Escrita").status == "succeeded"

        # Single ask_agent returns immediately in background.
        t0 = time.monotonic()
        single = session._ask_agent("Pesquisador", "Investigar X")
        assert (time.monotonic() - t0) < 1.0
        assert single.status == "succeeded"
        assert single.payload.get("background") is True
        assert single.payload.get("status") == "running"
        assert "started in the background" in single.content

        # Batch ask_agents launches all in background and returns list with agent_ids + "started in the background".
        t0 = time.monotonic()
        batch = session._ask_agents([
            {"name": "Pesquisador", "task": "Investigar Y"},
            {"name": "Redator", "task": "Escrever Z"},
        ])
        assert (time.monotonic() - t0) < 1.0
        assert batch.status == "succeeded"
        assert batch.payload.get("background") is True
        assert len(batch.payload.get("agent_ids") or []) == 2
        assert "started in the background" in batch.content
        for aid in batch.payload["agent_ids"]:
            assert aid in batch.content
        assert "Pesquisador" in batch.content and "Redator" in batch.content
    finally:
        release.set()
        session.close_background_subagents()
        engine.dispose()


def test_exclusions_subagent_pipeline_pulse_and_internal_callers_stay_synchronous(tmp_path: Path) -> None:
    def _quick_factory(_m: str | None = None):
        return _BlockingChildProvider(threading.Event(), threading.Event(), "sync-answer")

    # Helper: provider that returns immediately without blocking
    class _QuickProvider:
        def __init__(self, text: str) -> None:
            self._text = text

        def stream(self, _req: dict[str, Any]):
            return iter(_text_batch(self._text))

    # 1) Subagent caller stays synchronous even with mode locked to background.
    session_sub, eng_sub = _make_session(
        tmp_path, conv_id="conv-sync-sub", child_provider_factory=lambda _m: _QuickProvider("grandchild-sync")
    )
    try:
        caller = SubagentCaller(
            agent_id="agent:parent-sub",
            name="ParentSub",
            depth=1,
            permission_mode="full_autonomy",
            cancelled=lambda _t: False,
        )
        out = session_sub._run_subagent("explore", "Find files", caller=caller)
        assert out.status == "succeeded"
        assert not out.payload.get("background")
        assert "grandchild-sync" in out.content
    finally:
        eng_sub.dispose()

    # 2) Pipeline step (pipeline_run_id) stays synchronous when run_in_background=False.
    session_pipe, eng_pipe = _make_session(
        tmp_path, conv_id="conv-sync-pipe", child_provider_factory=lambda _m: _QuickProvider("pipe-sync")
    )
    try:
        out = session_pipe._run_subagent("explore", "Run step", pipeline_run_id="pipe-1")
        assert out.status == "succeeded"
        assert not out.payload.get("background")
        assert "pipe-sync" in out.content
    finally:
        eng_pipe.dispose()

    # 3) Pulse / friend conversation stays synchronous.
    session_pulse, eng_pulse = _make_session(
        tmp_path,
        conv_id="conv-sync-pulse",
        conversation_mode="friend",
        turn_extra={"initiator_kind": "pulse"},
        child_provider_factory=lambda _m: _QuickProvider("pulse-sync"),
    )
    try:
        out = session_pulse._run_subagent("explore", "Check pulse task")
        assert out.status == "succeeded"
        assert not out.payload.get("background")
        assert "pulse-sync" in out.content
    finally:
        eng_pulse.dispose()

    # 4) Internal callers: run_child (VerificationGate) and _hook_agent (agent hooks) stay synchronous.
    session_int, eng_int = _make_session(
        tmp_path, conv_id="conv-sync-internal", child_provider_factory=lambda _m: _QuickProvider('{"ok": true}')
    )
    try:
        child_out = session_int.run_child("verifier", "Verify edits")
        assert child_out.status == "succeeded"
        assert not child_out.payload.get("background")
        assert '{"ok": true}' in child_out.content

        hook_text = session_int._hook_agent("Check hook verdict", agent="explore")
        assert '{"ok": true}' in hook_text
    finally:
        eng_int.dispose()


def test_output_schema_reaches_wake_notification_untruncated(tmp_path: Path) -> None:
    schema = {
        "type": "object",
        "required": ["items"],
        "properties": {"items": {"type": "array", "items": {"type": "string"}}},
    }
    # Long JSON (> 300 chars, which extract_report_summary alone would truncate).
    payload_obj = {"items": [f"entry-{i:03d}-payload-segment" for i in range(25)]}
    expected_json = canonical_json(payload_obj)
    assert len(expected_json) > 400

    class _JsonChild:
        def stream(self, _req: dict[str, Any]):
            return iter(_text_batch(f"```json\n{json.dumps(payload_obj)}\n```"))

    session, engine = _make_session(tmp_path, conv_id="conv-schema-bg", child_provider_factory=lambda _m: _JsonChild())
    try:
        started = session._run_subagent("general", "Produce JSON", output_schema=schema)
        assert started.status == "succeeded"
        assert started.payload.get("background") is True
        aid = str(started.payload["agent_id"])
        entry = BACKGROUND_AGENTS.get("conv-schema-bg", aid)
        assert entry is not None and entry.future is not None
        outcome = entry.future.result(timeout=15)
        assert outcome.status == "succeeded"
        assert outcome.payload["structured_output"] == payload_obj

        # Wait briefly for finally block to mark finished in BACKGROUND_AGENTS.
        deadline = time.monotonic() + 2.0
        while entry.status == "running" and time.monotonic() < deadline:
            time.sleep(0.02)
        assert entry.status == "completed"

        notification = format_subagent_notifications([entry])
        assert expected_json in notification
        assert "<structured-output>" in notification
    finally:
        session.close_background_subagents()
        engine.dispose()


# ==============================================================================
# Requirement 2: Mode locked to "background" by default, unlockable via env=off
# ==============================================================================


def test_mode_lock_overrides_stored_inline_and_unlock_restores_inline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    modes_file = tmp_path / "subagent_modes.json"
    modes_file.write_text(json.dumps({"conv-locked": "inline"}), encoding="utf-8")
    set_modes_storage_path_for_tests(modes_file)

    # Default in this build: locked to background even with "inline" stored on disk.
    monkeypatch.delenv("ORIN_SUBAGENT_MODE_LOCKED", raising=False)
    assert subagent_mode_locked() is True
    assert get_subagent_mode("conv-locked") == "background"

    # set_subagent_mode("inline") returns "background" and does NOT overwrite file with inline.
    modes_file.write_text(json.dumps({}), encoding="utf-8")
    set_modes_storage_path_for_tests(modes_file)
    assert set_subagent_mode("conv-locked", "inline") == "background"
    saved = json.loads(modes_file.read_text(encoding="utf-8"))
    assert saved.get("conv-locked") != "inline"

    # Unlocking via ORIN_SUBAGENT_MODE_LOCKED=off restores per-conversation inline mode.
    monkeypatch.setenv("ORIN_SUBAGENT_MODE_LOCKED", "off")
    assert subagent_mode_locked() is False
    assert set_subagent_mode("conv-locked", "inline") == "inline"
    assert get_subagent_mode("conv-locked") == "inline"


def test_api_subagents_mode_reports_locked_and_refuses_saving_inline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("ORIN_SUBAGENT_MODE_LOCKED", raising=False)
    db_path = tmp_path / "locked_api.db"
    engine = create_local_engine(f"sqlite:///{db_path.as_posix()}")
    metadata.create_all(engine)
    store = PostgresChatStore(engine)
    chat_app = ChatApplication(store)
    security = InMemorySecurityService()
    security.add_pat(
        "pat-1",
        AuthenticatedPrincipal(user_id="user-1", credential_ref="pat-1", scopes=frozenset({"api"})),
    )
    app = create_app(
        ApiServices(
            security=security,
            conversation_application=chat_app,
            agentic_runtime=AgentRuntimeSettingsStore(tmp_path / "rt.json"),
            workspace_root=tmp_path / "ws",
        )
    )
    client = TestClient(app)
    try:
        conv = chat_app.create(
            user_id="user-1", message="hi", provider="openai", model_id="gpt-4o", idempotency_key="k-lock-1"
        ).conversation_id

        res_get = client.get(f"/v1/conversations/{conv}/subagents/mode", headers={"Authorization": "Bearer pat-1"})
        assert res_get.status_code == 200
        body_get = res_get.json()
        assert body_get["mode"] == "background"
        assert body_get["locked"] is True

        res_put = client.put(
            f"/v1/conversations/{conv}/subagents/mode",
            json={"mode": "inline"},
            headers={"Authorization": "Bearer pat-1"},
        )
        assert res_put.status_code == 200
        body_put = res_put.json()
        assert body_put["mode"] == "background"
        assert body_put["locked"] is True
        assert body_put["released_wait"] is False

        # Unlocking makes GET report locked=False and PUT inline take effect.
        monkeypatch.setenv("ORIN_SUBAGENT_MODE_LOCKED", "off")
        res_put_unlocked = client.put(
            f"/v1/conversations/{conv}/subagents/mode",
            json={"mode": "inline"},
            headers={"Authorization": "Bearer pat-1"},
        )
        assert res_put_unlocked.status_code == 200
        assert res_put_unlocked.json()["mode"] == "inline"
        assert res_put_unlocked.json()["locked"] is False
    finally:
        engine.dispose()


# ==============================================================================
# Requirement 3: Consecutive poll counting (alongside mode) + pure-wait sleep
# ==============================================================================


@pytest.mark.parametrize(
    ("tool_name", "command", "expected"),
    [
        ("run_command", "sleep 5", True),
        ("run_command", "  sleep 10s  ", True),
        ("Bash", "sleep 0.5", True),
        ("powershell", "Start-Sleep 5", True),
        ("run_command", "Start-Sleep -Seconds 15", True),
        ("run_command", "Start-Sleep -m 500", True),
        ("run_command", "timeout /t 10", True),
        ("run_command", "timeout /t 10 /nobreak", True),
        ("run_command", "timeout.exe /nobreak /t 5", True),
        ("run_command", "sleep 2 && pytest -q", False),
        ("run_command", "sleep 1; ls -la", False),
        ("run_command", "pytest -q", False),
        ("edit_file", "sleep 5", False),
    ],
)
def test_pure_wait_shell_command_detection(tool_name: str, command: str, expected: bool) -> None:
    assert is_pure_wait_shell_command(tool_name, {"command": command}) is expected


def test_consecutive_polls_vs_work_interleaving_and_pure_sleep(tmp_path: Path) -> None:
    conv_id = "conv-consecutive"
    turn = {"conversation_id": conv_id, "turn_id": "t-cons", "conversation_mode": "code"}
    BACKGROUND_AGENTS.register(
        BackgroundAgentEntry(
            agent_id="agent:live-1",
            conversation_id=conv_id,
            name="worker",
            output_file=".orin/agent-outputs/live-1.md",
            status="running",
            started_at=time.monotonic(),
            finished_at=None,
            summary="",
            cancel=threading.Event(),
            future=None,
        )
    )
    poll = {"name": "check_subagent", "status": "succeeded", "still_running_subagent_poll": True}
    work = {"name": "run_command", "status": "succeeded", "command": "pytest -q"}
    edit = {"name": "edit_file", "status": "succeeded"}
    sleep_cmd = {"name": "run_command", "status": "succeeded", "command": "sleep 5"}
    todo_cmd = {"name": "todo_write", "status": "succeeded"}
    tool_search = {"name": "search_mcp_tools", "status": "succeeded"}

    # 1) Alongside mode: poll -> work -> poll -> work -> poll NEVER closes (count resets to 0 on work).
    count = 0
    for batch in ([poll], [work], [poll], [edit], [poll]):
        reason, count = evaluate_background_handoff_after_tools(turn, batch, current_poll_count=count)
        assert reason is None
    assert count == 1

    # 2) Same batch with poll + work counts as work and resets count to 0.
    reason, count = evaluate_background_handoff_after_tools(turn, [poll, edit], current_poll_count=2)
    assert reason is None
    assert count == 0

    # 3) 3 consecutive polls close with polling_limit.
    count = 0
    r1, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    r2, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    r3, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    assert (r1, r2, r3) == (None, None, "polling_limit")
    assert count == 3

    # 4) Pure sleep between polls does NOT reset count (and counts as waiting/poll).
    count = 0
    r1, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    assert r1 is None and count == 1
    r2, count = evaluate_background_handoff_after_tools(turn, [sleep_cmd], current_poll_count=count)
    assert r2 is None and count == 2
    r3, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    assert r3 == "polling_limit" and count == 3

    # 5) Non-work helpers (todo_write, search_mcp_tools) do NOT reset consecutive poll count.
    count = 0
    _, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    _, count = evaluate_background_handoff_after_tools(turn, [todo_cmd], current_poll_count=count)
    _, count = evaluate_background_handoff_after_tools(turn, [tool_search], current_poll_count=count)
    assert count == 1
    _, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    r3, count = evaluate_background_handoff_after_tools(turn, [poll], current_poll_count=count)
    assert r3 == "polling_limit" and count == 3

    # 6) Pure sleep WITHOUT any live background subagent never closes the turn.
    conv_no_sub = "conv-sleep-alone"
    turn_no_sub = {"conversation_id": conv_no_sub, "turn_id": "t-sleep", "conversation_mode": "code"}
    count = 0
    for _ in range(5):
        reason, count = evaluate_background_handoff_after_tools(turn_no_sub, [sleep_cmd], current_poll_count=count)
        assert reason is None


def test_runtime_alongside_work_interleaving_does_not_close_while_pure_sleep_keeps_streak(tmp_path: Path) -> None:
    class _MiniStore:
        def __init__(self, conv_id: str) -> None:
            self.turn: dict[str, Any] = {
                "turn_id": f"turn-{conv_id}",
                "assistant_message_id": f"msg-{conv_id}",
                "conversation_id": conv_id,
                "user_id": "u1",
                "provider": "openai",
                "model_id": "gpt-4o",
                "conversation_mode": "code",
            }
            self.deltas: list[str] = []

        def load(self, _tid: str) -> dict[str, Any]:
            return self.turn

        def history_for_turn(self, _t: Any) -> list[dict[str, Any]]:
            return [{"role": "user", "content": "Work alongside the subagent"}]

        def lifecycle(self, *_a: Any, **_kw: Any) -> None:
            return None

        def delta(self, _t: Any, text: str) -> None:
            self.deltas.append(text)

        def finish(self, *_a: Any, **_kw: Any) -> None:
            return None

        def fail(self, *_a: Any, **_kw: Any) -> None:
            return None

        def record_activity(self, *_a: Any, **_kw: Any) -> None:
            return None

    class _Scripted:
        def __init__(self, steps: list[list[NormalizedStreamItem]]) -> None:
            self._steps = list(steps)
            self.requests: list[dict[str, Any]] = []

        def stream(self, req: dict[str, Any]):
            self.requests.append(req)
            return iter(self._steps.pop(0) if self._steps else _text_batch("Done."))

    class _Tools(AgentToolset):
        def __init__(self, ws: ConversationWorkspace) -> None:
            super().__init__(ws)
            self.invoked: list[tuple[str, dict[str, Any]]] = []

        def definitions(self) -> list[ToolDefinition]:
            return [
                ToolDefinition(
                    "check_subagent",
                    "Check",
                    {"type": "object", "properties": {"agent_id": {"type": "string"}}},
                    handler=lambda **_kw: {},
                    kind="agent",
                ),
                ToolDefinition(
                    "run_command",
                    "Run",
                    {"type": "object", "properties": {"command": {"type": "string"}}},
                    handler=lambda **_kw: {},
                    kind="terminal",
                ),
            ]

        def invoke(self, name: str, arguments: dict[str, Any]) -> ToolOutcome:
            self.invoked.append((name, dict(arguments)))
            if name == "check_subagent":
                return ToolOutcome(
                    "succeeded",
                    "running",
                    "still running",
                    {"agent_id": "agent:w1", "status": "running", "still_running_poll": True},
                )
            return ToolOutcome("succeeded", "ok", "ok", {"command": arguments.get("command", "")})

    # Case A: poll -> work -> poll -> work -> poll -> work completes normally without closing early.
    conv_a = "conv-rt-alongside"
    BACKGROUND_AGENTS.register(
        BackgroundAgentEntry(
            agent_id="agent:w1",
            conversation_id=conv_a,
            name="worker",
            output_file=".orin/agent-outputs/w1.md",
            status="running",
            started_at=time.monotonic(),
            finished_at=None,
            summary="",
            cancel=threading.Event(),
            future=None,
        )
    )
    prov_a = _Scripted([
        _tool_call_step("c1", "check_subagent", '{"agent_id":"agent:w1"}'),
        _tool_call_step("c2", "run_command", '{"command":"pytest -q"}'),
        _tool_call_step("c3", "check_subagent", '{"agent_id":"agent:w1"}'),
        _tool_call_step("c4", "run_command", '{"command":"ruff check src"}'),
        _tool_call_step("c5", "check_subagent", '{"agent_id":"agent:w1"}'),
        _tool_call_step("c6", "run_command", '{"command":"echo final"}'),
        _text_batch("My own part is done."),
    ])
    ts_a = _Tools(ConversationWorkspace(tmp_path / "ws-a", conv_a))
    st_a = _MiniStore(conv_a)
    rt_a = AgenticTurnRuntime(
        store=st_a,
        provider=prov_a,
        toolset=ts_a,
        limits=AgenticLimits(max_iterations=12, max_actions=12, context_window_tokens=1_000_000),
    )
    res_a = rt_a.run(st_a.turn["turn_id"], turn=st_a.turn)
    assert res_a.state == "completed"
    assert len(ts_a.invoked) == 6
    assert all(req.get("tool_choice") != "none" for req in prov_a.requests)

    # Case B: poll -> sleep 5 -> poll closes gently on the 3rd wait step.
    conv_b = "conv-rt-sleep-streak"
    BACKGROUND_AGENTS.register(
        BackgroundAgentEntry(
            agent_id="agent:w2",
            conversation_id=conv_b,
            name="worker2",
            output_file=".orin/agent-outputs/w2.md",
            status="running",
            started_at=time.monotonic(),
            finished_at=None,
            summary="",
            cancel=threading.Event(),
            future=None,
        )
    )
    prov_b = _Scripted([
        _tool_call_step("s1", "check_subagent", '{"agent_id":"agent:w2"}'),
        _tool_call_step("s2", "run_command", '{"command":"sleep 5"}'),
        _tool_call_step("s3", "check_subagent", '{"agent_id":"agent:w2"}'),
        _text_batch("worker2 continues in the background."),
    ])
    ts_b = _Tools(ConversationWorkspace(tmp_path / "ws-b", conv_b))
    st_b = _MiniStore(conv_b)
    rt_b = AgenticTurnRuntime(
        store=st_b,
        provider=prov_b,
        toolset=ts_b,
        limits=AgenticLimits(max_iterations=12, max_actions=12, context_window_tokens=1_000_000),
    )
    res_b = rt_b.run(st_b.turn["turn_id"], turn=st_b.turn)
    assert res_b.state == "completed"
    assert len(ts_b.invoked) == 3
    assert prov_b.requests[3].get("tool_choice") == "none"
    assert any(
        m.get("role") == "system" and m.get("content") == BACKGROUND_POLLING_CLOSING_INSTRUCTION
        for m in prov_b.requests[3]["messages"]
    )


# ==============================================================================
# Requirement 4: Shared prompt instructions for free & alongside modes
# ==============================================================================


def test_model_instructions_cover_free_and_alongside_modes_identically_across_three_places() -> None:
    from agentos.agentic.background_handoff import BACKGROUND_MODES_RULE

    chat_prompt, _ = build_system_prompt(subagents_enabled=True, subagent_mode="background")
    code_prompt = render_code_system_prompt(
        CodePromptOptions(
            tool_names=frozenset({"read_file", "run_subagent", "check_subagent"}),
            public_names=False,
            subagent_mode="background",
        )
    )
    agy_prompt = isolated_cli_note("orin", adapter_name="antigravity", subagent_background_mode=True)

    # All three places carry the exact same shared rule text.
    assert BACKGROUND_MODES_RULE in SUBAGENT_BACKGROUND_PROMPT_BULLET
    assert BACKGROUND_MODES_RULE in chat_prompt
    assert BACKGROUND_MODES_RULE in code_prompt
    assert BACKGROUND_MODES_RULE in agy_prompt

    # Rule mentions both free default (1-2 sentences + own long-running work) and alongside mode (without touching subagent files).
    rule_lower = BACKGROUND_MODES_RULE.lower()
    assert "1 or 2" in rule_lower
    assert "long-running" in rule_lower
    assert "alongside" in rule_lower
    assert "files" in rule_lower

    # BACKGROUND_CHECK_STILL_RUNNING_NOTE must NOT unconditionally say "End your reply now".
    assert "End your reply now" not in BACKGROUND_CHECK_STILL_RUNNING_NOTE
    assert "alongside" in BACKGROUND_CHECK_STILL_RUNNING_NOTE.lower()

    # Started message also mentions both modes.
    started_msg = format_background_subagent_started("worker", "agent:1", ".orin/out.md", background_mode=True)
    assert "alongside" in started_msg.lower()
    assert "1 or 2" in started_msg.lower()

"""Tests for gentle background handoff (Parts A, B, C):
- Release during any in-flight tool (native_turn.py & runtime.py) without cutting the tool or cancelling subagents;
- Non-blocking check_subagent in background mode vs. blocking in inline mode;
- Gentle close on the 3rd running-subagent poll (only when >= 1 background subagent is alive);
- Exclusions: subagents, pipeline turns/steps, Pulse/friend conversations, and inline mode;
- Model instructions in system prompt, Code prompt, Antigravity CLI note, and run_subagent return.
"""
from __future__ import annotations

from concurrent.futures import Future
from pathlib import Path
import threading
import time
from typing import Any

import pytest

from agentos.agentic.agent_tools import AgentToolset
from agentos.agentic.background_agents import BACKGROUND_AGENTS, BackgroundAgentEntry
from agentos.agentic.background_handoff import (
    BACKGROUND_CHECK_STILL_RUNNING_NOTE,
    BACKGROUND_HANDOFF_TOOL_REFUSAL,
    BACKGROUND_POLLING_CLOSING_INSTRUCTION,
    BACKGROUND_RELEASE_CLOSING_INSTRUCTION,
    SUBAGENT_BACKGROUND_PROMPT_BULLET,
)
from agentos.agentic.background_watchdog import (
    clear_for_tests as clear_watchdog_for_tests,
    set_subagent_mode,
)
from agentos.agentic.runtime import AgenticLimits, AgenticTurnRuntime
from agentos.agentic.session import SubagentCaller, TurnSession, build_system_prompt
from agentos.agentic.tools._shared import ToolDefinition, ToolOutcome
from agentos.agentic.workspace import ConversationWorkspace
from agentos.code_mode.system_prompt import CodePromptOptions, render_code_system_prompt
from agentos.persistence.postgres.conversation_agents import ConversationAgentStore
from agentos.persistence.postgres.schema import metadata
from agentos.persistence.sqlite import create_local_engine
from agentos.agentic.provider_stream import NormalizedStreamItem, StreamKind
from agentos.providers.claude_cli.native_loop import isolated_cli_note

from tests.unit.agentic.test_native_turn import (
    TOOL_USE_ID_META_KEY,
    FakeNativeProvider,
    FakeStore,
    NativeTurnOutcome,
    NativeTurnRequest,
    NativeTurnSink,
    ScriptedHandle,
    ToolCallRequest,
    _make_init,
    _make_result,
    _make_toolset,
)


@pytest.fixture(autouse=True)
def _clean_bg():
    BACKGROUND_AGENTS.clear_for_tests()
    clear_watchdog_for_tests()
    yield
    BACKGROUND_AGENTS.clear_for_tests()
    clear_watchdog_for_tests()


def _register_live_subagent(conv_id: str, agent_id: str = "agent:bg-live", name: str = "worker") -> tuple[BackgroundAgentEntry, threading.Event]:
    cancel = threading.Event()
    entry = BackgroundAgentEntry(
        agent_id=agent_id,
        conversation_id=conv_id,
        name=name,
        output_file=f".orin/agent-outputs/{agent_id}.md",
        status="running",
        started_at=time.monotonic(),
        finished_at=None,
        summary="",
        cancel=cancel,
        future=None,
    )
    BACKGROUND_AGENTS.register(entry)
    return entry, cancel


def _make_session(
    tmp_path: Path,
    *,
    conv_id: str = "conv-handoff",
    conversation_mode: str = "chat",
    turn_extra: dict[str, Any] | None = None,
) -> tuple[TurnSession, Any]:
    engine = create_local_engine(f"sqlite:///{(tmp_path / f'{conv_id}.db').as_posix()}")
    metadata.create_all(engine)

    class _MinStore:
        def history_for_turn(self, _turn):
            return []

        def record_activity(self, *_a, **_kw):
            return None

    turn: dict[str, Any] = {
        "turn_id": f"turn-{conv_id}",
        "conversation_id": conv_id,
        "user_id": "u1",
        "provider": "openai",
        "model_id": "gpt-4o",
        "conversation_mode": conversation_mode,
        **(turn_extra or {}),
    }
    session = TurnSession(
        turn=turn,
        store=_MinStore(),
        agents_store=ConversationAgentStore(engine, conversation_id=conv_id, user_id="u1"),
        memory_store=None,
        provider_factory=lambda: None,
        workspace_root=tmp_path,
        conversation_mode=conversation_mode,
    )
    return session, engine


# ==============================================================================
# Part B: check_subagent non-blocking in background vs blocking in inline & exclusions
# ==============================================================================


def test_check_subagent_does_not_block_in_background_and_blocks_in_inline(tmp_path: Path) -> None:
    session, engine = _make_session(tmp_path, conv_id="conv-nonblock")
    try:
        conv_id = "conv-nonblock"
        fut1: Future[ToolOutcome] = Future()
        fut2: Future[ToolOutcome] = Future()
        for aid, name, fut in (("agent:s1", "S1", fut1), ("agent:s2", "S2", fut2)):
            session._agent_tree()[aid] = session.main_agent_id
            session._background_subagents[aid] = {
                "future": fut,
                "agent_id": aid,
                "agent_name": name,
                "subagent_type": "general",
                "cancel": threading.Event(),
                "output_file": session._agent_output_file(aid),
            }

        # 1) Background mode: single id and multi ids return immediately with closing hint.
        set_subagent_mode(conv_id, "background", engine=engine)
        t0 = time.monotonic()
        one = session._check_subagent("agent:s1", wait_seconds=30)
        elapsed_one = time.monotonic() - t0
        assert elapsed_one < 0.5, f"Background check_subagent blocked for {elapsed_one:.2f}s"
        assert one.status == "succeeded"
        assert one.payload["status"] == "running"
        assert one.payload.get("background_mode_no_wait") is True
        assert one.payload.get("still_running_poll") is True
        assert BACKGROUND_CHECK_STILL_RUNNING_NOTE in one.content

        t0 = time.monotonic()
        many = session._check_subagent(agent_ids=["agent:s1", "agent:s2"], wait_seconds=30)
        elapsed_many = time.monotonic() - t0
        assert elapsed_many < 0.5, f"Background multi check_subagent blocked for {elapsed_many:.2f}s"
        assert many.status == "succeeded"
        assert many.payload["status"] == "running"
        assert many.payload.get("background_mode_no_wait") is True
        assert many.payload.get("still_running_poll") is True
        assert BACKGROUND_CHECK_STILL_RUNNING_NOTE in many.content

        # 2) Inline mode: still waits for the requested duration.
        set_subagent_mode(conv_id, "inline", engine=engine)
        t0 = time.monotonic()
        inline_one = session._check_subagent("agent:s1", wait_seconds=1)
        elapsed_inline = time.monotonic() - t0
        assert elapsed_inline >= 0.75, f"Inline check_subagent should wait ~1s, got {elapsed_inline:.2f}s"
        assert inline_one.payload["status"] == "running"
        assert BACKGROUND_CHECK_STILL_RUNNING_NOTE not in inline_one.content
    finally:
        engine.dispose()


def test_exclusions_subagent_pipeline_and_pulse_keep_waiting_in_background_mode(tmp_path: Path) -> None:
    # 1) Subagent caller in background mode still blocks on wait_seconds.
    session, engine = _make_session(tmp_path, conv_id="conv-excl-sub")
    try:
        set_subagent_mode("conv-excl-sub", "background", engine=engine)
        fut: Future[ToolOutcome] = Future()
        caller = SubagentCaller(
            agent_id="agent:parent-sub",
            name="ParentSub",
            depth=1,
            permission_mode="accept_edits",
            cancelled=lambda _t: False,
        )
        session._agent_tree()["agent:parent-sub"] = session.main_agent_id
        session._agent_tree()["agent:grandchild"] = "agent:parent-sub"
        session._background_subagents["agent:grandchild"] = {
            "future": fut,
            "agent_id": "agent:grandchild",
            "agent_name": "GrandChild",
            "subagent_type": "explore",
            "cancel": threading.Event(),
            "output_file": session._agent_output_file("agent:grandchild"),
        }
        t0 = time.monotonic()
        out = session._check_subagent("agent:grandchild", wait_seconds=1, caller=caller)
        assert (time.monotonic() - t0) >= 0.75
        assert BACKGROUND_CHECK_STILL_RUNNING_NOTE not in out.content
    finally:
        engine.dispose()

    # 2) Pipeline step target in background mode still blocks on wait_seconds.
    session_p, engine_p = _make_session(tmp_path, conv_id="conv-excl-pipe")
    try:
        set_subagent_mode("conv-excl-pipe", "background", engine=engine_p)
        fut_p: Future[ToolOutcome] = Future()
        session_p._agent_tree()["agent:step-1"] = session_p.main_agent_id
        session_p._background_subagents["agent:step-1"] = {
            "future": fut_p,
            "agent_id": "agent:step-1",
            "agent_name": "Step1",
            "subagent_type": "general",
            "cancel": threading.Event(),
            "output_file": session_p._agent_output_file("agent:step-1"),
            "pipeline_run_id": "pipe-run-99",
        }
        t0 = time.monotonic()
        out_p = session_p._check_subagent("agent:step-1", wait_seconds=1)
        assert (time.monotonic() - t0) >= 0.75
        assert out_p.payload.get("still_running_poll") is not True
    finally:
        engine_p.dispose()

    # 3) Pulse / friend conversation in background mode still blocks on wait_seconds.
    session_f, engine_f = _make_session(tmp_path, conv_id="conv-excl-friend", conversation_mode="friend")
    try:
        set_subagent_mode("conv-excl-friend", "background", engine=engine_f)
        fut_f: Future[ToolOutcome] = Future()
        session_f._agent_tree()["agent:f-child"] = session_f.main_agent_id
        session_f._background_subagents["agent:f-child"] = {
            "future": fut_f,
            "agent_id": "agent:f-child",
            "agent_name": "FChild",
            "subagent_type": "general",
            "cancel": threading.Event(),
            "output_file": session_f._agent_output_file("agent:f-child"),
        }
        t0 = time.monotonic()
        out_f = session_f._check_subagent("agent:f-child", wait_seconds=1)
        assert (time.monotonic() - t0) >= 0.75
        assert BACKGROUND_CHECK_STILL_RUNNING_NOTE not in out_f.content
    finally:
        engine_f.dispose()


# ==============================================================================
# Part A & B in native_turn.py: user release during any tool + 3rd poll gentle close
# ==============================================================================


def test_native_turn_release_during_ordinary_tool_closes_gently_and_keeps_subagent(tmp_path: Path) -> None:
    store = FakeStore()
    conv_id = str(store.turn["conversation_id"])
    set_subagent_mode(conv_id, "inline")
    _entry, sub_cancel = _register_live_subagent(conv_id, "agent:live-1", "researcher")

    workspace = ConversationWorkspace(tmp_path / "ws-nat-rel", conv_id)
    (workspace.root / "notes.txt").write_text("hello world\n", encoding="utf-8")
    toolset = _make_toolset(workspace)
    tool_completed = False
    orig_invoke = toolset.invoke

    def _invoke_with_release(name: str, arguments: dict[str, Any], **kw: Any) -> ToolOutcome:
        nonlocal tool_completed
        # Simulate user clicking "Send to background" while an ordinary tool is running.
        assert BACKGROUND_AGENTS.request_release_to_background(conv_id) is True
        out = orig_invoke(name, arguments, **kw)
        tool_completed = True
        return out

    toolset.invoke = _invoke_with_release  # type: ignore[method-assign]

    def _round_1(req: NativeTurnRequest, sink: NativeTurnSink, _h: ScriptedHandle) -> NativeTurnOutcome:
        init = _make_init(req.model)
        sink.on_init(init)
        cid = "toolu_read_1"
        sink.on_tool_use_started(cid, "mcp__orin__Read")
        sink.on_tool_use_complete(cid, "mcp__orin__Read", {"file_path": "notes.txt"})
        res1 = req.executor.call_tool(
            ToolCallRequest(
                name="Read",
                arguments={"file_path": "notes.txt"},
                meta={TOOL_USE_ID_META_KEY: cid, "message_id": "msg_1"},
            )
        )
        assert res1.is_error is False
        assert "hello world" in res1.text

        # A follow-up tool call after the in-flight tool finished is refused with the handoff message.
        res2 = req.executor.call_tool(
            ToolCallRequest(
                name="Read",
                arguments={"file_path": "notes.txt"},
                meta={TOOL_USE_ID_META_KEY: "toolu_read_2", "message_id": "msg_2"},
            )
        )
        assert res2.is_error is True
        assert res2.text == BACKGROUND_HANDOFF_TOOL_REFUSAL
        return NativeTurnOutcome(result=_make_result(text=""), init=init, final_text="", exit_code=0)

    def _round_closing(req: NativeTurnRequest, sink: NativeTurnSink, _h: ScriptedHandle) -> NativeTurnOutcome:
        init = _make_init(req.model)
        sink.on_text("O subagente researcher segue trabalhando em segundo plano.")
        return NativeTurnOutcome(
            result=_make_result(text="O subagente researcher segue trabalhando em segundo plano."),
            init=init,
            final_text="O subagente researcher segue trabalhando em segundo plano.",
            exit_code=0,
        )

    fake_provider = FakeNativeProvider(handle_factory=lambda req: ScriptedHandle(req, [_round_1, _round_closing]))
    runtime = AgenticTurnRuntime(
        store=store,
        provider=fake_provider,
        toolset=toolset,
        limits=AgenticLimits(max_iterations=10, max_actions=10, context_window_tokens=1_000_000),
    )

    out = runtime.run("t1", turn=store.turn)
    assert tool_completed is True
    assert out.state == "completed"
    assert out.error_code is None
    assert out.budget_exhausted is False
    handle = fake_provider.handles[0]
    assert len(handle.sent_users) == 1
    assert handle.sent_users[0][0]["text"] == BACKGROUND_RELEASE_CLOSING_INSTRUCTION
    assert BACKGROUND_HANDOFF_TOOL_REFUSAL in handle.refused_reasons
    assert not sub_cancel.is_set()
    assert BACKGROUND_AGENTS.running(conv_id)
    assert BACKGROUND_AGENTS.held_for_person(conv_id) is False


def test_native_turn_third_running_check_subagent_poll_closes_gently_in_background_only(tmp_path: Path) -> None:
    store = FakeStore()
    conv_id = str(store.turn["conversation_id"])
    set_subagent_mode(conv_id, "background")
    _entry, sub_cancel = _register_live_subagent(conv_id, "agent:bg-poll", "builder")

    workspace = ConversationWorkspace(tmp_path / "ws-nat-poll", conv_id)

    def _fake_check_subagent(*_a: Any, **_kw: Any) -> ToolOutcome:
        return ToolOutcome(
            "succeeded",
            "builder ainda em execução",
            "Subagent 'builder' is still running.",
            {"agent_id": "agent:bg-poll", "status": "running", "still_running_poll": True},
        )

    toolset = AgentToolset(
        workspace,
        code_mode_active=True,
        public_tool_names=True,
        check_subagent=_fake_check_subagent,
        conversation_id=conv_id,
    )

    def _round_1(req: NativeTurnRequest, sink: NativeTurnSink, _h: ScriptedHandle) -> NativeTurnOutcome:
        init = _make_init(req.model)
        sink.on_init(init)
        for i in range(1, 4):
            cid = f"toolu_chk_{i}"
            sink.on_tool_use_started(cid, "mcp__orin__CheckSubagent")
            sink.on_tool_use_complete(cid, "mcp__orin__CheckSubagent", {"agent_id": "agent:bg-poll"})
            res = req.executor.call_tool(
                ToolCallRequest(
                    name="CheckSubagent",
                    arguments={"agent_id": "agent:bg-poll"},
                    meta={TOOL_USE_ID_META_KEY: cid, "message_id": f"msg_{i}"},
                )
            )
            assert res.is_error is False
        # 4th poll is refused immediately before running.
        res4 = req.executor.call_tool(
            ToolCallRequest(
                name="CheckSubagent",
                arguments={"agent_id": "agent:bg-poll"},
                meta={TOOL_USE_ID_META_KEY: "toolu_chk_4", "message_id": "msg_4"},
            )
        )
        assert res4.is_error is True
        assert res4.text == BACKGROUND_HANDOFF_TOOL_REFUSAL
        return NativeTurnOutcome(result=_make_result(text=""), init=init, final_text="", exit_code=0)

    def _round_closing(req: NativeTurnRequest, sink: NativeTurnSink, _h: ScriptedHandle) -> NativeTurnOutcome:
        init = _make_init(req.model)
        sink.on_text("O subagente builder segue rodando e o Orin vai me avisar quando concluir.")
        return NativeTurnOutcome(
            result=_make_result(text="O subagente builder segue rodando e o Orin vai me avisar quando concluir."),
            init=init,
            final_text="O subagente builder segue rodando e o Orin vai me avisar quando concluir.",
            exit_code=0,
        )

    fake_provider = FakeNativeProvider(handle_factory=lambda req: ScriptedHandle(req, [_round_1, _round_closing]))
    runtime = AgenticTurnRuntime(
        store=store,
        provider=fake_provider,
        toolset=toolset,
        limits=AgenticLimits(max_iterations=10, max_actions=20, context_window_tokens=1_000_000),
    )

    out = runtime.run("t1", turn=store.turn)
    assert out.state == "completed"
    assert out.error_code is None
    assert out.budget_exhausted is False
    handle = fake_provider.handles[0]
    assert len(handle.sent_users) == 1
    assert handle.sent_users[0][0]["text"] == BACKGROUND_POLLING_CLOSING_INSTRUCTION
    assert not sub_cancel.is_set()
    assert BACKGROUND_AGENTS.running(conv_id)


# ==============================================================================
# Part A & B in runtime.py (classic text loop): release, 3rd poll, no-live-subagent & exclusions
# ==============================================================================


class _MiniTextStore:
    def __init__(self, conv_id: str, *, turn_extra: dict[str, Any] | None = None) -> None:
        self.turn: dict[str, Any] = {
            "turn_id": f"turn-{conv_id}",
            "conversation_id": conv_id,
            "user_id": "u1",
            "assistant_message_id": f"msg-{conv_id}",
            "provider": "openai",
            "model_id": "gpt-4o",
            **(turn_extra or {}),
        }
        self.deltas: list[str] = []
        self.finished: list[dict[str, Any]] = []

    def load(self, _turn_id: str) -> dict[str, Any]:
        return self.turn

    def history_for_turn(self, _turn: dict[str, Any]) -> list[dict[str, Any]]:
        return [{"role": "user", "content": "Acompanhe os subagentes"}]

    def delta(self, _turn: dict[str, Any], text: str) -> None:
        self.deltas.append(text)

    def finish(self, _turn: dict[str, Any], **kw: Any) -> None:
        self.finished.append(kw)


class _ScriptedTextProvider:
    def __init__(self, steps: list[list[NormalizedStreamItem]]) -> None:
        self._steps = list(steps)
        self.requests: list[dict[str, Any]] = []

    def stream(self, request: dict[str, Any]):
        self.requests.append(request)
        events = self._steps.pop(0) if self._steps else [
            NormalizedStreamItem(StreamKind.TEXT, 1, text="Encerrado."),
            NormalizedStreamItem(StreamKind.FINISH, 2, finish_reason="stop"),
        ]
        return iter(events)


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


def _text_step(text: str) -> list[NormalizedStreamItem]:
    return [
        NormalizedStreamItem(StreamKind.TEXT, 1, text=text),
        NormalizedStreamItem(StreamKind.FINISH, 2, finish_reason="stop"),
    ]


class _PollToolset:
    def __init__(self, workspace: ConversationWorkspace, on_invoke: Any) -> None:
        self.workspace = workspace
        self._on_invoke = on_invoke
        self.calls: list[str] = []

    def definitions(self) -> tuple[ToolDefinition, ...]:
        return (
            ToolDefinition(
                name="check_subagent",
                description="check",
                parameters={"type": "object", "properties": {"agent_id": {"type": "string"}}},
                handler=lambda **kw: self._on_invoke("check_subagent", kw),
                kind="read",
            ),
            ToolDefinition(
                name="work_tool",
                description="work",
                parameters={"type": "object", "properties": {}},
                handler=lambda **kw: self._on_invoke("work_tool", kw),
                kind="read",
            ),
        )

    def schemas(self, allowed: Any = None) -> list[dict[str, object]]:
        defs = self.definitions()
        if allowed is not None:
            defs = tuple(d for d in defs if d.name in allowed)
        return [
            {
                "type": "function",
                "function": {"name": d.name, "description": d.description, "parameters": d.parameters},
            }
            for d in defs
        ]

    def invoke(self, name: str, arguments: dict[str, Any]) -> ToolOutcome:
        self.calls.append(name)
        return self._on_invoke(name, arguments)

    def is_read_only(self, _name: str) -> bool:
        return True

    def is_concurrency_safe(self, _name: str) -> bool:
        return True


def test_runtime_text_mode_release_and_third_poll_close_gently_without_budget_exhausted(tmp_path: Path) -> None:
    # 1) User release during a tool call in runtime.py (inline mode) -> gentle close with tool_choice="none"
    conv_rel = "conv-rt-release"
    set_subagent_mode(conv_rel, "inline")
    _entry, cancel1 = _register_live_subagent(conv_rel, "agent:rt-1", "worker-1")
    store_rel = _MiniTextStore(conv_rel)

    def _on_rel(name: str, _args: dict[str, Any]) -> ToolOutcome:
        assert BACKGROUND_AGENTS.request_release_to_background(conv_rel) is True
        return ToolOutcome("succeeded", "ok", "tool finished cleanly", {})

    prov_rel = _ScriptedTextProvider([
        _tool_call_step("c1", "work_tool", "{}"),
        _text_step("worker-1 segue em segundo plano."),
    ])
    rt_rel = AgenticTurnRuntime(
        store=store_rel,
        provider=prov_rel,
        toolset=_PollToolset(ConversationWorkspace(tmp_path / "ws-rt-rel", conv_rel), _on_rel),
        limits=AgenticLimits(max_iterations=10, max_actions=10, context_window_tokens=1_000_000),
    )
    res_rel = rt_rel.run(store_rel.turn["turn_id"], turn=store_rel.turn)
    assert res_rel.state == "completed"
    assert res_rel.budget_exhausted is False
    assert res_rel.error_code is None
    assert len(prov_rel.requests) == 2
    assert prov_rel.requests[1].get("tool_choice") == "none"
    assert any(
        m.get("role") == "system" and m.get("content") == BACKGROUND_RELEASE_CLOSING_INSTRUCTION
        for m in prov_rel.requests[1]["messages"]
    )
    assert not cancel1.is_set()

    # 2) 3rd running check_subagent poll in background mode with >=1 live subagent -> gentle close
    conv_poll = "conv-rt-poll"
    set_subagent_mode(conv_poll, "background")
    _entry2, cancel2 = _register_live_subagent(conv_poll, "agent:rt-2", "worker-2")
    store_poll = _MiniTextStore(conv_poll)

    def _on_poll(_name: str, _args: dict[str, Any]) -> ToolOutcome:
        return ToolOutcome(
            "succeeded",
            "worker-2 rodando",
            "still running",
            {"agent_id": "agent:rt-2", "status": "running", "still_running_poll": True},
        )

    prov_poll = _ScriptedTextProvider([
        _tool_call_step("p1", "check_subagent", '{"agent_id":"agent:rt-2"}'),
        _tool_call_step("p2", "check_subagent", '{"agent_id":"agent:rt-2"}'),
        _tool_call_step("p3", "check_subagent", '{"agent_id":"agent:rt-2"}'),
        _text_step("worker-2 continua rodando em segundo plano."),
    ])
    ts_poll = _PollToolset(ConversationWorkspace(tmp_path / "ws-rt-poll", conv_poll), _on_poll)
    rt_poll = AgenticTurnRuntime(
        store=store_poll,
        provider=prov_poll,
        toolset=ts_poll,
        limits=AgenticLimits(max_iterations=10, max_actions=10, context_window_tokens=1_000_000),
    )
    res_poll = rt_poll.run(store_poll.turn["turn_id"], turn=store_poll.turn)
    assert res_poll.state == "completed"
    assert res_poll.budget_exhausted is False
    assert len(ts_poll.calls) == 3
    assert prov_poll.requests[3].get("tool_choice") == "none"
    assert any(
        m.get("role") == "system" and m.get("content") == BACKGROUND_POLLING_CLOSING_INSTRUCTION
        for m in prov_poll.requests[3]["messages"]
    )
    assert not cancel2.is_set()

    # 3) Without any live background subagent in BACKGROUND_AGENTS, 3 polls do NOT force gentle close.
    conv_none = "conv-rt-no-live"
    set_subagent_mode(conv_none, "background")
    store_none = _MiniTextStore(conv_none)
    prov_none = _ScriptedTextProvider([
        _tool_call_step("p1", "check_subagent", '{"agent_id":"agent:ghost"}'),
        _tool_call_step("p2", "check_subagent", '{"agent_id":"agent:ghost"}'),
        _tool_call_step("p3", "check_subagent", '{"agent_id":"agent:ghost"}'),
        _tool_call_step("p4", "work_tool", "{}"),
        _text_step("Concluí normalmente."),
    ])
    ts_none = _PollToolset(ConversationWorkspace(tmp_path / "ws-rt-none", conv_none), _on_poll)
    rt_none = AgenticTurnRuntime(
        store=store_none,
        provider=prov_none,
        toolset=ts_none,
        limits=AgenticLimits(max_iterations=10, max_actions=10, context_window_tokens=1_000_000),
    )
    res_none = rt_none.run(store_none.turn["turn_id"], turn=store_none.turn)
    assert res_none.state == "completed"
    assert ts_none.calls == ["check_subagent", "check_subagent", "check_subagent", "work_tool"]
    assert all(req.get("tool_choice") != "none" for req in prov_none.requests)

    # 4) Inline mode, subagent turns, pipeline turns, and Pulse/friend turns are NOT closed by 3 polls.
    for label, mode, extra in (
        ("inline", "inline", {}),
        ("subagent", "background", {"is_subagent": True}),
        ("pipeline", "background", {"pipeline_run_id": "pipe-1"}),
        ("friend", "background", {"conversation_mode": "friend"}),
        ("pulse", "background", {"initiator_kind": "pulse"}),
    ):
        cid = f"conv-rt-excl-{label}"
        set_subagent_mode(cid, mode)
        _register_live_subagent(cid, f"agent:{label}", label)
        st = _MiniTextStore(cid, turn_extra=extra)
        prov = _ScriptedTextProvider([
            _tool_call_step("p1", "check_subagent", '{"agent_id":"x"}'),
            _tool_call_step("p2", "check_subagent", '{"agent_id":"x"}'),
            _tool_call_step("p3", "check_subagent", '{"agent_id":"x"}'),
            _tool_call_step("p4", "work_tool", "{}"),
            _text_step("OK"),
        ])
        ts = _PollToolset(ConversationWorkspace(tmp_path / f"ws-{cid}", cid), _on_poll)
        rt = AgenticTurnRuntime(
            store=st,
            provider=prov,
            toolset=ts,
            limits=AgenticLimits(max_iterations=10, max_actions=10, context_window_tokens=1_000_000),
        )
        # Ensure wait_for_background_work does not hang at end of inline/friend/pulse turns.
        if mode == "inline" or label in {"friend", "pulse", "pipeline"}:
            BACKGROUND_AGENTS.finish(f"agent:{label}", "completed", "done", conversation_id=cid)
            # Re-register as running only during the 4 tool rounds, then finish on work_tool.
            _register_live_subagent(cid, f"agent:{label}", label)

            def _on_poll_finish(name: str, _args: dict[str, Any], _cid=cid, _lbl=label) -> ToolOutcome:
                if name == "work_tool":
                    BACKGROUND_AGENTS.finish(f"agent:{_lbl}", "completed", "done", conversation_id=_cid)
                    BACKGROUND_AGENTS.mark_notified(_cid, f"agent:{_lbl}")
                    return ToolOutcome("succeeded", "done", "done", {})
                return _on_poll(name, _args)

            ts._on_invoke = _on_poll_finish

        res = rt.run(st.turn["turn_id"], turn=st.turn)
        assert res.state == "completed", label
        assert ts.calls == ["check_subagent", "check_subagent", "check_subagent", "work_tool"], label
        assert all(req.get("tool_choice") != "none" for req in prov.requests), label


# ==============================================================================
# Part C: System prompt, Code prompt, Antigravity note, and run_subagent return text
# ==============================================================================


def test_prompts_and_run_subagent_text_reflect_background_vs_inline_mode(tmp_path: Path) -> None:
    # 1) build_system_prompt ## Subagents
    bg_prompt, _ = build_system_prompt(subagents_enabled=True, subagent_mode="background")
    in_prompt, _ = build_system_prompt(subagents_enabled=True, subagent_mode="inline")
    assert SUBAGENT_BACKGROUND_PROMPT_BULLET in bg_prompt
    assert "15s" in bg_prompt
    assert "project rule" in bg_prompt.lower()
    assert SUBAGENT_BACKGROUND_PROMPT_BULLET not in in_prompt
    assert "check_subagent(agent_id=\"...\", wait_seconds=...)" in in_prompt

    # 2) Code mode prompt
    code_bg = render_code_system_prompt(
        CodePromptOptions(
            tool_names=frozenset({"read_file", "run_subagent", "check_subagent"}),
            public_names=False,
            subagent_mode="background",
        )
    )
    code_in = render_code_system_prompt(
        CodePromptOptions(
            tool_names=frozenset({"read_file", "run_subagent", "check_subagent"}),
            public_names=False,
            subagent_mode="inline",
        )
    )
    assert "do NOT wait or keep polling with `check_subagent`" in code_bg
    assert "15s" in code_bg
    assert "later wait for all of them with `check_subagent` (agent_ids)" in code_in

    # 3) Antigravity isolated_cli_note
    agy_bg = isolated_cli_note("orin", adapter_name="antigravity", subagent_background_mode=True)
    agy_in = isolated_cli_note("orin", adapter_name="antigravity", subagent_background_mode=False)
    assert "do NOT wait or keep polling with CheckSubagent (check_subagent)" in agy_bg
    assert "15s" in agy_bg
    assert "then wait for all of them with CheckSubagent (check_subagent)" in agy_in

    # 4) TurnSession._run_subagent(run_in_background=True) output text
    class _QuickChild:
        def stream(self, _req):
            return iter(_text_step("done"))

    session, engine = _make_session(tmp_path, conv_id="conv-prompt-run")
    session.provider_factory = lambda: _QuickChild()
    session.child_provider_factory = lambda _m: _QuickChild()
    try:
        set_subagent_mode("conv-prompt-run", "background", engine=engine)
        out_bg = session._run_subagent("explore", "Inspect repo", run_in_background=True)
        assert out_bg.status == "succeeded"
        assert "do NOT wait or keep polling with check_subagent" in out_bg.content
        assert "15s" in out_bg.content
        assert "project rule" in out_bg.content.lower()

        set_subagent_mode("conv-prompt-run", "inline", engine=engine)
        out_in = session._run_subagent("explore", "Inspect repo again", run_in_background=True)
        assert out_in.status == "succeeded"
        assert "Continue with independent work or call check_subagent(" in out_in.content
        assert "do NOT wait or keep polling" not in out_in.content
    finally:
        session.close_background_subagents()
        engine.dispose()

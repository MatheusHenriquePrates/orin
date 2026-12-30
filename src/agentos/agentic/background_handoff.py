"""Gentle handoff helpers and model instructions for background-subagent mode.

Keeps ``native_turn.py``, ``runtime.py``, ``session.py``, ``code_mode/system_prompt.py`` and
``providers/claude_cli/native_loop.py`` aligned on:
- When a main turn should wrap up calmly without cutting an in-flight tool or cancelling subagents;
- The exact model guidance used for free chat (default) and alongside work in background mode vs. inline mode;
- Tracking consecutive ``check_subagent`` polls and pure-wait shell commands against live background subagents.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import re
from typing import Any

from .background_agents import BACKGROUND_AGENTS
from .background_watchdog import auto_background_mode_active

MAX_BACKGROUND_SUBAGENT_POLLS = 3

BACKGROUND_RELEASE_CLOSING_INSTRUCTION = (
    "The person sent this work to the background. Do not call any more tools. "
    "Write 1 or 2 short sentences now stating what is still running in the background and end your reply. "
    "Orin will wake you automatically when a subagent finishes, stalls, or fails, and you will continue what remains then."
)

BACKGROUND_POLLING_CLOSING_INSTRUCTION = (
    "Background mode is active and the subagents you checked are still running. Do not call any more tools or keep polling check_subagent. "
    "Write 1 or 2 short sentences now stating what is still running in the background and end your reply. "
    "Orin's watchdog monitors them automatically and will wake you as soon as a subagent finishes, stalls, or fails, so you can continue what remains then."
)

BACKGROUND_HANDOFF_TOOL_REFUSAL = (
    "This turn is moving to the background; do not call any more tools. "
    "Write 1 or 2 short sentences stating what is still running and end your reply — "
    "Orin will wake you automatically when a subagent finishes, stalls, or fails."
)

# Shared, concise English rule embedded identically across session.py (## Subagents),
# code_mode/system_prompt.py (# Using tools) and providers/claude_cli/native_loop.py.
BACKGROUND_MODES_RULE = (
    "Every subagent you launch runs in the background automatically — never wait or poll with check_subagent "
    "(Orin's watchdog checks them every 15s and wakes you when one finishes, stalls, or fails), even if a project "
    "rule says to monitor them. Default (free chat): after launching independent subagents, write 1 or 2 short "
    "sentences stating what each one will do and end your reply; also delegate your own long-running work to a "
    "subagent so the chat stays free. Only when the person explicitly asks you to keep working alongside the "
    "subagents, continue with your own part in the same reply (without touching the subagents' files), never wait "
    "or poll, and end your reply when your part is done."
)

SUBAGENT_BACKGROUND_PROMPT_BULLET = f"- {BACKGROUND_MODES_RULE}"

BACKGROUND_CHECK_STILL_RUNNING_NOTE = (
    "Background mode is active: do not wait or poll check_subagent (Orin monitors background subagents "
    "automatically and wakes you when one finishes, stalls, or fails). Go on with your own part if the person "
    "asked you to work alongside; otherwise write 1 or 2 short sentences stating what is still running and end your reply."
)

_NON_RELEASABLE_TURN_KINDS: frozenset[str] = frozenset({"pipeline", "compact", "shell"})

_SHELL_TOOL_NAMES: frozenset[str] = frozenset({"run_command", "bash", "powershell", "exec", "terminal"})

# Tools that do NOT count as work and therefore do not reset a consecutive poll streak:
# subagent/process checks, tool discovery/search, and task/todo list management.
_NON_WORK_TOOLS: frozenset[str] = frozenset({
    "check_subagent",
    "checksubagent",
    "read_process_output",
    "taskoutput",
    "search_mcp_tools",
    "toolsearch",
    "list_mcp_catalog",
    "listmcpcatalog",
    "list_mcp_servers",
    "listmcpservers",
    "refresh_mcp_tools",
    "refreshmcptools",
    "todo_write",
    "todowrite",
    "task_list",
    "tasklist",
    "task_get",
    "taskget",
    "task_create",
    "taskcreate",
    "task_update",
    "taskupdate",
    "task_claim",
    "taskclaim",
})

# Chaining / redirection / subshell metacharacters that disqualify a command from being a pure wait.
_COMPOUND_SHELL_RE = re.compile(r"[;&|<>`\r\n]|\$\(")

# Shell wrapper prefixes like `powershell -Command "..."` or `cmd /c "..."`.
_WRAPPER_SHELL_RE = re.compile(
    r"^\s*(?:(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+\s+)*-(?:c|command)\s+|cmd(?:\.exe)?\s+/c\s+)(.+?)\s*$",
    re.IGNORECASE,
)

# Pure wait commands: `sleep N`, `Start-Sleep N`, `timeout /t N` (never blocks general shell commands).
_PURE_SLEEP_RE = re.compile(
    r"^(?:"
    r"sleep\s+\d+(?:\.\d+)?[smhd]?"
    r"|start-sleep\s+(?:(?:-s(?:econds)?|-m(?:illiseconds)?)\s+)?\d+(?:\.\d+)?"
    r"|timeout(?:\.exe)?\s+(?:/t\s+\d+(?:\s+/nobreak)?|/nobreak\s+/t\s+\d+)"
    r")$",
    re.IGNORECASE,
)


def _canonical_tool_name(name: object) -> str:
    raw = str(name or "").strip()
    if not raw:
        return ""
    if raw.startswith("mcp__"):
        parts = raw.split("__", 2)
        if len(parts) == 3 and parts[2]:
            raw = parts[2]
    return raw.strip().lower()


def is_pure_wait_shell_command(
    name: str,
    arguments: Mapping[str, Any] | str | None = None,
) -> bool:
    """True only when a shell tool call executes a standalone wait (``sleep N``, ``Start-Sleep N``, ``timeout /t N``)."""
    canon = _canonical_tool_name(name)
    if canon not in _SHELL_TOOL_NAMES:
        return False
    if isinstance(arguments, Mapping):
        raw_cmd = arguments.get("command")
    elif isinstance(arguments, str):
        raw_cmd = arguments
    else:
        raw_cmd = None
    cmd = str(raw_cmd or "").strip()
    if not cmd:
        return False
    if _COMPOUND_SHELL_RE.search(cmd):
        return False
    wrapped = _WRAPPER_SHELL_RE.match(cmd)
    if wrapped:
        inner = wrapped.group(1).strip()
        if len(inner) >= 2 and inner[0] == inner[-1] and inner[0] in {"'", '"'}:
            inner = inner[1:-1].strip()
        if not inner or _COMPOUND_SHELL_RE.search(inner):
            return False
        cmd = inner
    return bool(_PURE_SLEEP_RE.match(cmd))


def handoff_closing_instruction(reason: str | None) -> str:
    """Return the model closing prompt for the given handoff reason."""
    if reason == "polling_limit":
        return BACKGROUND_POLLING_CLOSING_INSTRUCTION
    return BACKGROUND_RELEASE_CLOSING_INSTRUCTION


def format_background_subagent_started(
    name: str,
    agent_id: str,
    output_file: str,
    *,
    background_mode: bool,
) -> str:
    """Format the ``run_subagent(run_in_background=true)`` tool message for background vs. inline mode."""
    if background_mode:
        return (
            f"Subagent '{name}' started in the background (agent_id=\"{agent_id}\"). "
            "Do not wait or poll with check_subagent (Orin's watchdog checks every 15s and wakes you when it "
            "finishes, stalls, or fails, even if a project rule says to monitor it). After any remaining launches, "
            "write 1 or 2 short sentences stating what each subagent will do and end your reply — or, if the person "
            "asked you to keep working alongside, continue with your own part (without touching the subagents' files) "
            f"and end when your part is done. Report file: {output_file}."
        )
    return (
        f"Subagent '{name}' started in the background (agent_id=\"{agent_id}\"). "
        f"Continue with independent work or call check_subagent(agent_id=\"{agent_id}\", wait_seconds=...) to inspect or await its report. "
        f"When it finishes, its report is also written to {output_file}."
    )


def format_background_subagents_batch_started(
    entries: Sequence[tuple[str, Mapping[str, Any], str, str]],
    *,
    background_mode: bool,
) -> str:
    """Format the ``ask_agents`` response when subagents were started in the background.

    Each entry is ``(name, payload, status, fallback_content)``.
    """
    lines: list[str] = []
    for name, payload, status, content in entries:
        aid = str(payload.get("agent_id") or "").strip()
        output_file = str(payload.get("output_file") or "").strip()
        if status == "succeeded" and aid:
            suffix = f" (report: {output_file})" if output_file else ""
            lines.append(f'- {name} (agent_id="{aid}"): started in the background{suffix}')
        else:
            lines.append(f"- {name}: {content}")
    if background_mode:
        lines.append(
            "\nDo not wait or poll with check_subagent (Orin's watchdog checks every 15s and wakes you when any "
            "subagent finishes, stalls, or fails, even if a project rule says to monitor them). Write 1 or 2 short "
            "sentences stating what each subagent will do and end your reply — or, if the person asked you to keep "
            "working alongside, continue with your own part (without touching the subagents' files) and end when your "
            "part is done."
        )
    else:
        lines.append(
            "\nInspect or await these subagents with check_subagent(agent_ids=[...], wait_seconds=...)."
        )
    return "\n".join(lines)


def is_still_running_subagent_poll(
    name: str,
    status: str,
    payload: Mapping[str, Any] | None,
) -> bool:
    """Whether a succeeded tool call polled one or more subagents that are still running."""
    if status != "succeeded" or not isinstance(payload, Mapping):
        return False
    canon = _canonical_tool_name(name)
    if canon not in {"check_subagent", "checksubagent", "read_process_output", "taskoutput"}:
        return False
    if payload.get("still_running_poll"):
        return True
    if canon not in {"check_subagent", "checksubagent"}:
        return False
    item_status = str(payload.get("status") or "").strip().lower()
    if item_status in {"running", "stalled"}:
        return True
    agents = payload.get("agents")
    if isinstance(agents, Sequence) and not isinstance(agents, (str, bytes)):
        return any(
            isinstance(item, Mapping) and str(item.get("status") or "").strip().lower() in {"running", "stalled"}
            for item in agents
        )
    return False


def _item_is_pure_wait_command(item: Mapping[str, Any]) -> bool:
    if bool(item.get("pure_wait_command")):
        return True
    name = str(item.get("name") or "")
    if "command" in item:
        return is_pure_wait_shell_command(name, str(item.get("command") or ""))
    args = item.get("arguments")
    if isinstance(args, Mapping):
        return is_pure_wait_shell_command(name, args)
    return False


def _item_is_work_tool(item: Mapping[str, Any]) -> bool:
    """True when a tool call represents real work (resetting a consecutive poll streak)."""
    if bool(item.get("still_running_subagent_poll")):
        return False
    if _item_is_pure_wait_command(item):
        return False
    canon = _canonical_tool_name(item.get("name"))
    if not canon:
        return False
    if canon in _NON_WORK_TOOLS:
        return False
    return True


def turn_is_releasable(
    turn: Mapping[str, Any] | None,
    *,
    is_subagent: bool = False,
    pipeline_request: Any | None = None,
    compact_request: Any | None = None,
    shell_command: Any | None = None,
) -> bool:
    """Whether an explicit user click may release this main turn to the background."""
    if is_subagent or pipeline_request is not None or compact_request is not None or shell_command is not None:
        return False
    if not isinstance(turn, Mapping):
        return True
    if bool(turn.get("is_subagent")):
        return False
    initiator = str(turn.get("initiator_kind") or "").strip().lower()
    if initiator in {"subagent", "pulse"}:
        return False
    turn_kind = str(turn.get("turn_kind") or "").strip().lower()
    if turn_kind in _NON_RELEASABLE_TURN_KINDS:
        return False
    if turn.get("pipeline_run_id"):
        return False
    conv_mode = str(turn.get("conversation_mode") or turn.get("mode") or "").strip().lower()
    if conv_mode in {"friend", "pulse"}:
        return False
    return True


def evaluate_background_handoff_after_tools(
    turn: Mapping[str, Any] | None,
    results: Sequence[Mapping[str, Any]],
    *,
    current_poll_count: int,
    engine: Any = None,
    is_subagent: bool = False,
    pipeline_request: Any | None = None,
) -> tuple[str | None, int]:
    """Check after a completed tool batch if the main turn should hand off gently to the background.

    Tracks *consecutive* polls/waits so working alongside background subagents is never cut short:
    - Any real work tool in the batch (including a batch mixing a poll and a work tool) resets the streak to 0.
    - Pure-wait shell commands (``sleep N``, ``Start-Sleep N``, ``timeout /t N``) do not reset the streak and count
      as waiting when at least one background subagent is alive.
    - Non-work metadata helpers (tool search, todo/task list updates) preserve the current streak unchanged.

    Returns ``(handoff_reason, updated_poll_count)``.
    """
    if not turn_is_releasable(turn, is_subagent=is_subagent, pipeline_request=pipeline_request):
        return None, current_poll_count
    conv_id = str(turn.get("conversation_id") or "") if isinstance(turn, Mapping) else ""
    if not conv_id:
        return None, current_poll_count

    # Explicit user click ("Send to background"): applies in both background and inline modes.
    if BACKGROUND_AGENTS.is_release_requested(conv_id):
        BACKGROUND_AGENTS.consume_release_to_background(conv_id)
        BACKGROUND_AGENTS.hold_for_person(conv_id, held=False)
        return "user_release", current_poll_count

    if not results:
        return None, current_poll_count

    if not auto_background_mode_active(
        turn,
        engine=engine,
        is_subagent=is_subagent,
        pipeline_request=pipeline_request,
    ):
        return None, current_poll_count

    # Any real work tool in the batch (even alongside a poll) counts as work and resets the consecutive streak.
    if any(_item_is_work_tool(item) for item in results):
        return None, 0

    has_live_subagent = bool(BACKGROUND_AGENTS.running(conv_id))
    poll_hits = 0
    saw_finished_check = False
    for item in results:
        if bool(item.get("still_running_subagent_poll")):
            poll_hits += 1
        elif _item_is_pure_wait_command(item):
            if has_live_subagent:
                poll_hits += 1
        elif _canonical_tool_name(item.get("name")) in {"check_subagent", "checksubagent"}:
            if str(item.get("status") or "") == "succeeded":
                saw_finished_check = True

    if poll_hits <= 0:
        if saw_finished_check:
            return None, 0
        return None, current_poll_count

    updated_count = current_poll_count + poll_hits
    if updated_count >= MAX_BACKGROUND_SUBAGENT_POLLS and has_live_subagent:
        BACKGROUND_AGENTS.hold_for_person(conv_id, held=False)
        return "polling_limit", updated_count
    return None, updated_count

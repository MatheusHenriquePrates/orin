"""SSH tunnels and remote displays are long-lived on purpose: a turn must not wait for them to finish."""
from __future__ import annotations

from typing import Any

import pytest

from agentos.agentic.tools.shell.tasks import ShellTaskTools


class _DummyTasks(ShellTaskTools):
    def _background_log_text(self, _path: str) -> str:
        return ""


@pytest.mark.parametrize(
    "command",
    [
        "ssh -N -L 6094:127.0.0.1:6094 host",
        "ssh -o ExitOnForwardFailure=yes -N -L 6094:127.0.0.1:6094 host",
        'ssh -i "C:/keys/my key" -o "ServerAliveInterval=30" -NL 6094:127.0.0.1:6094 host',
        "ssh -fN host",
        "ssh -NfL 6094:127.0.0.1:6094 host",
        "ssh -CNL 6094:127.0.0.1:6094 host",
        "ssh -R 9000:localhost:3000 user@host",
        "ssh -D 1080 user@host",
        "ssh.exe -N -L 5900:127.0.0.1:5900 user@host",
        r"C:\Windows\System32\OpenSSH\ssh.exe -NL 5900:127.0.0.1:5900 host",
        "autossh -M 0 -o ServerAliveInterval=30 -N -L 6094:127.0.0.1:6094 host",
        "nohup ssh -o ServerAliveInterval=30 -N -R 8080:localhost:8080 user@host > tunnel.log 2>&1 &",
        "bash -c 'ssh -N -L 6094:127.0.0.1:6094 host'",
        "websockify 6080 localhost:5900",
        "python -m websockify 6080 localhost:5900",
        "novnc --vnc localhost:5900 --listen 6080",
        "novnc_proxy --vnc localhost:5900",
        "x11vnc -display :99 -forever -nopw",
        "vncserver :1 -geometry 1280x720",
        "tigervnc :1",
        "xtigervnc :1 -rfbport 5901",
        "Xvfb :99 -screen 0 1280x720x24",
        "sshuttle -r user@bastion 10.0.0.0/8",
        "cloudflared --no-autoupdate tunnel --url http://localhost:3000",
        "cloudflared tunnel run my-tunnel",
        "ngrok http 3000",
        "ngrok.exe tcp 22",
        "npx localtunnel --port 3000",
        "lt --port 3000",
        "chisel client https://example.com R:8080:localhost:8080",
        "frpc -c frpc.toml",
    ],
)
def test_ssh_tunnels_and_remote_display_commands_are_long_lived(command: str) -> None:
    dummy = _DummyTasks()
    assert dummy._is_long_lived({"command": command, "auto_backgrounded": False, "status": "running"}) is True
    assert dummy._is_long_lived({"command": command, "status": "running"}) is True


@pytest.mark.parametrize(
    "entry",
    [
        {"command": 'ssh host "echo ok"', "auto_backgrounded": False},
        {"command": 'ssh host "pytest"', "auto_backgrounded": False},
        {"command": 'ssh user@host "grep -L foo bar"', "auto_backgrounded": False},
        {"command": 'ssh -p 2222 -l admin -o LogLevel=ERROR host "ls -la"', "auto_backgrounded": False},
        {"command": 'ssh -oLogLevel=ERROR -i /tmp/Nkey host "pytest -q"', "auto_backgrounded": False},
        {"command": 'ssh.exe user@host "echo -N -L"', "auto_backgrounded": False},
        {"command": "autossh -V", "auto_backgrounded": False},
        {"command": 'echo "ssh -N -L 6094:127.0.0.1:6094 host"', "auto_backgrounded": False},
        {"command": "xvfb-run pytest tests/ui", "auto_backgrounded": False},
        {"command": "cloudflared tunnel list", "auto_backgrounded": False},
        {"command": "ngrok --version", "auto_backgrounded": False},
        {"command": "pytest tests/test_websockify.py", "auto_backgrounded": False},
        {
            "command": "ssh -N -L 6094:127.0.0.1:6094 host",
            "auto_backgrounded": True,
            "backgrounded_by_time": True,
        },
        {
            "command": "websockify 6080 localhost:5900",
            "auto_backgrounded": True,
            "backgrounded_by_tool_cap": True,
        },
    ],
)
def test_ssh_non_tunnel_and_capped_commands_are_not_long_lived(entry: dict[str, Any]) -> None:
    dummy = _DummyTasks()
    assert dummy._is_long_lived(entry) is False

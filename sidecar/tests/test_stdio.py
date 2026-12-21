from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


def test_stdio_ndjson_handshake(tmp_path) -> None:
    root = Path(__file__).resolve().parents[1]
    messages = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": 1, "browserUseVersion": "1.0.2"},
        },
        {"jsonrpc": "2.0", "id": 2, "method": "health", "params": {}},
        {"jsonrpc": "2.0", "id": 3, "method": "shutdown", "params": {}},
    ]
    payload = "\n".join(json.dumps(message) for message in messages) + "\n"

    env = dict(os.environ)
    env["ANONYMIZED_TELEMETRY"] = "false"
    env["PYTHONIOENCODING"] = "utf-8"
    env["NEXUS_BROWSER_RUNTIME_DIR"] = str(tmp_path)

    process = subprocess.Popen(
        [sys.executable, "-m", "nexus_browser_service", "serve"],
        cwd=root,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        env=env,
    )
    stdout, stderr = process.communicate(payload, timeout=30)

    lines = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    assert [message.get("id") for message in lines] == [1, 2, 3]
    assert lines[0]["result"]["ok"] is True
    assert lines[0]["result"]["browserUseVersion"] == "1.0.2"
    assert lines[1]["result"]["initialized"] is True
    assert lines[2]["result"]["ok"] is True
    assert process.returncode == 0, stderr

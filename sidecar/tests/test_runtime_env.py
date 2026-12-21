from __future__ import annotations

import os

import pytest

from nexus_browser_service.runtime_env import (
    ProcessGuard,
    prepare_runtime_environment,
    sanitize_environment,
)


def test_sanitize_removes_secrets_and_keeps_runtime_vars() -> None:
    env = {
        "OPENAI_API_KEY": "x",
        "DEEPSEEK_API_KEY": "y",
        "AWS_SECRET_ACCESS_KEY": "z",
        "CUSTOM_TOKEN": "t",
        "PATH": "p",
        "APPDATA": "a",
        "NEXUS_BROWSER_HEARTBEAT_SECONDS": "5",
    }
    removed = sanitize_environment(env)
    assert set(removed) == {
        "OPENAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "AWS_SECRET_ACCESS_KEY",
        "CUSTOM_TOKEN",
    }
    assert env == {
        "PATH": "p",
        "APPDATA": "a",
        "NEXUS_BROWSER_HEARTBEAT_SECONDS": "5",
    }


def test_prepare_forces_telemetry_off() -> None:
    env = {"ANONYMIZED_TELEMETRY": "true", "API_TOKEN": "secret", "PATH": "p"}
    prepare_runtime_environment(env)
    assert env["ANONYMIZED_TELEMETRY"] == "false"
    assert env["PYTHONIOENCODING"] == "utf-8"
    assert "API_TOKEN" not in env
    assert env["PATH"] == "p"


def test_process_guard_refuses_a_second_instance(tmp_path) -> None:
    path = tmp_path / "sidecar.pid"
    first = ProcessGuard(path)
    first.acquire()
    second = ProcessGuard(path)
    with pytest.raises(RuntimeError, match="another sidecar"):
        second.acquire()
    first.release()
    second.acquire()
    second.release()


def test_process_guard_release_allows_reacquire_and_removes_pid(tmp_path) -> None:
    path = tmp_path / "sidecar.pid"
    guard = ProcessGuard(path)
    guard.acquire()
    assert path.read_text(encoding="utf-8").strip() == str(os.getpid())
    guard.release()
    assert not path.exists()

    again = ProcessGuard(path)
    again.acquire()
    again.release()

"""Runtime environment hygiene and single-instance guard."""

from __future__ import annotations

import os
import re
import tempfile
from collections.abc import MutableMapping
from pathlib import Path

_SECRET_ENV_RE = re.compile(
    r"(?i)^("
    r"(openai|anthropic|deepseek|google|gemini|groq|mistral|cohere|azure_openai)_?(api_?)?key|"
    r"aws_(access_key_id|secret_access_key|session_token)|"
    r"browser_use_api_key|"
    r"huggingface_(token|hub_token)|hf_token|"
    r".*(_token|_secret|_password)$"
    r")$"
)


def sanitize_environment(env: MutableMapping[str, str]) -> list[str]:
    """Remove secret-bearing environment variables; returns removed key names."""

    removed: list[str] = []
    for key in list(env):
        if _SECRET_ENV_RE.match(key):
            del env[key]
            removed.append(key)
    return removed


def prepare_runtime_environment(env: MutableMapping[str, str] | None = None) -> list[str]:
    """Force telemetry off and strip secrets before browser-use is imported."""

    target = os.environ if env is None else env
    target["ANONYMIZED_TELEMETRY"] = "false"
    target["PYTHONIOENCODING"] = "utf-8"
    target["NO_COLOR"] = "1"
    return sanitize_environment(target)


def runtime_dir() -> Path:
    explicit = os.environ.get("NEXUS_BROWSER_RUNTIME_DIR")
    if explicit:
        path = Path(explicit)
    else:
        base = os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()
        path = Path(base) / "nexus-agent" / "browser-service"
    path.mkdir(parents=True, exist_ok=True)
    return path


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        process_query_limited_information = 0x1000
        still_active = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(process_query_limited_information, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == still_active
        finally:
            kernel32.CloseHandle(handle)

    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class ProcessGuard:
    """Single-instance guard backed by an OS file lock.

    A pid file alone is not safe: Windows reuses pids, so a stale pid can point
    at an unrelated live process and block startup forever. The lock is released
    by the OS when the process exits, including crashes.
    """

    def __init__(self, path: Path, alive=pid_alive) -> None:
        self.path = path
        self.lock_path = Path(str(path) + '.lock')
        self._alive = alive
        self._lock_handle = None
        self.acquired = False

    def acquire(self) -> None:
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        handle = open(self.lock_path, 'a+', encoding='utf-8')
        try:
            handle.seek(0)
            handle.write('x')
            handle.flush()
            handle.seek(0)
            if os.name == 'nt':
                import msvcrt

                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            raise RuntimeError('another sidecar is running') from None

        self._lock_handle = handle
        self.path.write_text(str(os.getpid()), encoding='utf-8')
        self.acquired = True

    def release(self) -> None:
        handle = self._lock_handle
        self._lock_handle = None
        if handle is not None:
            try:
                if os.name == 'nt':
                    import msvcrt

                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(handle, fcntl.LOCK_UN)
            except OSError:
                pass
            finally:
                handle.close()

        if self.acquired:
            try:
                self.path.unlink(missing_ok=True)
            except OSError:
                pass
            self.acquired = False

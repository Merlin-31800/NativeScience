"""stdio NDJSON JSON-RPC service for the Nexus AI Browser sidecar."""

from __future__ import annotations

import asyncio
import json
import os
import platform
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from .contracts import BrowserResult
from .protocol import (
    ErrorCode,
    JSONRPC_VERSION,
    PROTOCOL_VERSION,
    RpcError,
    browser_use_version,
    error_response,
    notification,
    ok_response,
)
from .redaction import redact
from .runner import BrowserUseRunner, RunRequest
from .runtime_env import ProcessGuard, prepare_runtime_environment, runtime_dir


class JsonLineWriter:
    """One JSON object per line; safe for async code and log threads."""

    def __init__(self, stream: Any) -> None:
        self._stream = stream
        self._lock = threading.Lock()

    def write(self, message: dict[str, Any]) -> None:
        line = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            self._stream.write(line + "\n")
            self._stream.flush()


@dataclass
class RunState:
    run_id: str
    request: RunRequest
    phase: str = "queued"
    started_at: float = field(default_factory=time.monotonic)
    task: asyncio.Task[None] | None = None
    result: BrowserResult | None = None
    done: asyncio.Event = field(default_factory=asyncio.Event)


def _clamp_int(value: Any, low: int, high: int, default: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, parsed))


def _clamp_float(value: Any, low: float, high: float, default: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, parsed))


class BrowserService:
    def __init__(
        self,
        writer: Any | None = None,
        runner_factory: Any | None = None,
    ) -> None:
        self.writer = writer if writer is not None else JsonLineWriter(sys.stdout)
        self.runner_factory = runner_factory or (lambda: BrowserUseRunner())
        self.runner: Any | None = None
        self.prewarm_task: asyncio.Task[Any] | None = None
        self.initialized = False
        self.stopping = False
        self.runs: dict[str, RunState] = {}
        self.active_run_id: str | None = None
        self._started_at = time.monotonic()
        try:
            self.max_runs = max(1, min(500, int(os.environ.get("NEXUS_BROWSER_MAX_RUNS", "50"))))
        except ValueError:
            self.max_runs = 50

    # ── transport ─────────────────────────────────────────────

    async def serve(self, stdin: Any, stdout: Any) -> int:
        self.writer = JsonLineWriter(stdout)
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[str | None] = asyncio.Queue()

        def reader() -> None:
            try:
                for line in stdin:
                    loop.call_soon_threadsafe(queue.put_nowait, line)
            finally:
                try:
                    loop.call_soon_threadsafe(queue.put_nowait, None)
                except RuntimeError:
                    pass

        threading.Thread(target=reader, name="nexus-browser-stdin", daemon=True).start()

        heartbeat = asyncio.create_task(self._heartbeat_loop())
        try:
            while not self.stopping:
                line = await queue.get()
                if line is None:
                    break
                if not line.strip():
                    continue
                response = await self.handle_line(line)
                if response is not None:
                    self.writer.write(response)
        finally:
            heartbeat.cancel()
            try:
                await heartbeat
            except asyncio.CancelledError:
                pass
        return 0

    async def handle_line(self, line: str) -> dict[str, Any] | None:
        try:
            message = json.loads(line)
        except json.JSONDecodeError as error:
            return error_response(None, ErrorCode.PARSE_ERROR, f"parse error: {error.msg}")

        if not isinstance(message, dict):
            return error_response(None, ErrorCode.INVALID_REQUEST, "request must be an object")

        request_id = message.get("id")
        is_notification = "id" not in message

        if message.get("jsonrpc") != JSONRPC_VERSION:
            return error_response(request_id, ErrorCode.INVALID_REQUEST, "jsonrpc must be 2.0")

        try:
            result = await self._dispatch(message)
            if is_notification:
                return None
            return ok_response(request_id, result)
        except RpcError as error:
            if is_notification:
                return None
            return error_response(request_id, error.code, error.message, error.data)
        except Exception as error:  # noqa: BLE001 - protocol must answer, not crash
            if is_notification:
                return None
            return error_response(request_id, ErrorCode.INTERNAL_ERROR, redact(str(error)))

    async def _dispatch(self, message: dict[str, Any]) -> Any:
        method = message.get("method")
        params = message.get("params") or {}
        if not isinstance(method, str):
            raise RpcError(ErrorCode.INVALID_REQUEST, "method must be a string")
        if not isinstance(params, dict):
            raise RpcError(ErrorCode.INVALID_PARAMS, "params must be an object")

        if method == "health":
            return self._health()
        if method == "initialize":
            return self._initialize(params)
        if method == "shutdown":
            return await self._shutdown()

        if not self.initialized:
            raise RpcError(ErrorCode.NOT_INITIALIZED, "initialize must succeed before this method")

        if method == "task.start":
            return self._task_start(params)
        if method == "task.cancel":
            return await self._task_cancel(params)
        if method == "task.status":
            return self._task_status(params)
        if method == "browser.prewarm":
            return await self._browser_prewarm(params)
        if method == "browser.ready":
            return self._browser_ready()
        raise RpcError(ErrorCode.METHOD_NOT_FOUND, f"unknown method: {method}")

    def _browser_ready(self) -> dict[str, Any]:
        runner = self.runner
        return {
            "ready": bool(getattr(runner, "_started", False)),
            "starting": self.prewarm_task is not None and not self.prewarm_task.done(),
        }

    async def _browser_prewarm(self, params: dict[str, Any]) -> dict[str, Any]:
        cdp_url = str(params.get("cdpUrl") or "").strip()
        if not cdp_url:
            raise RpcError(ErrorCode.INVALID_PARAMS, "cdpUrl is required")
        runner = self.runner or self.runner_factory()
        self.runner = runner
        if not hasattr(runner, "prewarm"):
            return {"ok": True, "ready": False}
        if self.prewarm_task is not None and not self.prewarm_task.done():
            return {"ok": True, "ready": False}
        # A cold daemon can take minutes; never block task.start behind it.
        task = asyncio.create_task(runner.prewarm(cdp_url))
        self.prewarm_task = task

        def _finished(completed: asyncio.Task[Any]) -> None:
            try:
                completed.result()
            except Exception:  # noqa: BLE001 - task.start will retry
                pass

        task.add_done_callback(_finished)
        return {"ok": True, "ready": False}

    # ── methods ──────────────────────────────────────────────

    def _initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        try:
            version = int(params.get("protocolVersion"))
        except (TypeError, ValueError):
            self.initialized = False
            raise RpcError(ErrorCode.PROTOCOL_VERSION_MISMATCH, "protocolVersion is required") from None

        if version != PROTOCOL_VERSION:
            self.initialized = False
            raise RpcError(
                ErrorCode.PROTOCOL_VERSION_MISMATCH,
                f"protocolVersion {version} is not supported; expected {PROTOCOL_VERSION}",
            )

        actual = browser_use_version()
        expected = params.get("browserUseVersion")
        if expected not in (None, "") and str(expected) != actual:
            self.initialized = False
            raise RpcError(
                ErrorCode.BROWSER_USE_VERSION_MISMATCH,
                f"browser-use {expected} is required; found {actual}",
            )

        self.initialized = True
        return {
            "ok": True,
            "protocolVersion": PROTOCOL_VERSION,
            "browserUseVersion": actual,
            "python": platform.python_version(),
            "pid": os.getpid(),
        }

    def _health(self) -> dict[str, Any]:
        return {
            "ok": True,
            "pid": os.getpid(),
            "python": platform.python_version(),
            "browserUseVersion": browser_use_version(),
            "initialized": self.initialized,
            "activeRunId": self.active_run_id,
            "runsCompleted": sum(1 for state in self.runs.values() if state.done.is_set()),
            "uptimeSeconds": round(time.monotonic() - self._started_at, 1),
        }

    def _task_start(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.active_run_id is not None:
            active = self.runs.get(self.active_run_id)
            if active is not None and active.task is not None and not active.task.done():
                raise RpcError(ErrorCode.RUN_ALREADY_ACTIVE, "another run is active")

        goal = str(params.get("goal") or "").strip()
        if not goal:
            raise RpcError(ErrorCode.INVALID_PARAMS, "goal is required")

        cdp_url = str(params.get("cdpUrl") or "").strip()
        if not cdp_url:
            raise RpcError(ErrorCode.CDP_URL_REQUIRED, "cdpUrl is required")

        mode = str(params.get("mode") or "read")
        if mode not in ("read", "write"):
            raise RpcError(ErrorCode.INVALID_PARAMS, "mode must be read or write")

        policy = params.get("policy")
        model_config = params.get("modelConfig")
        self._prune_runs()
        run_id = uuid.uuid4().hex
        request = RunRequest(
            task_id=str(params.get("taskId") or run_id),
            goal=goal,
            mode=mode,
            cdp_url=cdp_url,
            max_steps=_clamp_int(params.get("maxSteps", 30), 1, 100, 30),
            timeout_seconds=_clamp_float(params.get("timeoutSeconds", 300), 1, 1800, 300),
            model=str(params["model"]) if params.get("model") else None,
            policy=policy if isinstance(policy, dict) else {},
            model_config=model_config if isinstance(model_config, dict) else None,
        )

        state = RunState(run_id=run_id, request=request)
        self.runs[run_id] = state
        self.active_run_id = run_id
        state.task = asyncio.create_task(self._run(state))
        return {"runId": run_id, "status": "running"}

    async def _task_cancel(self, params: dict[str, Any]) -> dict[str, Any]:
        run_id = str(params.get("runId") or "")
        state = self.runs.get(run_id)
        if state is None:
            raise RpcError(ErrorCode.RUN_NOT_FOUND, f"run not found: {run_id}")

        if state.task is not None and not state.task.done():
            state.task.cancel()
            try:
                await asyncio.wait_for(state.done.wait(), timeout=3.0)
            except asyncio.TimeoutError:
                raise RpcError(ErrorCode.CANCEL_TIMEOUT, "cancel did not finish within 3s") from None

        status = state.result.status if state.result is not None else "unknown"
        return {"ok": True, "status": status}

    def _task_status(self, params: dict[str, Any]) -> dict[str, Any]:
        run_id = str(params.get("runId") or "")
        state = self.runs.get(run_id)
        if state is None:
            raise RpcError(ErrorCode.RUN_NOT_FOUND, f"run not found: {run_id}")
        return {
            "runId": run_id,
            "phase": state.phase,
            "elapsed": round(time.monotonic() - state.started_at, 1),
            "steps": 0,
            "status": state.result.status if state.result is not None else state.phase,
            "result": state.result.model_dump(mode="json") if state.result is not None else None,
        }

    async def _shutdown(self) -> dict[str, Any]:
        if self.active_run_id is not None:
            state = self.runs.get(self.active_run_id)
            if state is not None and state.task is not None and not state.task.done():
                state.task.cancel()
                try:
                    await asyncio.wait_for(state.done.wait(), timeout=3.0)
                except asyncio.TimeoutError:
                    pass
        self.stopping = True
        if self.prewarm_task is not None and not self.prewarm_task.done():
            self.prewarm_task.cancel()
            try:
                await self.prewarm_task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        runner = self.runner
        if runner is not None and hasattr(runner, "close"):
            try:
                await runner.close()
            except Exception:  # noqa: BLE001 - shutdown is best-effort
                pass
        return {"ok": True}

    def _prune_runs(self) -> None:
        if len(self.runs) < self.max_runs:
            return
        completed = [
            run_id
            for run_id, state in self.runs.items()
            if state.done.is_set() and run_id != self.active_run_id
        ]
        for run_id in completed[: max(0, len(self.runs) - self.max_runs + 1)]:
            self.runs.pop(run_id, None)

    async def _heartbeat_loop(self) -> None:
        try:
            interval = float(os.environ.get("NEXUS_BROWSER_HEARTBEAT_SECONDS", "5"))
        except ValueError:
            interval = 5.0
        if interval <= 0:
            return
        while not self.stopping:
            try:
                await asyncio.sleep(interval)
            except asyncio.CancelledError:
                return
            if self.stopping:
                return
            self.notify("heartbeat", self._health())

    # ── run lifecycle ────────────────────────────────────────

    async def _run(self, state: RunState) -> None:
        result: BrowserResult | None = None
        emit = self._make_emit(state.run_id)

        try:
            state.phase = "running"
            emit("phase", {"phase": "starting"})
            runner = self.runner or self.runner_factory()
            self.runner = runner
            result = await runner.run(state.request, emit)
            if not isinstance(result, BrowserResult):
                result = BrowserResult.model_validate(result)
        except asyncio.CancelledError:
            result = BrowserResult(
                status="cancelled",
                summary="cancelled by user",
                unverified=["run cancelled"],
            )
            emit("phase", {"phase": "cancelled"})
        except Exception as error:  # noqa: BLE001 - a failed run is a result, not a crash
            message = redact(str(error))
            result = BrowserResult(status="failed", summary=message, unverified=["run failed"])
            emit("error", {"message": message})
        finally:
            if result is None:
                result = BrowserResult(
                    status="failed",
                    summary="run ended without a result",
                    unverified=["no result"],
                )
            state.result = result
            state.phase = result.status
            state.done.set()
            if self.active_run_id == state.run_id:
                self.active_run_id = None
            self.notify("task.result", {
                "runId": state.run_id,
                "result": result.model_dump(mode="json"),
            })

    def _make_emit(self, run_id: str):
        def emit(event_type: str, payload: dict[str, Any]) -> None:
            body: dict[str, Any] = {"runId": run_id, "type": event_type, "at": time.time()}
            body.update(payload or {})
            self.notify("task.event", body)

        return emit

    def notify(self, method: str, params: Any) -> None:
        self.writer.write(notification(method, params))


def serve_stdio() -> int:
    prepare_runtime_environment()
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    guard = ProcessGuard(runtime_dir() / "sidecar.pid")
    try:
        guard.acquire()
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 2

    try:
        service = BrowserService(writer=JsonLineWriter(sys.stdout))
        return asyncio.run(service.serve(sys.stdin, sys.stdout))
    finally:
        guard.release()

from __future__ import annotations

import asyncio
import json
import os

from nexus_browser_service.contracts import BrowserResult


class ListWriter:
    def __init__(self) -> None:
        self.messages: list[dict] = []

    def write(self, message: dict) -> None:
        self.messages.append(message)


def _line(method: str, params: dict | None = None, request_id: int = 1) -> str:
    return json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})


class SlowRunner:
    def __init__(self) -> None:
        self.started = asyncio.Event()

    async def run(self, request, emit) -> BrowserResult:
        self.started.set()
        await asyncio.sleep(30)
        return BrowserResult(status="partial", summary="done")


def test_health_reports_completed_runs() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter())
        response = await service.handle_line(_line("health"))
        assert response is not None
        assert "runsCompleted" in response["result"]
        assert response["result"]["runsCompleted"] == 0

    asyncio.run(scenario())


def test_heartbeat_loop_emits_notifications() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        previous = os.environ.get("NEXUS_BROWSER_HEARTBEAT_SECONDS")
        os.environ["NEXUS_BROWSER_HEARTBEAT_SECONDS"] = "0.01"
        try:
            writer = ListWriter()
            service = BrowserService(writer=writer)
            heartbeat = asyncio.create_task(service._heartbeat_loop())
            await asyncio.sleep(0.05)
            service.stopping = True
            heartbeat.cancel()
            try:
                await heartbeat
            except asyncio.CancelledError:
                pass
            assert any(message.get("method") == "heartbeat" for message in writer.messages)
        finally:
            if previous is None:
                os.environ.pop("NEXUS_BROWSER_HEARTBEAT_SECONDS", None)
            else:
                os.environ["NEXUS_BROWSER_HEARTBEAT_SECONDS"] = previous

    asyncio.run(scenario())


def test_shutdown_cancels_active_run() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        runner = SlowRunner()
        service = BrowserService(writer=ListWriter(), runner_factory=lambda: runner)
        await service.handle_line(_line("initialize", {"protocolVersion": 1}))
        start = await service.handle_line(
            _line("task.start", {"goal": "x", "cdpUrl": "http://127.0.0.1:1"}, 2)
        )
        assert start is not None
        run_id = start["result"]["runId"]
        await asyncio.wait_for(runner.started.wait(), timeout=1.0)

        shutdown = await service.handle_line(_line("shutdown", request_id=3))
        assert shutdown is not None
        assert shutdown["result"]["ok"] is True
        assert service.stopping is True
        assert service.active_run_id is None
        state = service.runs[run_id]
        assert state.result is not None
        assert state.result.status == "cancelled"

    asyncio.run(scenario())

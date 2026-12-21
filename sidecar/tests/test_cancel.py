from __future__ import annotations

import asyncio
import json
import time

from nexus_browser_service.contracts import BrowserResult


class ListWriter:
    def __init__(self) -> None:
        self.messages: list[dict] = []

    def write(self, message: dict) -> None:
        self.messages.append(message)


def _line(method: str, params: dict | None = None, request_id: int = 1) -> str:
    return json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})


class FakeRunner:
    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.cancelled = False

    async def run(self, request, emit) -> BrowserResult:
        emit("phase", {"phase": "fake_run"})
        self.started.set()
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            self.cancelled = True
            raise
        return BrowserResult(status="partial", summary="fake done")


class CompletedWithoutEvidenceRunner:
    async def run(self, request, emit) -> dict:
        return {"status": "completed", "summary": "no evidence"}


def test_cancel_is_fast_and_keeps_cancelled_result() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        fake = FakeRunner()
        service = BrowserService(writer=ListWriter(), runner_factory=lambda: fake)
        await service.handle_line(_line("initialize", {"protocolVersion": 1}, 1))
        start = await service.handle_line(
            _line("task.start", {"goal": "x", "cdpUrl": "http://127.0.0.1:1"}, 2)
        )
        assert start is not None
        run_id = start["result"]["runId"]
        await asyncio.wait_for(fake.started.wait(), timeout=1.0)

        began = time.monotonic()
        cancel = await service.handle_line(_line("task.cancel", {"runId": run_id}, 3))
        elapsed = time.monotonic() - began

        assert elapsed < 3.0
        assert cancel is not None
        assert cancel["result"]["status"] == "cancelled"
        assert fake.cancelled is True
        assert service.active_run_id is None

        status = await service.handle_line(_line("task.status", {"runId": run_id}, 4))
        assert status is not None
        assert status["result"]["status"] == "cancelled"

    asyncio.run(scenario())


def test_completed_without_evidence_becomes_failed() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(
            writer=ListWriter(),
            runner_factory=lambda: CompletedWithoutEvidenceRunner(),
        )
        await service.handle_line(_line("initialize", {"protocolVersion": 1}, 1))
        start = await service.handle_line(
            _line("task.start", {"goal": "x", "cdpUrl": "http://127.0.0.1:1"}, 2)
        )
        assert start is not None
        run_id = start["result"]["runId"]

        await asyncio.wait_for(service.runs[run_id].done.wait(), timeout=2.0)
        result = service.runs[run_id].result
        assert result is not None
        assert result.status == "failed"
        assert "evidence" in result.summary.lower()

    asyncio.run(scenario())

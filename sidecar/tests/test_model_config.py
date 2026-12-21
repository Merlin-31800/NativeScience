from __future__ import annotations

import asyncio
import json

from nexus_browser_service.contracts import BrowserResult


class ListWriter:
    def __init__(self) -> None:
        self.messages: list[dict] = []

    def write(self, message: dict) -> None:
        self.messages.append(message)


def _line(method: str, params: dict | None = None, request_id: int = 1) -> str:
    return json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})


class CaptureRunner:
    def __init__(self) -> None:
        self.request = None
        self.started = asyncio.Event()

    async def run(self, request, emit) -> BrowserResult:
        self.request = request
        self.started.set()
        return BrowserResult(status="partial", summary="captured")


def test_task_start_passes_model_config_to_runner() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        runner = CaptureRunner()
        service = BrowserService(writer=ListWriter(), runner_factory=lambda: runner)
        await service.handle_line(_line("initialize", {"protocolVersion": 1}))
        model_config = {
            "model": "e2e-mock-model",
            "baseUrl": "http://127.0.0.1:1/v1",
            "apiKey": "sk-test",
            "temperature": 0.2,
        }
        start = await service.handle_line(
            _line(
                "task.start",
                {"goal": "x", "cdpUrl": "http://127.0.0.1:1", "modelConfig": model_config},
                2,
            )
        )
        assert start is not None
        await asyncio.wait_for(runner.started.wait(), timeout=1.0)
        assert runner.request is not None
        assert runner.request.model_config == model_config

        await asyncio.wait_for(service.runs[start["result"]["runId"]].done.wait(), timeout=1.0)

    asyncio.run(scenario())

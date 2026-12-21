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


class InstantRunner:
    async def run(self, request, emit) -> BrowserResult:
        return BrowserResult(status="partial", summary="instant")


def test_completed_runs_are_pruned_to_max_runs() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter(), runner_factory=lambda: InstantRunner())
        service.max_runs = 2
        await service.handle_line(_line("initialize", {"protocolVersion": 1}))

        run_ids: list[str] = []
        for index in range(3):
            start = await service.handle_line(
                _line(
                    "task.start",
                    {"goal": f"task-{index}", "cdpUrl": "http://127.0.0.1:1"},
                    request_id=index + 2,
                )
            )
            assert start is not None
            run_id = start["result"]["runId"]
            run_ids.append(run_id)
            await asyncio.wait_for(service.runs[run_id].done.wait(), timeout=2.0)

        assert len(service.runs) == 2
        assert run_ids[0] not in service.runs
        assert run_ids[2] in service.runs

    asyncio.run(scenario())

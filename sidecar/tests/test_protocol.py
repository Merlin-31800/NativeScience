from __future__ import annotations

import asyncio
import json


class ListWriter:
    def __init__(self) -> None:
        self.messages: list[dict] = []

    def write(self, message: dict) -> None:
        self.messages.append(message)


def _line(method: str, params: dict | None = None, request_id: int = 1) -> str:
    return json.dumps({
        "jsonrpc": "2.0",
        "id": request_id,
        "method": method,
        "params": params or {},
    })


def _init_line() -> str:
    return _line("initialize", {"protocolVersion": 1, "browserUseVersion": "1.0.2"})


def test_protocol_version_mismatch_is_rejected() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter())
        response = await service.handle_line(_line("initialize", {"protocolVersion": 99}))
        assert response is not None
        assert response["error"]["code"] == 1001
        assert service.initialized is False

    asyncio.run(scenario())


def test_browser_use_version_mismatch_is_rejected() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter())
        response = await service.handle_line(
            _line("initialize", {"protocolVersion": 1, "browserUseVersion": "0.0.0"})
        )
        assert response is not None
        assert response["error"]["code"] == 1002
        assert service.initialized is False

    asyncio.run(scenario())


def test_initialize_health_and_shutdown() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter())
        init = await service.handle_line(_init_line())
        assert init is not None
        assert init["result"]["ok"] is True
        assert init["result"]["browserUseVersion"] == "1.0.2"
        assert service.initialized is True

        health = await service.handle_line(_line("health", request_id=2))
        assert health is not None
        assert health["result"]["ok"] is True
        assert health["result"]["initialized"] is True

        shutdown = await service.handle_line(_line("shutdown", request_id=3))
        assert shutdown is not None
        assert shutdown["result"]["ok"] is True
        assert service.stopping is True

    asyncio.run(scenario())


def test_task_start_requires_initialize() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter())
        response = await service.handle_line(
            _line("task.start", {"goal": "x", "cdpUrl": "http://127.0.0.1:1"})
        )
        assert response is not None
        assert response["error"]["code"] == 1003

    asyncio.run(scenario())


def test_task_start_validates_goal_and_cdp_url() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter())
        await service.handle_line(_init_line())

        missing_goal = await service.handle_line(_line("task.start", {"cdpUrl": "http://x"}, 2))
        assert missing_goal is not None
        assert missing_goal["error"]["code"] == -32602

        missing_cdp = await service.handle_line(_line("task.start", {"goal": "x"}, 3))
        assert missing_cdp is not None
        assert missing_cdp["error"]["code"] == 1005

    asyncio.run(scenario())


def test_unknown_method_and_parse_error() -> None:
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        service = BrowserService(writer=ListWriter())
        await service.handle_line(_init_line())

        unknown = await service.handle_line(_line("does.not.exist", request_id=2))
        assert unknown is not None
        assert unknown["error"]["code"] == -32601

        broken = await service.handle_line("{not json")
        assert broken is not None
        assert broken["error"]["code"] == -32700

    asyncio.run(scenario())


def test_second_run_is_rejected_and_unknown_run_is_reported() -> None:
    from nexus_browser_service.contracts import BrowserResult
    from nexus_browser_service.server import BrowserService

    async def scenario() -> None:
        started = asyncio.Event()

        class SlowRunner:
            async def run(self, request, emit) -> BrowserResult:
                started.set()
                await asyncio.sleep(30)
                return BrowserResult(status="partial", summary="done")

        service = BrowserService(writer=ListWriter(), runner_factory=lambda: SlowRunner())
        await service.handle_line(_init_line())

        first = await service.handle_line(
            _line("task.start", {"goal": "one", "cdpUrl": "http://127.0.0.1:1"}, 2)
        )
        assert first is not None
        run_id = first["result"]["runId"]
        await asyncio.wait_for(started.wait(), timeout=1.0)

        second = await service.handle_line(
            _line("task.start", {"goal": "two", "cdpUrl": "http://127.0.0.1:1"}, 3)
        )
        assert second is not None
        assert second["error"]["code"] == 1004

        missing = await service.handle_line(_line("task.status", {"runId": "missing"}, 4))
        assert missing is not None
        assert missing["error"]["code"] == 1007

        await service.handle_line(_line("task.cancel", {"runId": run_id}, 5))

    asyncio.run(scenario())

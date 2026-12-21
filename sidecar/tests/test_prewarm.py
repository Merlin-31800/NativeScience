import asyncio

from nexus_browser_service.server import BrowserService


class SlowPrewarmRunner:
    async def prewarm(self, cdp_url: str) -> bool:
        await asyncio.Event().wait()
        return True


def test_prewarm_returns_before_the_cold_start_finishes():
    service = BrowserService(runner_factory=lambda: SlowPrewarmRunner())

    async def scenario():
        result = await service._browser_prewarm({"cdpUrl": "http://127.0.0.1:1"})
        assert result == {"ok": True, "ready": False}
        assert service.prewarm_task is not None
        await service._shutdown()

    asyncio.run(scenario())


def test_browser_ready_reports_runner_state():
    service = BrowserService(runner_factory=lambda: SlowPrewarmRunner())
    assert service._browser_ready() == {"ready": False, "starting": False}

    class ReadyRunner:
        _started = True

    service.runner = ReadyRunner()
    assert service._browser_ready() == {"ready": True, "starting": False}

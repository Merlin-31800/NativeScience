import asyncio

from nexus_browser_service.runner import BrowserUseRunner, _goal_url

URL = "http://127.0.0.1:1"


class SlowBrowser:
    def __init__(self) -> None:
        self.starts = 0
        self.release = asyncio.Event()
        self.error: Exception | None = None

    async def start(self) -> dict:
        self.starts += 1
        await self.release.wait()
        if self.error is not None:
            raise self.error
        return {}


def runner_with(fake: SlowBrowser) -> BrowserUseRunner:
    runner = BrowserUseRunner()
    runner._browser = fake
    runner._browser_cdp_url = URL
    return runner


def test_goal_url_preopens_only_an_explicit_url():
    assert (
        _goal_url("打开 https://search.bilibili.com/all?keyword=S16&order=click，读取前 3 条。")
        == "https://search.bilibili.com/all?keyword=S16&order=click"
    )
    assert _goal_url("打开 B 站搜索 S16 英雄联盟") is None


def test_prewarm_and_task_share_one_browser_start():
    fake = SlowBrowser()
    runner = runner_with(fake)

    async def scenario() -> None:
        first = asyncio.create_task(runner._await_started(URL))
        second = asyncio.create_task(runner._await_started(URL))
        await asyncio.sleep(0.05)
        assert fake.starts == 1, "prewarm and task must not spawn competing daemons"
        fake.release.set()
        assert await asyncio.gather(first, second) == [fake, fake]
        assert runner._started is True

    asyncio.run(scenario())


def test_cancelled_waiter_keeps_the_shared_start_alive():
    fake = SlowBrowser()
    runner = runner_with(fake)

    async def scenario() -> None:
        waiter = asyncio.create_task(runner._await_started(URL))
        await asyncio.sleep(0.05)
        waiter.cancel()
        try:
            await waiter
        except asyncio.CancelledError:
            pass
        assert fake.starts == 1
        assert runner._start_task is not None and not runner._start_task.done()
        fake.release.set()
        assert await runner._await_started(URL) is fake
        assert runner._started is True

    asyncio.run(scenario())


def test_failed_start_is_retried_by_the_next_task():
    fake = SlowBrowser()
    fake.error = RuntimeError("daemon did not come up")
    runner = runner_with(fake)

    async def scenario() -> None:
        first = asyncio.create_task(runner._await_started(URL))
        await asyncio.sleep(0.05)
        fake.release.set()
        try:
            await first
        except RuntimeError:
            pass
        else:  # pragma: no cover
            raise AssertionError("start error must surface")
        assert runner._started is False
        assert runner._start_task is None
        fake.error = None
        fake.release = asyncio.Event()
        retry = asyncio.create_task(runner._await_started(URL))
        await asyncio.sleep(0.05)
        assert fake.starts == 2
        fake.release.set()
        assert await retry is fake

    asyncio.run(scenario())

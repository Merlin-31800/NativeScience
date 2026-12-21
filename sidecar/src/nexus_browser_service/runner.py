"""Agent runners. browser-use is imported lazily so tests do not need Chrome."""

from __future__ import annotations

import asyncio
import json
import os
import re
import site
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

from pydantic import ValidationError

from .config import DEFAULT_MODEL, ModelConfig, ModelConfigError, load_model_config
from .contracts import ActionPlan, BrowserResult
from .log_bridge import LogBridge
from .redaction import redact
from .runtime_env import prepare_runtime_environment, runtime_dir

EventSink = Callable[[str, dict[str, Any]], None]

HANDOFF_INSTRUCTION = (
    "\n\nStop immediately and return status='blocked' only when the page actually REQUIRES a CAPTCHA, MFA, "
    "security verification, or credentials before the requested content can be read (a verification page, a "
    "login form/modal blocking the content, or an auth redirect). A visible 登录/注册 link, an account button, "
    "or a footer link is NOT a wall: keep reading the public content. When blocked, use "
    "blocked_reason='CAPTCHA' or 'LOGIN_REQUIRED'. Do not solve, bypass, retry, or navigate around the wall."
)


def _trace(event: str, **fields: Any) -> None:
    try:
        path = runtime_dir() / "startup.log"
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"ts": time.time(), "event": event, **fields}, ensure_ascii=False) + "\n")
    except Exception:  # noqa: BLE001 - diagnostics must not affect the run
        pass


def _daemon_current_tab(name: str) -> dict[str, Any] | None:
    """The tab the browser-harness daemon is driving, so the visible pane can follow it."""
    try:
        from browser_harness import _ipc as ipc

        sock, token = ipc.connect(name, timeout=1.0)
        try:
            response = ipc.request(sock, token, {"meta": "current_tab"})
        finally:
            sock.close()
    except Exception:  # noqa: BLE001 - a missing tab must not affect the run
        return None
    if isinstance(response, dict) and response.get("targetId"):
        return response
    return None


async def watch_agent_tab(browser: Any, emit: EventSink) -> None:
    name = getattr(browser, "name", None)
    if not name:
        return
    last: tuple[str, str] | None = None
    while True:
        info = await asyncio.to_thread(_daemon_current_tab, name)
        if info:
            target = str(info.get("targetId") or "")
            url = str(info.get("url") or "")
            if target and url and (target, url) != last:
                last = (target, url)
                emit(
                    "phase",
                    {"phase": "tab", "targetId": target, "url": url, "title": str(info.get("title") or "")},
                )
        await asyncio.sleep(0.4)


_URL_RE = re.compile(r"https?://[^\s'\"<>）)，。]+")


def _goal_url(goal: str) -> str | None:
    match = _URL_RE.search(goal or "")
    return match.group(0).rstrip(".,;") if match else None


async def preopen_goal_url(browser: Any, goal: str, timeout: float = 12.0) -> None:
    """Open an explicit URL in the agent's tab before the agent starts.

    The goal often already names the exact search/result page. Opening it here
    turns the agent's first step from navigate into read, which is what lets a
    warm search task stay inside the 30s budget.
    """
    url = _goal_url(goal)
    name = getattr(browser, "name", None)
    if not url or not name:
        return
    started = time.monotonic()
    try:
        from browser_use.browser.browser import _daemon_cdp

        async def run() -> None:
            await asyncio.to_thread(_daemon_cdp, name, "Page.navigate", url=url)
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                result = await asyncio.to_thread(
                    _daemon_cdp, name, "Runtime.evaluate", expression="document.readyState", returnByValue=True
                )
                state = ((result or {}).get("result") or {}).get("value")
                if state == "complete":
                    break
                await asyncio.sleep(0.2)

        await asyncio.wait_for(run(), timeout=timeout)
        _trace("run.preopen", url=url, ms=round((time.monotonic() - started) * 1000))
    except Exception as error:  # noqa: BLE001 - the agent can still navigate itself
        _trace("run.preopen.failed", url=url, error=str(error)[:200])


def use_real_python_for_children() -> None:
    """Spawn browser-harness children with a base, console-less interpreter.

    On Windows a uv venv's python.exe is a launcher, and a console-less Electron
    child spawning python.exe can hang in interpreter startup; pythonw.exe has
    no console to initialize. The base interpreter plus the venv's site-packages
    keeps the same packages without the launcher layer.
    """
    if getattr(sys, "frozen", False):
        return
    base = getattr(sys, "_base_executable", None) or sys.executable
    paths = [path for path in site.getsitepackages() if path]
    current = os.environ.get("PYTHONPATH")
    if current:
        paths.append(current)
    os.environ["PYTHONPATH"] = os.pathsep.join(paths)
    exe = base
    if os.name == "nt":
        windowless = os.path.join(os.path.dirname(base), "pythonw.exe")
        if os.path.exists(windowless):
            exe = windowless
    sys.executable = exe
    _trace("children.python", exe=exe)


def use_cold_start_grace(seconds: float = 180.0) -> None:
    """The first daemon on a cold headless Chrome can exceed the 60s default."""
    from browser_harness import admin as harness_admin

    if getattr(harness_admin, "_nexus_cold_start_grace", False):
        return
    original = harness_admin.ensure_daemon

    def ensure_daemon(wait=None, name=None, env=None):
        return original(wait=seconds, name=name, env=env)

    harness_admin.ensure_daemon = ensure_daemon
    harness_admin._nexus_cold_start_grace = True


@dataclass(frozen=True)
class RunRequest:
    task_id: str
    goal: str
    mode: str
    cdp_url: str
    max_steps: int = 30
    timeout_seconds: float = 300.0
    model: str | None = None
    policy: dict[str, Any] = field(default_factory=dict)
    model_config: dict[str, Any] | None = None


class AgentRunner(Protocol):
    async def run(self, request: RunRequest, emit: EventSink) -> BrowserResult: ...


def _history_errors(history: Any) -> list[str]:
    try:
        errors = history.errors()
        return [str(error) for error in (errors or [])]
    except Exception:  # noqa: BLE001 - histories differ between versions
        return []


def to_result(history: Any) -> BrowserResult:
    """Convert browser-use's history into the sidecar contract.

    A plain string result is never promoted to ``completed``: it has no
    evidence, and the contract only accepts ``completed`` with evidence.
    """

    structured = getattr(history, "structured_output", None)
    if isinstance(structured, BrowserResult):
        return structured
    if isinstance(structured, dict):
        try:
            return BrowserResult.model_validate(structured)
        except ValidationError:
            pass

    summary = ""
    try:
        summary = history.final_result() or ""
    except Exception:  # noqa: BLE001 - a malformed history must not crash the sidecar
        summary = ""

    done = False
    try:
        done = bool(history.is_done())
    except Exception:  # noqa: BLE001
        done = False

    errors = _history_errors(history)
    base = summary or "run finished without a structured result"
    if errors:
        base = f"{base} ({errors[-1][:300]})"

    return BrowserResult(
        status="partial" if done else "failed",
        summary=base,
        unverified=["structured result not produced", *[f"error: {error[:300]}" for error in errors[:2]]],
    )


def to_write_result(history: Any) -> BrowserResult:
    """Convert a write-mode planning run into a result carrying the ActionPlan.

    The plan is data only; the sidecar never executes submit/upload/delete.
    """

    structured = getattr(history, "structured_output", None)
    plan: ActionPlan | None = None
    if isinstance(structured, ActionPlan):
        plan = structured
    elif isinstance(structured, dict):
        try:
            plan = ActionPlan.model_validate(structured)
        except ValidationError:
            plan = None

    if plan is None:
        summary = ""
        try:
            summary = history.final_result() or ""
        except Exception:  # noqa: BLE001
            summary = ""
        errors = _history_errors(history)
        base = summary or "run finished without a plan"
        if errors:
            base = f"{base} ({errors[-1][:300]})"
        return BrowserResult(
            status="failed",
            summary=base,
            unverified=["action plan not produced", *[f"error: {error[:300]}" for error in errors[:2]]],
        )

    return BrowserResult(
        status="partial",
        summary="write plan ready; approval required before execution",
        data=plan.model_dump(mode="json"),
        unverified=["plan not executed"],
    )


class BrowserUseRunner:
    """Default runner: browser-use 1.0.2 over an existing CDP endpoint."""

    def __init__(
        self,
        config_loader: Callable[..., ModelConfig] = load_model_config,
        browser_factory: Callable[[str], Any] | None = None,
    ) -> None:
        self._config_loader = config_loader
        self._browser_factory = browser_factory
        self._browser: Any | None = None
        self._browser_cdp_url: str | None = None
        self._browser_lock = asyncio.Lock()
        # One daemon start shared by prewarm and tasks: a cancelled task must not
        # abandon a half-started daemon and make the next task start another one.
        self._start_task: asyncio.Task[bool] | None = None
        self._started = False

    async def _ensure_browser(self, cdp_url: str) -> Any:
        from browser_use import Browser

        async with self._browser_lock:
            if self._browser is None or self._browser_cdp_url != cdp_url:
                self._browser = Browser(cdp_url=cdp_url, keep_alive=True)
                self._browser_cdp_url = cdp_url
                self._started = False
                self._start_task = None
            if not self._started and (self._start_task is None or self._start_task.done()):
                self._start_task = asyncio.create_task(self._start_browser(self._browser))
            return self._browser

    async def _start_browser(self, browser: Any) -> bool:
        started_at = time.monotonic()
        try:
            await browser.start()
        except BaseException:
            if self._browser is browser:
                self._started = False
                self._start_task = None
            raise
        if self._browser is browser:
            self._started = True
        _trace("browser.ready.total", ms=round((time.monotonic() - started_at) * 1000))
        return True

    async def _await_started(self, cdp_url: str) -> Any:
        browser = await self._ensure_browser(cdp_url)
        if not self._started:
            # Shield: cancelling the task that waits must not cancel the shared
            # warm-up. The daemon keeps coming up for the next attempt.
            await asyncio.shield(self._start_task)
        return browser

    async def prewarm(self, cdp_url: str) -> bool:
        """Start the harness daemon before a user task needs it."""
        use_real_python_for_children()
        use_cold_start_grace()
        prepare_runtime_environment()

        started_at = time.monotonic()
        _trace("prewarm.run.start")
        try:
            await self._await_started(cdp_url)
            _trace("prewarm.run.ready", ms=round((time.monotonic() - started_at) * 1000))
            return True
        except Exception as error:  # noqa: BLE001 - prewarm is best-effort; the task retries
            _trace("prewarm.run.failed", ms=round((time.monotonic() - started_at) * 1000), error=str(error)[:300])
            return False

    async def close(self) -> None:
        async with self._browser_lock:
            start_task = self._start_task
            self._start_task = None
            self._started = False
            browser = self._browser
            self._browser = None
            self._browser_cdp_url = None
        if start_task is not None and not start_task.done():
            start_task.cancel()
        if browser is None:
            return
        daemon_name = getattr(browser, "name", None)
        try:
            await browser.stop()
        except Exception:  # noqa: BLE001 - shutdown must not raise
            pass
        if daemon_name:
            try:
                from browser_harness import admin as harness_admin

                await asyncio.to_thread(harness_admin.restart_daemon, daemon_name)
            except Exception:  # noqa: BLE001
                pass

    async def run(self, request: RunRequest, emit: EventSink) -> BrowserResult:
        use_real_python_for_children()
        use_cold_start_grace()
        prepare_runtime_environment()
        # Lazy import: importing browser_use pulls the whole agent stack.
        from browser_use import Agent
        from browser_use.llm import ChatOpenAI

        if request.model_config:
            api_key = str(request.model_config.get("apiKey") or "").strip()
            if not api_key:
                raise ModelConfigError("MODEL_CONFIG_MISSING", "modelConfig.apiKey is empty")
            config = ModelConfig(
                model=str(request.model_config.get("model") or DEFAULT_MODEL),
                base_url=str(request.model_config.get("baseUrl") or "https://api.deepseek.com/v1"),
                api_key=api_key,
                temperature=float(request.model_config.get("temperature") or 0.2),
            )
        else:
            config = self._config_loader(model_override=request.model)
        emit("phase", {"phase": "model_configured", "model": config.model})

        if self._browser_factory is not None:
            browser = self._browser_factory(request.cdp_url)
        else:
            browser = None

        bridge = LogBridge()
        bridge.attach(
            lambda level, message: emit("log", {"level": level, "message": message}),
            (config.api_key,),
        )

        run_started = time.monotonic()
        _trace("run.start", mode=request.mode)
        try:
            emit("phase", {"phase": "browser_start"})
            browser_started = time.monotonic()
            _trace("run.browser.start")
            if browser is None:
                browser = await self._await_started(request.cdp_url)
            else:
                await browser.start()
            _trace("run.browser.ready", ms=round((time.monotonic() - browser_started) * 1000))
            if request.mode != "write":
                await preopen_goal_url(browser, request.goal)
            reasoning_effort = os.environ.get("NEXUS_BROWSER_REASONING_EFFORT") or (request.model_config or {}).get(
                "reasoningEffort"
            )
            llm = ChatOpenAI(
                model=config.model,
                base_url=config.base_url,
                api_key=config.api_key,
                temperature=config.temperature,
                **({"reasoning_effort": reasoning_effort} if reasoning_effort else {}),
            )
            if request.mode == "write":
                task = (
                    f"{request.goal}\n\n"
                    "Produce an execution plan only. Do not click submit, do not purchase, do not send messages, "
                    "and do not delete anything. You may add an upload step only when the user explicitly supplied "
                    "a local file path; never choose a file yourself. Explore read-only and fill drafts only; Nexus "
                    "will execute the plan after the user approves it. Every step target must include a stable CSS "
                    "selector (role/name alone is not executable). Put the final submit action in submit."
                    f"{HANDOFF_INSTRUCTION}"
                )
                output_schema = ActionPlan
            else:
                task = request.goal + HANDOFF_INSTRUCTION
                output_schema = BrowserResult

            agent = Agent(
                task=task,
                llm=llm,
                browser=browser,
                web_search=False,
                output_model_schema=output_schema,
            )
            emit("phase", {"phase": "agent_run"})
            agent_started = time.monotonic()
            _trace("run.agent.start")
            tab_watch = asyncio.create_task(watch_agent_tab(browser, emit))
            try:
                history = await agent.run(
                    max_steps=request.max_steps,
                    timeout=request.timeout_seconds,
                )
            finally:
                tab_watch.cancel()
                try:
                    await tab_watch
                except (asyncio.CancelledError, Exception):
                    pass
            result = to_write_result(history) if request.mode == "write" else to_result(history)
            _trace(
                "run.agent.done",
                ms=round((time.monotonic() - agent_started) * 1000),
                totalMs=round((time.monotonic() - run_started) * 1000),
                status=result.status,
            )
            return result
        finally:
            bridge.detach()

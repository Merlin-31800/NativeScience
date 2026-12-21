"""J2AH: agent_host_mode must disable legacy Tool RPC in Python sidecar.

Covers both the provider transport tool loop and the direct tool-rpc call entry,
including inherited CATS_TOOL_RPC_* environment variables and build_app wiring.
Standalone (non agent_host_mode) behavior is locked by companion tests below.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

HOST_PATH = Path(__file__).resolve().parents[1] / "cats_host.py"
SECRET_KEY = "sk-j2ah-secret-0123456789"


def _load_host():
    spec = importlib.util.spec_from_file_location("cats_host_j2ah_under_test", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()


def _write_config(tmp_path: Path, payload, name: str = "agent-config.json") -> Path:
    path = tmp_path / name
    path.write_text(json.dumps(payload) if not isinstance(payload, str) else payload, encoding="utf-8")
    return path


def _provider(**overrides):
    entry = {
        "id": "deepseek",
        "name": "DeepSeek",
        "enabled": True,
        "baseURL": "https://api.deepseek.com",
        "apiKey": SECRET_KEY,
        "apiFormat": "chat_completions",
        "models": [{"id": "deepseek-chat", "name": "DeepSeek V3", "enabled": True}],
    }
    entry.update(overrides)
    return entry


def _request(**overrides):
    values = {
        "cat_id": "cat-j2ah",
        "run_id": "run-j2ah",
        "provider": "deepseek",
        "model": "deepseek-chat",
        "permission_mode": "read_only",
        "messages": ({"role": "user", "content": "read README.md"},),
        "system_prompt": "",
        "max_tokens": 128,
        "effort": "medium",
        "workspace_path": "D:\\Temp\\j2ah-ws",
        "workspace_binding_id": "bind-j2ah",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


class _JsonResponse:
    def __init__(self, status_code: int, payload):
        self.status_code = status_code
        self._payload = payload
        self.text = json.dumps(payload)

    def json(self):
        return self._payload


class _CaptureClient:
    def __init__(self, response):
        self.response = response
        self.calls = []
        self.closed = False

    def post(self, url, headers=None, json=None):  # noqa: A002 - mirror httpx signature
        self.calls.append({"url": url, "headers": headers, "json": json})
        return self.response

    def close(self):
        self.closed = True


class _TraceSpy:
    def __init__(self):
        self.tool_steps = []

    def record_tool_step(self, *args, **kwargs):
        self.tool_steps.append((args, kwargs))


class TestAgentHostModeToolRpcDisabled:
    def test_inherited_env_is_ignored_for_configured_and_dynamic_catalog(self, tmp_path, monkeypatch):
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "1")
        monkeypatch.setenv("CATS_TOOL_RPC_URL", "http://127.0.0.1:49999/internal/cats/tool-rpc")
        monkeypatch.setenv("CATS_TOOL_RPC_TOKEN", "rpc-secret-token")
        monkeypatch.setenv("CATS_TOOL_RPC_CATALOG_URL", "http://127.0.0.1:49999/internal/cats/tool-catalog")
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        client = _CaptureClient(_JsonResponse(200, {"tools": []}))
        transport = host.HostProviderTransport(config_path, client_factory=lambda: client)

        assert transport._agent_host_mode is True
        assert transport._tool_rpc_configured() is False
        assert transport._tool_rpc_active("D:\\Temp\\j2ah-ws") is False
        assert transport._fetch_dynamic_tool_descriptors(client, _request()) == []
        assert client.calls == []

    def test_explicit_agent_host_mode_disables_even_explicit_credentials(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_AGENT_HOST_MODE", raising=False)
        monkeypatch.delenv("CATS_TOOL_RPC_URL", raising=False)
        monkeypatch.delenv("CATS_TOOL_RPC_TOKEN", raising=False)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        client = _CaptureClient(_JsonResponse(200, {"tools": []}))
        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: client,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
            tool_catalog_url="http://127.0.0.1:49999/internal/cats/tool-catalog",
            agent_host_mode=True,
        )

        assert transport._agent_host_mode is True
        assert transport._tool_rpc_configured() is False
        assert transport._tool_rpc_active("D:\\Temp\\j2ah-ws") is False
        assert transport._fetch_dynamic_tool_descriptors(client, _request()) == []
        assert client.calls == []

    def test_direct_call_tool_rpc_fails_closed_without_http_or_trace(self, tmp_path, monkeypatch):
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "1")
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        trace_store = _TraceSpy()
        transport = host.HostProviderTransport(
            config_path,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
            trace_store=trace_store,
            agent_host_mode=True,
        )

        result = transport._call_tool_rpc(
            None,
            _request(),
            "D:\\Temp\\j2ah-ws",
            "bind-j2ah",
            "call-1",
            "read_file",
            {"path": "README.md"},
        )
        decoded = json.loads(result)
        assert decoded == {
            "status": "error",
            "error": {
                "code": "tool_rpc_disabled_in_agent_host_mode",
                "message": "tool RPC is disabled when agent_host_mode is enabled",
            },
        }
        assert trace_store.tool_steps == []

    @pytest.mark.parametrize("api_format", ["chat_completions", "anthropic_messages"])
    def test_provider_tool_call_fails_closed_without_tools_or_rpc_call(
        self, tmp_path, monkeypatch, api_format
    ):
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "1")
        monkeypatch.setenv("CATS_TOOL_RPC_URL", "http://127.0.0.1:49999/internal/cats/tool-rpc")
        monkeypatch.setenv("CATS_TOOL_RPC_TOKEN", "rpc-secret-token")
        monkeypatch.setenv("CATS_TOOL_RPC_CATALOG_URL", "http://127.0.0.1:49999/internal/cats/tool-catalog")
        if api_format == "anthropic_messages":
            provider_entry = _provider(
                id="claude",
                name="Claude",
                baseURL="https://api.anthropic.com",
                apiFormat="anthropic_messages",
                models=[{"id": "claude-sonnet", "name": "Claude Sonnet", "enabled": True}],
            )
            request = _request(provider="claude", model="claude-sonnet")
            response = _JsonResponse(
                200,
                {
                    "content": [
                        {"type": "tool_use", "id": "t1", "name": "read_file", "input": {"path": "README.md"}}
                    ],
                    "stop_reason": "tool_use",
                },
            )
        else:
            provider_entry = _provider()
            request = _request()
            response = _JsonResponse(
                200,
                {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "call-1",
                                        "type": "function",
                                        "function": {"name": "read_file", "arguments": '{"path":"README.md"}'},
                                    }
                                ],
                            }
                        }
                    ]
                },
            )
        config_path = _write_config(tmp_path, {"providers": [provider_entry]})
        client = _CaptureClient(response)
        transport = host.HostProviderTransport(config_path, client_factory=lambda: client)
        assert transport._tool_rpc_configured() is False

        with pytest.raises(host.HostProviderError, match="tool_not_enabled_in_slice_b"):
            transport.complete(request)

        assert len(client.calls) == 1
        assert "/internal/cats/tool-rpc" not in client.calls[0]["url"]
        assert "/internal/cats/tool-catalog" not in client.calls[0]["url"]
        payload = client.calls[0]["json"]
        assert "tools" not in payload and "tool_choice" not in payload


class TestStandaloneToolRpcUnchanged:
    def test_standalone_explicit_false_keeps_configured_and_active_semantics(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_AGENT_HOST_MODE", raising=False)
        monkeypatch.delenv("CATS_TOOL_RPC_URL", raising=False)
        monkeypatch.delenv("CATS_TOOL_RPC_TOKEN", raising=False)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        transport = host.HostProviderTransport(
            config_path,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
            tool_catalog_url="http://127.0.0.1:49999/internal/cats/tool-catalog",
            agent_host_mode=False,
        )

        assert transport._agent_host_mode is False
        assert transport._tool_rpc_configured() is True
        assert transport._tool_rpc_active("D:\\Temp\\j2ah-ws") is True
        assert transport._tool_rpc_active(None) is False

        missing_token = host.HostProviderTransport(
            config_path,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="",
            agent_host_mode=False,
        )
        assert missing_token._tool_rpc_configured() is False
        assert missing_token._tool_rpc_active("D:\\Temp\\j2ah-ws") is False
        assert missing_token._fetch_dynamic_tool_descriptors(
            _CaptureClient(_JsonResponse(200, {"tools": []})), _request()
        ) == []

    def test_standalone_env_mode_zero_and_inherited_credentials_still_enabled(self, tmp_path, monkeypatch):
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        monkeypatch.setenv("CATS_TOOL_RPC_URL", "http://127.0.0.1:49999/internal/cats/tool-rpc")
        monkeypatch.setenv("CATS_TOOL_RPC_TOKEN", "rpc-secret-token")
        monkeypatch.setenv("CATS_TOOL_RPC_CATALOG_URL", "http://127.0.0.1:49999/internal/cats/tool-catalog")
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        transport = host.HostProviderTransport(config_path)

        assert transport._agent_host_mode is False
        assert transport._tool_rpc_configured() is True
        assert transport._tool_rpc_active("D:\\Temp\\j2ah-ws") is True

    def test_standalone_tool_loop_still_calls_tool_rpc_and_returns_answer(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_AGENT_HOST_MODE", raising=False)
        monkeypatch.delenv("CATS_TOOL_RPC_URL", raising=False)
        monkeypatch.delenv("CATS_TOOL_RPC_TOKEN", raising=False)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        provider_calls = []
        rpc_calls = []

        class _RoutingClient:
            def post(self, url, headers=None, json=None):  # noqa: A002
                if url.endswith("/internal/cats/tool-rpc"):
                    rpc_calls.append({"url": url, "headers": headers, "json": json})
                    return _JsonResponse(
                        200,
                        {
                            "request_id": json["request_id"],
                            "status": "ok",
                            "result": {"content": "hello from tool"},
                            "audit_id": "audit-j2ah",
                        },
                    )
                provider_calls.append({"url": url, "headers": headers, "json": json})
                if len(provider_calls) == 1:
                    return _JsonResponse(
                        200,
                        {
                            "choices": [
                                {
                                    "message": {
                                        "role": "assistant",
                                        "content": "",
                                        "tool_calls": [
                                            {
                                                "id": "call-1",
                                                "type": "function",
                                                "function": {
                                                    "name": "read_file",
                                                    "arguments": '{"path":"README.md"}',
                                                },
                                            }
                                        ],
                                    }
                                }
                            ]
                        },
                    )
                return _JsonResponse(
                    200, {"choices": [{"message": {"role": "assistant", "content": "answer"}}]}
                )

            def close(self):
                pass

        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: _RoutingClient(),
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
            agent_host_mode=False,
        )
        assert transport._tool_rpc_active("D:\\Temp\\j2ah-ws") is True
        answer = transport.complete(_request())
        assert answer == "answer"
        assert len(provider_calls) == 2
        assert "tools" in provider_calls[0]["json"]
        assert len(rpc_calls) == 1
        assert rpc_calls[0]["headers"]["authorization"] == "Bearer rpc-secret-token"
        assert rpc_calls[0]["json"]["tool_id"] == "read_file"
        assert rpc_calls[0]["json"]["workspace_path"] == "D:\\Temp\\j2ah-ws"


class TestBuildAppAgentHostModeWiring:
    @staticmethod
    def _install_fake_cats(monkeypatch):
        captured = {}

        class _FakeApp:
            def get(self, _path):
                return lambda fn: fn

        def _create_app(config, *, runtime):
            captured["config"] = config
            captured["runtime"] = runtime
            return _FakeApp()

        fake_auth = SimpleNamespace(
            SecretStore=lambda *a, **kw: SimpleNamespace(),
            CsrfPolicy=lambda *a, **kw: SimpleNamespace(),
            OwnerAuthority=lambda *a, **kw: SimpleNamespace(),
        )
        fake_cats_app = SimpleNamespace(
            CatsAppConfig=lambda **kw: SimpleNamespace(**kw),
            CatsRuntimeServices=lambda **kw: SimpleNamespace(**kw),
            create_app=_create_app,
        )
        fake_cats_pkg = SimpleNamespace(auth=fake_auth, app=fake_cats_app)
        monkeypatch.setitem(sys.modules, "cats", fake_cats_pkg)
        monkeypatch.setitem(sys.modules, "cats.auth", fake_auth)
        monkeypatch.setitem(sys.modules, "cats.app", fake_cats_app)
        return captured

    @staticmethod
    def _build(tmp_path, monkeypatch, captured):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )
        return captured["runtime"]

    @staticmethod
    def _inject_legacy_tool_env(monkeypatch):
        monkeypatch.setenv("CATS_TOOL_RPC_URL", "http://127.0.0.1:49999/internal/cats/tool-rpc")
        monkeypatch.setenv("CATS_TOOL_RPC_TOKEN", "rpc-secret-token")
        monkeypatch.setenv("CATS_TOOL_RPC_CATALOG_URL", "http://127.0.0.1:49999/internal/cats/tool-catalog")

    @staticmethod
    def _clear_agent_run_env(monkeypatch):
        monkeypatch.delenv("CATS_AGENT_RUN_URL", raising=False)
        monkeypatch.delenv("CATS_AGENT_RUN_TOKEN", raising=False)
        monkeypatch.delenv("CATS_AGENT_RUN_CANCEL_URL", raising=False)

    def test_build_app_agent_host_mode_disables_inherited_tool_rpc(self, tmp_path, monkeypatch):
        captured = self._install_fake_cats(monkeypatch)
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "1")
        self._inject_legacy_tool_env(monkeypatch)
        self._clear_agent_run_env(monkeypatch)

        runtime = self._build(tmp_path, monkeypatch, captured)
        transport = runtime.provider_transport

        assert runtime.chat_executor is None
        assert transport._agent_host_mode is True
        assert transport._tool_rpc_configured() is False
        assert transport._tool_rpc_active("D:\\Temp\\j2ah-ws") is False
        result = transport._call_tool_rpc(
            None,
            _request(),
            "D:\\Temp\\j2ah-ws",
            "bind-j2ah",
            "call-1",
            "read_file",
            {"path": "README.md"},
        )
        assert json.loads(result)["error"]["code"] == "tool_rpc_disabled_in_agent_host_mode"

    def test_build_app_default_mode_disables_inherited_tool_rpc(self, tmp_path, monkeypatch):
        captured = self._install_fake_cats(monkeypatch)
        monkeypatch.delenv("CATS_AGENT_HOST_MODE", raising=False)
        self._inject_legacy_tool_env(monkeypatch)
        self._clear_agent_run_env(monkeypatch)

        runtime = self._build(tmp_path, monkeypatch, captured)

        assert runtime.provider_transport._agent_host_mode is True
        assert runtime.provider_transport._tool_rpc_configured() is False

    def test_build_app_forced_agent_host_mode_by_endpoint_disables_tool_rpc(self, tmp_path, monkeypatch):
        captured = self._install_fake_cats(monkeypatch)
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        monkeypatch.setenv("CATS_AGENT_RUN_URL", "http://127.0.0.1:19999/internal/cats/agent-run")
        monkeypatch.setenv("CATS_AGENT_RUN_TOKEN", "agent-run-token")
        self._inject_legacy_tool_env(monkeypatch)

        runtime = self._build(tmp_path, monkeypatch, captured)

        assert isinstance(runtime.chat_executor, host._AgentHostChatExecutor)
        assert runtime.provider_transport._agent_host_mode is True
        assert runtime.provider_transport._tool_rpc_configured() is False

    def test_build_app_mode_zero_without_endpoint_preserves_standalone_tool_rpc(self, tmp_path, monkeypatch):
        captured = self._install_fake_cats(monkeypatch)
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        self._inject_legacy_tool_env(monkeypatch)
        self._clear_agent_run_env(monkeypatch)

        runtime = self._build(tmp_path, monkeypatch, captured)

        assert runtime.chat_executor is None
        assert runtime.provider_transport._agent_host_mode is False
        assert runtime.provider_transport._tool_rpc_configured() is True
        assert runtime.provider_transport._tool_rpc_active("D:\\Temp\\j2ah-ws") is True
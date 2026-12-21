"""Unit tests for sidecar/cats_host.py (no network, no cats import required)."""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import socket
import sqlite3
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

HOST_PATH = Path(__file__).resolve().parents[1] / "cats_host.py"
SECRET_KEY = "sk-super-secret-key-0123456789"


def _load_host():
    spec = importlib.util.spec_from_file_location("cats_host_under_test", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()


def _write_config(tmp_path: Path, payload, name: str = "agent-config.json") -> Path:
    path = tmp_path / name
    if isinstance(payload, str):
        path.write_text(payload, encoding="utf-8")
    else:
        path.write_text(json.dumps(payload), encoding="utf-8")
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


class _FakeResponse:
    def __init__(self, status_code: int = 401, text: str = ""):
        self.status_code = status_code
        self.text = text

    def read(self) -> bytes:
        return self.text.encode("utf-8")


class _FakeClient:
    def __init__(self, response: _FakeResponse):
        self.response = response
        self.closed = False

    def post(self, url, headers=None, json=None):  # noqa: A002 - mirror httpx signature
        return self.response

    def close(self):
        self.closed = True


class TestBuildModelCatalogFailClosed:
    def test_missing_file(self, tmp_path):
        with pytest.raises(host.CatalogUnavailable, match="unreadable"):
            host.build_model_catalog(tmp_path / "missing.json")

    def test_invalid_json(self, tmp_path):
        path = _write_config(tmp_path, "{not-json")
        with pytest.raises(host.CatalogUnavailable, match="not valid JSON"):
            host.build_model_catalog(path)

    @pytest.mark.parametrize("payload", [[], 42, '"text"', None])
    def test_root_must_be_object(self, tmp_path, payload):
        path = _write_config(tmp_path, payload)
        with pytest.raises(host.CatalogUnavailable, match="root must be an object"):
            host.build_model_catalog(path)

    @pytest.mark.parametrize(
        "payload",
        [
            {},
            {"providers": None},
            {"providers": {}},
            {"providers": []},
            {"providers": "deepseek"},
        ],
    )
    def test_missing_or_empty_providers(self, tmp_path, payload):
        path = _write_config(tmp_path, payload)
        with pytest.raises(host.CatalogUnavailable, match="no providers"):
            host.build_model_catalog(path)

    def test_provider_entry_must_be_object(self, tmp_path):
        path = _write_config(tmp_path, {"providers": ["oops"]})
        with pytest.raises(host.CatalogUnavailable, match="not an object"):
            host.build_model_catalog(path)

    def test_no_usable_provider_ids(self, tmp_path):
        path = _write_config(tmp_path, {"providers": [_provider(id="   "), _provider(id=None)]})
        with pytest.raises(host.CatalogUnavailable, match="no usable providers"):
            host.build_model_catalog(path)

    def test_providers_without_models_list(self, tmp_path):
        path = _write_config(tmp_path, {"providers": [_provider(models=None)]})
        with pytest.raises(host.CatalogUnavailable, match="no enabled models"):
            host.build_model_catalog(path)

    def test_all_models_disabled(self, tmp_path):
        providers = [_provider(models=[{"id": "deepseek-chat", "enabled": False}])]
        with pytest.raises(host.CatalogUnavailable, match="no enabled models"):
            host.build_model_catalog(_write_config(tmp_path, {"providers": providers}))

    def test_models_without_ids_only(self, tmp_path):
        providers = [_provider(models=[{"id": "  ", "enabled": True}, {"enabled": True}])]
        with pytest.raises(host.CatalogUnavailable, match="no enabled models"):
            host.build_model_catalog(_write_config(tmp_path, {"providers": providers}))

    def test_disabled_provider_is_listed_but_unavailable(self, tmp_path):
        providers = [_provider(enabled=False)]
        catalog = host.build_model_catalog(_write_config(tmp_path, {"providers": providers}))
        assert catalog["providers"] == [
            {"provider": "deepseek", "provider_account_id": "default", "available": False}
        ]
        assert all(model["available"] is False for model in catalog["models"])


class TestBuildModelCatalogShape:
    def test_providers_models_efforts_and_context_window(self, tmp_path):
        payload = {
            "providers": [
                _provider(
                    models=[
                        {"id": "deepseek-chat", "name": "DeepSeek V3", "enabled": True},
                        {
                            "id": "o1-mini",
                            "name": "o1-mini",
                            "enabled": True,
                            "supportedReasoningEfforts": ["low", "high", "bogus"],
                            "contextWindowTokens": 64000,
                        },
                        {"id": "o3-mini", "enabled": True},
                        {"id": "deepseek-r1", "enabled": True, "tags": ["1M"]},
                        {"id": "hidden", "enabled": False},
                        {"id": "   ", "enabled": True},
                    ]
                ),
                _provider(
                    id="anthropic",
                    apiFormat="anthropic_messages",
                    baseURL="https://api.anthropic.com",
                    models=[{"id": "claude-x", "name": "", "enabled": True}],
                ),
            ]
        }
        catalog = host.build_model_catalog(_write_config(tmp_path, payload))

        assert catalog["providers"] == [
            {"provider": "deepseek", "provider_account_id": "default", "available": True},
            {"provider": "anthropic", "provider_account_id": "default", "available": True},
        ]
        models = {item["model"]: item for item in catalog["models"]}
        assert list(models) == ["deepseek-chat", "o1-mini", "o3-mini", "deepseek-r1", "claude-x"]

        assert models["deepseek-chat"] == {
            "model": "deepseek-chat",
            "display_name": "DeepSeek V3",
            "provider": "deepseek",
            "provider_account_id": "default",
            "supported_efforts": ["low", "medium", "high", "max"],
            "supports_streaming": True,
            "supports_tools": False,
            "context_window": 128000,
            "available": True,
        }
        assert models["o1-mini"]["supported_efforts"] == ["low", "high"]
        assert models["o1-mini"]["context_window"] == 64000
        assert models["o3-mini"]["supported_efforts"] == ["low", "medium", "high"]
        assert models["deepseek-r1"]["supported_efforts"] == ["low", "medium", "high"]
        assert models["deepseek-r1"]["context_window"] == 1000000
        assert models["claude-x"]["display_name"] == "claude-x"
        assert models["claude-x"]["provider"] == "anthropic"

    def test_global_context_window_fallback(self, tmp_path):
        payload = {"contextWindowTokens": 200000, "providers": [_provider()]}
        catalog = host.build_model_catalog(_write_config(tmp_path, payload))
        assert catalog["models"][0]["context_window"] == 200000

    def test_provider_missing_credentials_is_marked_unavailable(self, tmp_path):
        providers = [
            _provider(apiKey=""),
            _provider(id="nobase", baseURL=""),
            _provider(id="off", enabled=False),
        ]
        catalog = host.build_model_catalog(_write_config(tmp_path, {"providers": providers}))
        by_provider = {entry["provider"]: entry for entry in catalog["providers"]}
        assert by_provider["deepseek"]["available"] is False
        assert by_provider["nobase"]["available"] is False
        assert by_provider["off"]["available"] is False
        assert all(model["available"] is False for model in catalog["models"])


class TestNoSecretLeak:
    def test_catalog_never_contains_api_key(self, tmp_path):
        payload = {"providers": [_provider(apiKey=SECRET_KEY), _provider(id="b", apiKey="sk-another-secret-9876543210")]}
        catalog = host.build_model_catalog(_write_config(tmp_path, payload))
        serialized = json.dumps(catalog)
        assert SECRET_KEY not in serialized
        assert "sk-another-secret-9876543210" not in serialized
        assert "apiKey" not in serialized
        assert "api_key" not in serialized

    def test_catalog_failure_messages_do_not_include_config_contents(self, tmp_path):
        path = _write_config(tmp_path, {"broken": SECRET_KEY})
        with pytest.raises(host.CatalogUnavailable) as excinfo:
            host.build_model_catalog(path)
        assert SECRET_KEY not in str(excinfo.value)

    def test_transport_unknown_provider_error_has_no_secrets(self, tmp_path):
        path = _write_config(tmp_path, {"providers": [_provider()]})
        transport = host.HostProviderTransport(path)
        with pytest.raises(host.HostProviderError) as excinfo:
            transport.complete(SimpleNamespace(provider="ghost", model="m"))
        assert "not configured" in str(excinfo.value)
        assert SECRET_KEY not in str(excinfo.value)

    def test_transport_disabled_provider_error_has_no_secrets(self, tmp_path):
        path = _write_config(tmp_path, {"providers": [_provider(enabled=False)]})
        transport = host.HostProviderTransport(path)
        with pytest.raises(host.HostProviderError) as excinfo:
            transport.complete(SimpleNamespace(provider="deepseek", model="m"))
        assert "disabled" in str(excinfo.value)
        assert SECRET_KEY not in str(excinfo.value)

    def test_transport_http_error_redacts_api_key_echoed_by_provider(self, tmp_path):
        path = _write_config(tmp_path, {"providers": [_provider()]})
        client = _FakeClient(_FakeResponse(401, f'{{"error":"invalid api key {SECRET_KEY}"}}'))
        transport = host.HostProviderTransport(path, client_factory=lambda: client)
        request = SimpleNamespace(
            provider="deepseek",
            model="deepseek-chat",
            messages=({"role": "user", "content": "hi"},),
            system_prompt="",
            max_tokens=32,
            effort="medium",
        )
        with pytest.raises(host.HostProviderError) as excinfo:
            transport.complete(request)
        message = str(excinfo.value)
        assert SECRET_KEY not in message
        assert "[redacted]" in message
        assert "HTTP 401" in message
        assert client.closed is True

    def test_transport_requires_provider_and_model(self, tmp_path):
        transport = host.HostProviderTransport(_write_config(tmp_path, {"providers": [_provider()]}))
        with pytest.raises(host.HostProviderError, match="no provider configured"):
            transport.complete(SimpleNamespace(provider="", model="deepseek-chat"))
        with pytest.raises(host.HostProviderError, match="no model configured"):
            transport.complete(SimpleNamespace(provider="deepseek", model=""))


class TestRedact:
    def test_masks_sk_tokens(self):
        redacted = host._redact("upstream said sk-super-secret-key-0123456789 nope")
        assert "sk-super-secret" not in redacted
        assert "[redacted]" in redacted

    def test_masks_bearer_tokens(self):
        redacted = host._redact("Authorization: Bearer abcdefgh12345678")
        assert "abcdefgh12345678" not in redacted
        assert "[redacted]" in redacted

    def test_masks_x_api_key_headers(self):
        redacted = host._redact("x-api-key: topsecretvalue")
        assert "topsecretvalue" not in redacted
        assert "[redacted]" in redacted

    def test_leaves_plain_text_untouched(self):
        assert host._redact("provider HTTP 500: upstream unavailable") == "provider HTTP 500: upstream unavailable"
        assert host._redact("") == ""


class TestBindLoopbackSocket:
    def test_binds_ephemeral_loopback(self, monkeypatch):
        monkeypatch.delenv("CATS_PORT", raising=False)
        sock, port = host._bind_loopback_socket()
        try:
            assert sock.getsockname()[0] == "127.0.0.1"
            assert port == sock.getsockname()[1]
            assert 0 < port < 65536
        finally:
            sock.close()

    def test_respects_explicit_cats_port(self, monkeypatch):
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.bind(("127.0.0.1", 0))
        wanted = int(probe.getsockname()[1])
        probe.close()
        monkeypatch.setenv("CATS_PORT", str(wanted))
        sock, port = host._bind_loopback_socket()
        try:
            assert sock.getsockname()[0] == "127.0.0.1"
            assert port == wanted
        finally:
            sock.close()

    @pytest.mark.parametrize("raw", ["not-a-port", "-1", "70000"])
    def test_rejects_invalid_cats_port(self, monkeypatch, raw):
        monkeypatch.setenv("CATS_PORT", raw)
        with pytest.raises(SystemExit):
            host._bind_loopback_socket()


class TestAllowedOrigins:
    def test_defaults_when_env_missing(self, monkeypatch):
        monkeypatch.delenv("CATS_ALLOWED_ORIGINS", raising=False)
        assert host._allowed_origins() == frozenset({"http://localhost:5173", "http://127.0.0.1:5173"})
        assert host.DEFAULT_ORIGIN == "http://localhost:5173"

    def test_defaults_when_env_blank(self, monkeypatch):
        monkeypatch.setenv("CATS_ALLOWED_ORIGINS", " , ")
        assert host._allowed_origins() == frozenset({"http://localhost:5173", "http://127.0.0.1:5173"})

    def test_custom_origin_list_is_trimmed_and_deduped(self, monkeypatch):
        monkeypatch.setenv("CATS_ALLOWED_ORIGINS", " http://localhost:7777 , http://localhost:7777,http://localhost:8888 ")
        assert host._allowed_origins() == frozenset({"http://localhost:7777", "http://localhost:8888"})


class _MockStreamResponse:
    def __init__(self, status_code: int, lines: list[str], text: str = ""):
        self.status_code = status_code
        self._lines = lines
        self.text = text

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def iter_lines(self):
        return iter(self._lines)

    def read(self) -> bytes:
        return self.text.encode("utf-8")


class _MockJsonResponse:
    def __init__(self, status_code: int, data: dict, text: str = ""):
        self.status_code = status_code
        self._data = data
        self.text = text

    def json(self):
        return self._data


class TestHostProviderTransportToolLoop:
    def test_non_streaming_tool_loop_with_db_binding_and_mock_rpc(self, tmp_path):
        import sqlite3

        db_path = tmp_path / "cats.db"
        conn = sqlite3.connect(str(db_path))
        conn.execute(
            """
            CREATE TABLE cat_workspace_bindings (
                binding_id TEXT PRIMARY KEY,
                cat_id TEXT NOT NULL,
                repo_path TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings (binding_id, cat_id, repo_path, created_at) VALUES (?, ?, ?, ?)",
            ("bind-1", "cat-1", "D:\\Temp\\fake-ws", "2026-12-17T00:00:00Z"),
        )
        conn.commit()
        conn.close()

        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        openai_calls = []
        rpc_calls = []

        class _RoutingClient:
            def post(self, url, headers=None, json=None):
                if url == "http://127.0.0.1:49999/internal/cats/tool-rpc":
                    rpc_calls.append({"url": url, "headers": headers, "json": json})
                    return _MockJsonResponse(
                        200,
                        {
                            "request_id": json["request_id"],
                            "status": "ok",
                            "result": {"path": "README.md", "content": "Cats V3"},
                            "audit_id": "audit_1",
                        },
                    )
                openai_calls.append({"url": url, "headers": headers, "json": json})
                if len(openai_calls) == 1:
                    return _MockJsonResponse(
                        200,
                        {
                            "choices": [
                                {
                                    "message": {
                                        "role": "assistant",
                                        "content": "",
                                        "tool_calls": [
                                            {
                                                "id": "call_1",
                                                "type": "function",
                                                "function": {
                                                    "name": "read_file",
                                                    "arguments": '{"path": "README.md"}',
                                                },
                                            }
                                        ],
                                    }
                                }
                            ]
                        },
                    )
                return _MockJsonResponse(
                    200,
                    {"choices": [{"message": {"role": "assistant", "content": "Read: Cats V3"}}]},
                )

            def close(self):
                pass

        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: _RoutingClient(),
            db_path=db_path,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
        )
        req = SimpleNamespace(
            cat_id="cat-1",
            run_id="run-1",
            provider="deepseek",
            model="deepseek-chat",
            permission_mode="read_only",
            messages=({"role": "user", "content": "Read README.md"},),
            system_prompt="",
            max_tokens=128,
            effort="medium",
        )
        answer = transport.complete(req)
        assert answer == "Read: Cats V3"
        assert len(rpc_calls) == 1
        assert rpc_calls[0]["headers"]["authorization"] == "Bearer rpc-secret-token"
        assert rpc_calls[0]["json"]["tool_id"] == "read_file"
        assert rpc_calls[0]["json"]["workspace_path"] == "D:\\Temp\\fake-ws"
        assert rpc_calls[0]["json"]["workspace_binding_id"] == "bind-1"
        assert len(openai_calls) == 2
        assert [t["function"]["name"] for t in openai_calls[0]["json"]["tools"]] == [
            "read_file",
            "list_dir",
            "search_files",
            "git_status",
            "AskUserQuestion",
        ]
        tool_msgs = [m for m in openai_calls[1]["json"]["messages"] if m["role"] == "tool"]
        assert len(tool_msgs) == 1
        assert "Cats V3" in tool_msgs[0]["content"]

    def test_streaming_tool_loop_with_mock_rpc(self, tmp_path):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        stream_round = 0
        rpc_calls = []

        class _StreamingRoutingClient:
            def stream(self, method, url, headers=None, json=None):
                nonlocal stream_round
                stream_round += 1
                if stream_round == 1:
                    return _MockStreamResponse(
                        200,
                        [
                            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_s1","type":"function","function":{"name":"list_dir","arguments":"{\\"path\\":"}}]}}]}',
                            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\".\\"}"}}]}}]}',
                            'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
                            "data: [DONE]",
                        ],
                    )
                return _MockStreamResponse(
                    200,
                    [
                        'data: {"choices":[{"delta":{"content":"Found "}}]}',
                        'data: {"choices":[{"delta":{"content":"files."},"finish_reason":"stop"}]}',
                        "data: [DONE]",
                    ],
                )

            def post(self, url, headers=None, json=None):
                rpc_calls.append(json)
                return _MockJsonResponse(
                    200,
                    {
                        "request_id": json["request_id"],
                        "status": "ok",
                        "result": {"entries": [{"name": "a.py", "type": "file"}]},
                        "audit_id": "audit_s1",
                    },
                )

            def close(self):
                pass

        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: _StreamingRoutingClient(),
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
        )
        req = SimpleNamespace(
            cat_id="cat-1",
            run_id="run-2",
            workspace_path="D:\\Temp\\fake-ws",
            provider="deepseek",
            model="deepseek-chat",
            permission_mode="read_only",
            messages=({"role": "user", "content": "List files"},),
            system_prompt="",
            max_tokens=128,
            effort="medium",
        )
        deltas = []
        answer = transport.complete(req, on_delta=deltas.append)
        assert answer == "Found files."
        assert deltas == ["Found ", "files."]
        assert len(rpc_calls) == 1
        assert rpc_calls[0]["tool_id"] == "list_dir"
        assert rpc_calls[0]["arguments"] == {"path": "."}

    def test_without_workspace_preserves_pure_text_and_blocks_tools(self, tmp_path):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        seen_payloads = []

        class _TextOnlyClient:
            def stream(self, method, url, headers=None, json=None):
                seen_payloads.append(json)
                return _MockStreamResponse(
                    200,
                    [
                        'data: {"choices":[{"delta":{"content":"Pure text"}}]}',
                        "data: [DONE]",
                    ],
                )

            def close(self):
                pass

        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: _TextOnlyClient(),
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
        )
        req = SimpleNamespace(
            cat_id="cat-no-ws",
            run_id="run-3",
            provider="deepseek",
            model="deepseek-chat",
            permission_mode="read_only",
            messages=({"role": "user", "content": "Hi"},),
            system_prompt="",
            max_tokens=64,
            effort="medium",
        )
        deltas = []
        answer = transport.complete(req, on_delta=deltas.append)
        assert answer == "Pure text"
        advertised = {item["function"]["name"] for item in seen_payloads[0]["tools"]}
        assert advertised == {"AskUserQuestion"}

    @pytest.mark.parametrize(
        "mode,expected_names",
        [
            (
                "read_only",
                {"read_file", "list_dir", "search_files", "git_status", "AskUserQuestion"},
            ),
            (
                "controlled",
                {
                    "read_file",
                    "list_dir",
                    "search_files",
                    "git_status",
                    "write_file",
                    "edit_file",
                    "delete_file",
                    "AskUserQuestion",
                },
            ),
            (
                "workspace_write",
                {
                    "read_file",
                    "list_dir",
                    "search_files",
                    "git_status",
                    "write_file",
                    "edit_file",
                    "delete_file",
                    "AskUserQuestion",
                },
            ),
        ],
    )
    def test_tool_schemas_gated_by_permission_mode(self, tmp_path, mode, expected_names):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        transport = host.HostProviderTransport(config_path)
        req = SimpleNamespace(
            cat_id="cat-1",
            run_id="run-1",
            permission_mode=mode,
            messages=({"role": "user", "content": "Hi"},),
            system_prompt="",
            max_tokens=64,
            effort="medium",
        )
        payload = transport._openai_payload(req, "deepseek-chat", stream=False, include_tools=True)
        advertised = {item["function"]["name"] for item in payload["tools"]}
        assert advertised == expected_names

    @pytest.mark.parametrize("mode", ["read_only", "controlled", "workspace_write"])
    def test_ask_user_question_schema_exposed_in_all_modes(self, tmp_path, mode):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        transport = host.HostProviderTransport(config_path)
        req = SimpleNamespace(
            cat_id="cat-1",
            run_id="run-1",
            permission_mode=mode,
            messages=({"role": "user", "content": "Hi"},),
            system_prompt="",
            max_tokens=64,
            effort="medium",
        )
        payload = transport._openai_payload(req, "deepseek-chat", stream=False, include_tools=True)
        tool = next(
            item["function"]
            for item in payload["tools"]
            if item["function"]["name"] == "AskUserQuestion"
        )
        schema = tool["parameters"]
        questions = schema["properties"]["questions"]
        assert schema["required"] == ["questions"]
        assert questions["type"] == "array"
        assert questions["minItems"] == 1
        assert questions["maxItems"] == 4
        item_schema = questions["items"]
        assert set(item_schema["required"]) == {"question", "header", "options"}
        options = item_schema["properties"]["options"]
        assert options["minItems"] == 2
        assert options["maxItems"] == 4
        assert options["items"]["properties"]["label"]["type"] == "string"
        assert "description" in options["items"]["properties"]
        assert "preview" in options["items"]["properties"]
        assert "multiSelect" in item_schema["properties"]
        # Anthropic conversion exposes the same schema under its native tool-def shape.
        anthropic_tools = transport._anthropic_tool_defs(req, None)
        assert any(item["name"] == "AskUserQuestion" for item in anthropic_tools)

    def test_ask_user_question_advertised_and_executed_without_workspace(self, tmp_path):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        openai_calls = []
        rpc_calls = []

        class _NoWorkspaceClient:
            def post(self, url, headers=None, json=None):
                if url == "http://127.0.0.1:49999/internal/cats/tool-rpc":
                    rpc_calls.append(json)
                    return _MockJsonResponse(
                        200,
                        {
                            "request_id": json["request_id"],
                            "status": "ok",
                            "result": 'User has answered your questions:\n"想去哪看雪？"="神农架"',
                            "audit_id": "audit-ask-1",
                        },
                    )
                openai_calls.append(json)
                if len(openai_calls) == 1:
                    return _MockJsonResponse(
                        200,
                        {
                            "choices": [
                                {
                                    "message": {
                                        "content": "",
                                        "tool_calls": [
                                            {
                                                "id": "call_ask_1",
                                                "type": "function",
                                                "function": {
                                                    "name": "AskUserQuestion",
                                                    "arguments": '{"questions":[{"question":"想去哪看雪？","header":"地点","options":[{"label":"神农架"},{"label":"武当山"}]}]}',
                                                },
                                            }
                                        ],
                                    }
                                }
                            ]
                        },
                    )
                return _MockJsonResponse(
                    200,
                    {"choices": [{"message": {"content": "推荐神农架一日赏雪方案。"}}]},
                )

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        transport = host.HostProviderTransport(
            config_path,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="secret-token",
        )
        transport._client = lambda timing=None: _NoWorkspaceClient()
        req = SimpleNamespace(
            cat_id="cat-no-ws",
            run_id="run-no-ws",
            permission_mode="workspace_write",
            messages=({"role": "user", "content": "我想去湖北看雪，细节处先问我"},),
            system_prompt="你是科研文献助手",
            max_tokens=128,
            effort="high",
            workspace_path="",
        )
        reply = transport._openai_compatible(
            req,
            "deepseek-flash",
            {"base_url": "https://api.deepseek.com/v1", "api_key": "sk-test"},
            stream=False,
            cancel_token=None,
            on_delta=None,
        )
        assert reply == "推荐神农架一日赏雪方案。"
        assert len(openai_calls) == 2
        advertised = {item["function"]["name"] for item in openai_calls[0]["tools"]}
        assert advertised == {"AskUserQuestion"}
        assert openai_calls[0]["messages"][0]["role"] == "system"
        assert "AskUserQuestion" in openai_calls[0]["messages"][0]["content"]
        assert len(rpc_calls) == 1
        assert rpc_calls[0]["tool_id"] == "AskUserQuestion"
        assert "workspace_path" not in rpc_calls[0]

    def test_openai_dynamic_mcp_tool_catalog_injection_and_rpc_call(self, tmp_path):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        openai_calls = []
        catalog_calls = []
        rpc_calls = []

        class _RoutingClient:
            def post(self, url, headers=None, json=None):
                if url == "http://127.0.0.1:49999/internal/cats/tool-catalog":
                    catalog_calls.append({"headers": headers, "json": json})
                    return _MockJsonResponse(
                        200,
                        {
                            "tools": [
                                {
                                    "name": "mcp__demo__lookup",
                                    "server_name": "demo",
                                    "tool_name": "lookup",
                                    "description": "Read-only lookup",
                                    "input_schema": {
                                        "type": "object",
                                        "properties": {"query": {"type": "string"}},
                                        "required": ["query"],
                                    },
                                    "annotations": {"readOnlyHint": True},
                                    "read_only": True,
                                    "destructive": False,
                                }
                            ]
                        },
                    )
                if url == "http://127.0.0.1:49999/internal/cats/tool-rpc":
                    rpc_calls.append(json)
                    return _MockJsonResponse(
                        200,
                        {
                            "request_id": json["request_id"],
                            "status": "ok",
                            "result": "mcp lookup result",
                            "audit_id": "audit_mcp_1",
                        },
                    )
                openai_calls.append({"url": url, "headers": headers, "json": json})
                if len(openai_calls) == 1:
                    return _MockJsonResponse(
                        200,
                        {
                            "choices": [
                                {
                                    "message": {
                                        "role": "assistant",
                                        "content": "",
                                        "tool_calls": [
                                            {
                                                "id": "call_mcp_1",
                                                "type": "function",
                                                "function": {
                                                    "name": "mcp__demo__lookup",
                                                    "arguments": '{"query": "cats"}',
                                                },
                                            }
                                        ],
                                    }
                                }
                            ]
                        },
                    )
                return _MockJsonResponse(
                    200,
                    {"choices": [{"message": {"role": "assistant", "content": "MCP says cats"}}]},
                )

            def close(self):
                pass

        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: _RoutingClient(),
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
            tool_catalog_url="http://127.0.0.1:49999/internal/cats/tool-catalog",
        )
        req = SimpleNamespace(
            cat_id="cat-1",
            run_id="run-mcp",
            workspace_path="D:\\Temp\\fake-ws",
            provider="deepseek",
            model="deepseek-chat",
            permission_mode="read_only",
            messages=({"role": "user", "content": "Look up cats"},),
            system_prompt="",
            max_tokens=128,
            effort="medium",
        )
        answer = transport.complete(req)
        assert answer == "MCP says cats"
        assert len(catalog_calls) == 1
        assert catalog_calls[0]["headers"]["authorization"] == "Bearer rpc-secret-token"
        assert catalog_calls[0]["json"] == {"permission_mode": "read_only"}
        assert len(openai_calls) == 2
        advertised = [t["function"]["name"] for t in openai_calls[0]["json"]["tools"]]
        assert advertised == [
            "read_file",
            "list_dir",
            "search_files",
            "git_status",
            "AskUserQuestion",
            "mcp__demo__lookup",
        ]
        assert openai_calls[0]["json"]["tools"][-1]["function"]["parameters"]["required"] == ["query"]
        assert len(rpc_calls) == 1
        assert rpc_calls[0]["tool_id"] == "mcp__demo__lookup"
        assert rpc_calls[0]["arguments"] == {"query": "cats"}
        tool_msgs = [m for m in openai_calls[1]["json"]["messages"] if m["role"] == "tool"]
        assert len(tool_msgs) == 1
        assert "mcp lookup result" in tool_msgs[0]["content"]

    def test_anthropic_tool_loop_with_dynamic_mcp_catalog(self, tmp_path):
        config_path = _write_config(
            tmp_path,
            {
                "providers": [
                    _provider(
                        id="claude",
                        name="Claude",
                        baseURL="https://api.anthropic.com",
                        apiFormat="anthropic_messages",
                        models=[{"id": "claude-test", "name": "Claude Test", "enabled": True}],
                    )
                ]
            },
        )
        anthropic_calls = []
        rpc_calls = []

        class _RoutingClient:
            def post(self, url, headers=None, json=None):
                if url == "http://127.0.0.1:49999/internal/cats/tool-catalog":
                    return _MockJsonResponse(
                        200,
                        {
                            "tools": [
                                {
                                    "name": "mcp__demo__lookup",
                                    "description": "Read-only lookup",
                                    "input_schema": {"type": "object", "properties": {"query": {"type": "string"}}},
                                    "annotations": {"readOnlyHint": True},
                                }
                            ]
                        },
                    )
                if url == "http://127.0.0.1:49999/internal/cats/tool-rpc":
                    rpc_calls.append(json)
                    return _MockJsonResponse(
                        200,
                        {
                            "request_id": json["request_id"],
                            "status": "ok",
                            "result": "mcp-anthropic-result",
                            "audit_id": "audit_a1",
                        },
                    )
                anthropic_calls.append({"url": url, "headers": headers, "json": json})
                if len(anthropic_calls) == 1:
                    return _MockJsonResponse(
                        200,
                        {
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": "tu_1",
                                    "name": "mcp__demo__lookup",
                                    "input": {"query": "anthropic"},
                                }
                            ],
                            "usage": {"input_tokens": 12, "output_tokens": 3},
                        },
                    )
                return _MockJsonResponse(
                    200,
                    {
                        "content": [{"type": "text", "text": "Anthropic MCP done"}],
                        "usage": {"input_tokens": 20, "output_tokens": 4},
                    },
                )

            def close(self):
                pass

        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: _RoutingClient(),
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
            tool_catalog_url="http://127.0.0.1:49999/internal/cats/tool-catalog",
        )
        req = SimpleNamespace(
            cat_id="cat-1",
            run_id="run-anthropic-mcp",
            workspace_path="D:\\Temp\\fake-ws",
            provider="claude",
            model="claude-test",
            permission_mode="read_only",
            messages=({"role": "user", "content": "Look up"},),
            system_prompt="",
            max_tokens=128,
            effort="medium",
        )
        answer = transport.complete(req)
        assert answer == "Anthropic MCP done"
        assert len(anthropic_calls) == 2
        tool_names = [t["name"] for t in anthropic_calls[0]["json"]["tools"]]
        assert "mcp__demo__lookup" in tool_names
        assert "read_file" in tool_names
        assert len(rpc_calls) == 1
        assert rpc_calls[0]["tool_id"] == "mcp__demo__lookup"
        assert rpc_calls[0]["arguments"] == {"query": "anthropic"}
        second_messages = anthropic_calls[1]["json"]["messages"]
        assistant_msgs = [m for m in second_messages if m["role"] == "assistant"]
        assert any(
            block.get("type") == "tool_use" and block.get("name") == "mcp__demo__lookup"
            for block in assistant_msgs[-1]["content"]
        )
        tool_result_msgs = [m for m in second_messages if m["role"] == "user" and isinstance(m["content"], list)]
        assert tool_result_msgs
        tool_result_blocks = tool_result_msgs[-1]["content"]
        assert tool_result_blocks[0]["type"] == "tool_result"
        assert tool_result_blocks[0]["tool_use_id"] == "tu_1"
        assert "mcp-anthropic-result" in tool_result_blocks[0]["content"]


class _OkJsonResponse:
    def __init__(self, content: str = "ok"):
        self.status_code = 200
        self._content = content
        self.text = ""

    def json(self):
        return {"choices": [{"message": {"role": "assistant", "content": self._content}}]}


def _transport_request(cat_id="cat-pool", run_id="run-pool"):
    return SimpleNamespace(
        cat_id=cat_id,
        run_id=run_id,
        provider="deepseek",
        model="deepseek-chat",
        permission_mode="read_only",
        messages=({"role": "user", "content": "Hi"},),
        system_prompt="",
        max_tokens=32,
        effort="medium",
    )


def _install_fake_httpx(monkeypatch):
    import types

    created = []

    class _FakeHttpxClient:
        def __init__(self, *args, **kwargs):
            self.init_kwargs = kwargs
            self.closed = False
            self.post_calls = 0
            created.append(self)

        @property
        def is_closed(self):
            return self.closed

        def post(self, url, headers=None, json=None):  # noqa: A002
            self.post_calls += 1
            self.closed = False
            return _OkJsonResponse()

        def close(self):
            self.closed = True

    fake_httpx = types.SimpleNamespace(
        Client=_FakeHttpxClient,
        Timeout=lambda *args, **kwargs: (args, kwargs),
    )
    monkeypatch.setitem(sys.modules, "httpx", fake_httpx)
    return created, _FakeHttpxClient


class TestHostProviderTransportClientPool:
    def test_pooled_client_is_reused_across_requests(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)
        created, fake_cls = _install_fake_httpx(monkeypatch)
        transport = host.HostProviderTransport(_write_config(tmp_path, {"providers": [_provider()]}))
        assert transport.complete(_transport_request(run_id="r1")) == "ok"
        assert transport.complete(_transport_request(run_id="r2")) == "ok"
        assert len(created) == 1
        assert isinstance(created[0], fake_cls)
        assert created[0].post_calls == 2
        assert created[0].closed is False
        transport.close()
        assert created[0].closed is True
        # close() is idempotent
        transport.close()
        assert transport._shared_client is None

    def test_close_then_reuse_recreates_client(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)
        created, _ = _install_fake_httpx(monkeypatch)
        transport = host.HostProviderTransport(_write_config(tmp_path, {"providers": [_provider()]}))
        transport.complete(_transport_request(run_id="r1"))
        transport.close()
        transport.complete(_transport_request(run_id="r2"))
        assert len(created) == 2
        assert created[0].closed is True
        assert created[1].closed is False
        assert created[1].post_calls == 1
        transport.close()

    def test_closed_shared_client_is_detected_and_rebuilt(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)
        created, _ = _install_fake_httpx(monkeypatch)
        transport = host.HostProviderTransport(_write_config(tmp_path, {"providers": [_provider()]}))
        transport.complete(_transport_request(run_id="r1"))
        created[0].closed = True
        transport.complete(_transport_request(run_id="r2"))
        assert len(created) == 2
        assert created[1].closed is False
        transport.close()

    def test_disable_pool_env_restores_per_request_clients(self, tmp_path, monkeypatch):
        monkeypatch.setenv("CATS_DISABLE_CLIENT_POOL", "1")
        created, _ = _install_fake_httpx(monkeypatch)
        transport = host.HostProviderTransport(_write_config(tmp_path, {"providers": [_provider()]}))
        transport.complete(_transport_request(run_id="r1"))
        transport.complete(_transport_request(run_id="r2"))
        assert len(created) == 2
        assert all(client.closed for client in created)
        assert transport._shared_client is None
        transport.close()  # safe no-op

    def test_injected_client_factory_keeps_original_semantics(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)
        created, _ = _install_fake_httpx(monkeypatch)
        factory_calls = []
        class _FactoryFakeClient:
            def __init__(self):
                self.closed = False

            def post(self, *args, **kwargs):
                return _OkJsonResponse()

            def close(self):
                self.closed = True

        all_factory_clients = [_FactoryFakeClient() for _ in range(2)]
        pending_clients = list(all_factory_clients)

        def factory():
            factory_calls.append(1)
            return pending_clients.pop(0)

        transport = host.HostProviderTransport(
            _write_config(tmp_path, {"providers": [_provider()]}),
            client_factory=factory,
        )
        transport.complete(_transport_request(run_id="r1"))
        transport.complete(_transport_request(run_id="r2"))
        assert len(factory_calls) == 2
        assert len(created) == 0  # httpx.Client never constructed
        assert all(c.closed for c in all_factory_clients)
        transport.close()  # must not close user-owned resources


class TestRunTraceStoreConnectionReuse:
    def test_persist_run_reuses_connection_and_reconnects_after_close(self, tmp_path, monkeypatch):
        import sqlite3

        db_path = tmp_path / "cats.db"
        real_connect = sqlite3.connect
        connect_calls = []

        def counting_connect(*args, **kwargs):
            connect_calls.append((args, kwargs))
            return real_connect(*args, **kwargs)

        monkeypatch.setattr(host.sqlite3, "connect", counting_connect)
        store = host.RunTraceStore(db_path)
        assert len(connect_calls) == 1
        assert connect_calls[0][1].get("check_same_thread") is False
        for idx in range(5):
            run_id = f"run-{idx}"
            store.append_thinking("cat-1", run_id, f"thinking-{idx}")
            store.persist_run("cat-1", run_id)
        assert len(connect_calls) == 1

        store.close()
        store.close()  # idempotent
        assert store._conn is None
        # Lazy reconnect after close, and data still readable.
        store.append_thinking("cat-1", "run-after-close", "again")
        store.persist_run("cat-1", "run-after-close")
        assert len(connect_calls) == 2
        raw = real_connect(str(db_path))
        try:
            rows = dict(raw.execute("SELECT run_id, thinking FROM run_traces").fetchall())
        finally:
            raw.close()
        assert rows["run-0"] == "thinking-0"
        assert rows["run-after-close"] == "again"
        store.close()

    def test_persist_run_is_thread_safe(self, tmp_path):
        import sqlite3
        from concurrent.futures import ThreadPoolExecutor

        db_path = tmp_path / "cats.db"
        store = host.RunTraceStore(db_path)
        run_count = 40
        for idx in range(run_count):
            store.append_thinking("cat-1", f"run-{idx}", f"t-{idx}")

        def worker(idx):
            store.persist_run("cat-1", f"run-{idx}")

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(worker, range(run_count)))

        raw = sqlite3.connect(str(db_path))
        try:
            count = raw.execute("SELECT COUNT(*) FROM run_traces").fetchone()[0]
            sample = raw.execute("SELECT thinking FROM run_traces WHERE run_id = 'run-17'").fetchone()
        finally:
            raw.close()
        assert count == run_count
        assert sample[0] == "t-17"
        store.close()


class TestRunTraceStoreCapacityGovernance:
    def test_inmemory_lru_evicts_oldest_ended_runs_but_keeps_active_run(self):
        store = host.RunTraceStore()
        store.append_thinking("cat-1", "run-active", "still running")
        for idx in range(130):
            run_id = f"run-{idx}"
            store.append_thinking("cat-1", run_id, f"t-{idx}")
            store.persist_run("cat-1", run_id)

        assert host.MAX_INMEMORY_ENDED_RUNS == 128
        assert len(store._ended_order) == 128
        traces = store.get_cat_traces("cat-1")
        assert "run-active" in traces
        assert "run-0" not in traces
        assert "run-1" not in traces
        assert "run-2" in traces
        assert "run-129" in traces
        assert len(traces) == 129  # 128 ended + 1 active

        # Re-persisting an older ended run refreshes its LRU position; the next
        # ended run must evict run-3 (least recently used), not run-2.
        store.append_thinking("cat-1", "run-2", "-late")
        store.persist_run("cat-1", "run-2")
        store.append_thinking("cat-1", "run-130", "t-130")
        store.persist_run("cat-1", "run-130")
        traces_after = store.get_cat_traces("cat-1")
        assert "run-active" in traces_after
        assert "run-2" in traces_after
        assert "run-3" not in traces_after
        assert "run-130" in traces_after
        assert len(traces_after) == 129

    def test_sqlite_prunes_to_latest_1000_records(self, tmp_path):
        import sqlite3

        db_path = tmp_path / "traces-prune.db"
        store = host.RunTraceStore(db_path)
        total = host.MAX_TRACE_DB_ROWS + 5
        for idx in range(total):
            run_id = f"run-{idx:04d}"
            store.append_thinking("cat-prune", run_id, f"t-{idx}")
            store.persist_run("cat-prune", run_id)
        store.close()

        raw = sqlite3.connect(str(db_path))
        try:
            count = raw.execute("SELECT COUNT(*) FROM run_traces").fetchone()[0]
            rows = [r[0] for r in raw.execute("SELECT run_id FROM run_traces ORDER BY run_id").fetchall()]
        finally:
            raw.close()
        assert count == host.MAX_TRACE_DB_ROWS == 1000
        assert len(rows) == 1000
        assert rows[0] == "run-0005"
        assert rows[-1] == f"run-{total - 1:04d}"
        assert "run-0000" not in rows
        assert "run-0004" not in rows

    def test_oversized_thinking_and_tool_steps_are_truncated_with_markers(self, tmp_path):
        import sqlite3

        db_path = tmp_path / "traces-truncate.db"
        store = host.RunTraceStore(db_path)
        # F05/J2K: non-hex filler so canonical bare-32+hex redaction does not turn the
        # oversized payload into a short "[redacted]" before truncation is exercised.
        big_thinking = "Q" * (host.MAX_TRACE_FIELD_BYTES + 5000)
        big_tool_result = "Z" * (host.MAX_TRACE_FIELD_BYTES + 9000)
        store.append_thinking("cat-trunc", "run-trunc", big_thinking)
        store.record_tool_step(
            "cat-trunc",
            "run-trunc",
            {"id": "step-1", "name": "read_file", "status": "completed", "result": big_tool_result},
        )
        store.persist_run("cat-trunc", "run-trunc")
        store.close()

        raw = sqlite3.connect(str(db_path))
        try:
            thinking, tool_steps_json = raw.execute(
                "SELECT thinking, tool_steps_json FROM run_traces WHERE run_id = 'run-trunc'"
            ).fetchone()
        finally:
            raw.close()
        assert len(thinking.encode("utf-8")) <= host.MAX_TRACE_FIELD_BYTES
        assert thinking.endswith(host.TRACE_TRUNCATION_MARKER)
        assert len(tool_steps_json.encode("utf-8")) <= host.MAX_TRACE_FIELD_BYTES
        steps = json.loads(tool_steps_json)
        assert steps[0]["_truncated"] is True
        assert steps[0]["limit_bytes"] == host.MAX_TRACE_FIELD_BYTES
        assert steps[0]["original_bytes"] > host.MAX_TRACE_FIELD_BYTES

        # A fresh store hydrates the truncated persisted record from SQLite.
        fresh = host.RunTraceStore(db_path)
        try:
            traces = fresh.get_cat_traces("cat-trunc")
            assert traces["run-trunc"]["thinking"].endswith(host.TRACE_TRUNCATION_MARKER)
            assert traces["run-trunc"]["tool_steps"][0]["_truncated"] is True
        finally:
            fresh.close()


class TestPerfTimingSwitch:
    def test_disabled_by_default_no_perf_log(self, tmp_path, monkeypatch, caplog):
        import logging

        monkeypatch.delenv("CATS_PERF_TIMING", raising=False)
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)
        _install_fake_httpx(monkeypatch)
        caplog.set_level(logging.INFO, logger="cats_host")
        transport = host.HostProviderTransport(_write_config(tmp_path, {"providers": [_provider()]}))
        transport.complete(_transport_request(run_id="r1"))
        assert not [r for r in caplog.records if "perf transport" in r.getMessage()]
        transport.close()

    def test_enabled_emits_segment_timings(self, tmp_path, monkeypatch, caplog):
        import logging

        monkeypatch.setenv("CATS_PERF_TIMING", "1")
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)
        _install_fake_httpx(monkeypatch)
        caplog.set_level(logging.INFO, logger="cats_host")
        transport = host.HostProviderTransport(_write_config(tmp_path, {"providers": [_provider()]}))
        transport.complete(_transport_request(run_id="r1"))
        records = [r.getMessage() for r in caplog.records if "perf transport" in r.getMessage()]
        assert len(records) == 1
        payload = json.loads(records[0].split("perf transport ", 1)[1])
        assert payload["client_mode"] == "pooled"
        for key in ("resolve_provider_ms", "client_acquire_ms", "total_ms"):
            assert key in payload
            assert isinstance(payload[key], (int, float))
        transport.close()


class _LocalStreamProvider:
    """Real loopback HTTP/1.1 chunked-SSE provider for TCP keep-alive reuse tests."""

    def __init__(self, responder):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        self.responder = responder
        self.requests: list[dict] = []
        self.provider_ports: list[int] = []
        self._lock = threading.Lock()
        outer = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):  # noqa: ANN001 - silence server logging
                return

            def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
                import time

                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw.decode("utf-8")) if raw else {}
                except ValueError:
                    body = {}
                with outer._lock:
                    call_index = len(outer.requests) + 1
                    outer.requests.append({"path": self.path, "body": body})
                resp = outer.responder(self.path, body, call_index)
                status = int(resp.get("status", 200))
                if resp.get("kind") == "json":
                    payload = json.dumps(resp.get("json", {})).encode("utf-8")
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    self.wfile.flush()
                    return
                if self.path.endswith("/chat/completions") or self.path.endswith("/v1/messages"):
                    with outer._lock:
                        outer.provider_ports.append(self.client_address[1])
                chunks = resp.get("chunks", [])
                self.send_response(status)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()

                def _chunk(data: bytes) -> None:
                    self.wfile.write(f"{len(data):x}\r\n".encode("ascii") + data + b"\r\n")
                    self.wfile.flush()

                try:
                    for item in chunks:
                        _chunk(item.encode("utf-8") if isinstance(item, str) else bytes(item))
                    delay = float(resp.get("tail_delay_s", 0.0) or 0.0)
                    if delay > 0:
                        time.sleep(delay)
                    _chunk(b"")
                except (BrokenPipeError, ConnectionResetError, OSError):
                    self.close_connection = True

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._server.daemon_threads = True
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(
            target=self._server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        self._thread.start()

    def close(self) -> None:
        try:
            self._server.shutdown()
        finally:
            self._server.server_close()


class TestStreamingTailDrainConnectionReuse:
    @pytest.fixture(autouse=True)
    def _bypass_system_proxy_for_loopback(self, monkeypatch):
        monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
        monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")

    def test_openai_streaming_reuses_same_tcp_port_across_requests(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)

        def responder(path, body, call_index):
            return {
                "kind": "sse",
                "chunks": [
                    'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
                    'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
                    "data: [DONE]\n\n",
                    ": trailing-sse-comment-ignored\n\n",
                ],
            }

        server = _LocalStreamProvider(responder)
        transport = None
        try:
            config_path = _write_config(
                tmp_path,
                {"providers": [_provider(baseURL=f"http://127.0.0.1:{server.port}")]},
            )
            transport = host.HostProviderTransport(config_path)
            for idx in range(3):
                deltas = []
                answer = transport.complete(
                    _transport_request(run_id=f"openai-reuse-{idx}"), on_delta=deltas.append
                )
                assert answer == "hello world"
                assert deltas == ["hello ", "world"]
            assert len(server.provider_ports) == 3
            assert len(set(server.provider_ports)) == 1
        finally:
            if transport is not None:
                transport.close()
            server.close()

    def test_openai_tool_enabled_streaming_reuses_same_tcp_port(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)

        def responder(path, body, call_index):
            if path.endswith("/internal/cats/tool-rpc"):
                return {
                    "kind": "json",
                    "json": {
                        "request_id": body.get("request_id"),
                        "status": "ok",
                        "result": "ok",
                        "audit_id": "audit-reuse",
                    },
                }
            return {
                "kind": "sse",
                "chunks": [
                    'data: {"choices":[{"delta":{"content":"tool branch "}}]}\n\n',
                    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
                    "data: [DONE]\n\n",
                ],
            }

        server = _LocalStreamProvider(responder)
        transport = None
        try:
            config_path = _write_config(
                tmp_path,
                {"providers": [_provider(baseURL=f"http://127.0.0.1:{server.port}")]},
            )
            transport = host.HostProviderTransport(
                config_path,
                tool_rpc_url=f"http://127.0.0.1:{server.port}/internal/cats/tool-rpc",
                tool_rpc_token="rpc-secret-token",
            )
            for idx in range(3):
                req = _transport_request(run_id=f"openai-tool-reuse-{idx}")
                req.workspace_path = "D:\\Temp\\fake-ws"
                req.permission_mode = "read_only"
                deltas = []
                answer = transport.complete(req, on_delta=deltas.append)
                assert answer == "tool branch ok"
                assert deltas == ["tool branch ", "ok"]
            provider_calls = [r for r in server.requests if r["path"].endswith("/chat/completions")]
            assert len(provider_calls) == 3
            assert "tools" in provider_calls[0]["body"]
            assert len(server.provider_ports) == 3
            assert len(set(server.provider_ports)) == 1
        finally:
            if transport is not None:
                transport.close()
            server.close()

    def test_anthropic_streaming_reuses_same_tcp_port_for_message_stop_and_done(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)

        def responder(path, body, call_index):
            chunks = [
                'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"claude hello"}}\n\n',
                'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
            ]
            if call_index == 3:
                chunks.append("data: [DONE]\n\n")
            else:
                chunks.append('event: message_stop\ndata: {"type":"message_stop"}\n\n')
                chunks.append(": trailing-anthropic-comment\n\n")
            return {"kind": "sse", "chunks": chunks}

        server = _LocalStreamProvider(responder)
        transport = None
        try:
            config_path = _write_config(
                tmp_path,
                {
                    "providers": [
                        _provider(
                            id="claude",
                            name="Claude",
                            baseURL=f"http://127.0.0.1:{server.port}",
                            apiFormat="anthropic_messages",
                            models=[{"id": "claude-test", "name": "Claude Test", "enabled": True}],
                        )
                    ]
                },
            )
            transport = host.HostProviderTransport(config_path)
            for idx in range(3):
                req = SimpleNamespace(
                    cat_id="cat-claude-reuse",
                    run_id=f"anthropic-reuse-{idx}",
                    provider="claude",
                    model="claude-test",
                    permission_mode="read_only",
                    messages=({"role": "user", "content": "Hi"},),
                    system_prompt="",
                    max_tokens=32,
                    effort="medium",
                )
                deltas = []
                answer = transport.complete(req, on_delta=deltas.append)
                assert answer == "claude hello"
                assert deltas == ["claude hello"]
            assert len(server.provider_ports) == 3
            assert len(set(server.provider_ports)) == 1
        finally:
            if transport is not None:
                transport.close()
            server.close()

    def test_stream_tail_drain_timeout_preserves_content_and_does_not_block(
        self, tmp_path, monkeypatch, caplog
    ):
        import logging
        import time

        monkeypatch.delenv("CATS_DISABLE_CLIENT_POOL", raising=False)
        monkeypatch.setenv("CATS_PERF_TIMING", "1")
        caplog.set_level(logging.INFO, logger="cats_host")

        def responder(path, body, call_index):
            return {
                "kind": "sse",
                "chunks": [
                    'data: {"choices":[{"delta":{"content":"fast answer"}}]}\n\n',
                    "data: [DONE]\n\n",
                ],
                "tail_delay_s": 0.8,
            }

        server = _LocalStreamProvider(responder)
        transport = None
        try:
            config_path = _write_config(
                tmp_path,
                {"providers": [_provider(baseURL=f"http://127.0.0.1:{server.port}")]},
            )
            transport = host.HostProviderTransport(config_path)
            started = time.perf_counter()
            answer = transport.complete(_transport_request(run_id="slow-tail-1"), on_delta=lambda _d: None)
            elapsed = time.perf_counter() - started
            assert answer == "fast answer"
            assert elapsed < 0.6, f"tail drain blocked for {elapsed:.3f}s"
            records = [r.getMessage() for r in caplog.records if "perf transport" in r.getMessage()]
            assert len(records) == 1
            payload = json.loads(records[0].split("perf transport ", 1)[1])
            assert isinstance(payload.get("tail_drain_ms"), (int, float))
            assert payload["tail_drain_ms"] >= 50
        finally:
            if transport is not None:
                transport.close()
            server.close()

    def test_stream_tail_drain_false_closes_response_and_records_timing(self):
        class _FakeResponse:
            def __init__(self):
                self.closed = 0

            def close(self):
                self.closed += 1

        failed_response = _FakeResponse()
        failed_timing = {}
        ok = host.HostProviderTransport._drain_stream_tail(
            (chunk for chunk in ["x" * 70, "y" * 70]),
            response=failed_response,
            max_bytes=64,
            timing=failed_timing,
        )
        assert ok is False
        assert failed_response.closed == 1
        assert isinstance(failed_timing.get("tail_drain_ms"), (int, float))
        assert failed_timing["tail_drain_ms"] >= 0

        ok_response = _FakeResponse()
        ok_timing = {}
        assert (
            host.HostProviderTransport._drain_stream_tail(
                iter(["tail"]), response=ok_response, timing=ok_timing
            )
            is True
        )
        assert ok_response.closed == 0
        assert isinstance(ok_timing.get("tail_drain_ms"), (int, float))

    def test_stream_tail_drain_checks_cancel_token(self):
        class _SetToken:
            def is_set(self) -> bool:
                return True

        with pytest.raises(host.HostProviderCancelled):
            host.HostProviderTransport._drain_stream_tail(iter(["tail"]), _SetToken())


class _FakeStreamResponse:
    def __init__(self, status_code: int = 200, lines: list[str] | None = None, body: bytes = b"", iter_error: Exception | None = None):
        self.status_code = status_code
        self._lines = lines or []
        self._body = body
        self._iter_error = iter_error

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self) -> bytes:
        return self._body

    def iter_lines(self):
        for line in self._lines:
            yield line
        if self._iter_error is not None:
            raise self._iter_error


class _FakeAgentHostHttpClient:
    def __init__(self, stream_response: _FakeStreamResponse | None = None, stream_error: Exception | None = None, recorded_posts: list[dict] | None = None):
        self._stream_response = stream_response
        self._stream_error = stream_error
        self.recorded_posts = recorded_posts if recorded_posts is not None else []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def stream(self, method, url, headers=None, json=None):
        if self._stream_error is not None:
            raise self._stream_error
        return self._stream_response

    def post(self, url, headers=None, json=None):
        self.recorded_posts.append({"url": url, "headers": headers, "json": json})
        return SimpleNamespace(status_code=200)


class _DummyCancelToken:
    def __init__(self):
        import threading
        self._event = threading.Event()

    def set(self) -> None:
        self._event.set()

    def is_set(self) -> bool:
        return self._event.is_set()

    def wait(self, timeout: float | None = None) -> bool:
        return self._event.wait(timeout=timeout)

    def raise_if_cancelled(self) -> None:
        if self._event.is_set():
            raise host.HostProviderCancelled("cancelled")


class TestAgentHostChatExecutor:
    def test_streaming_ndjson_updates_trace_store_and_returns_final_content(self, tmp_path):
        trace_store = host.RunTraceStore(tmp_path / "traces.db")
        ndjson_lines = [
            json.dumps({"type": "thinking", "delta": "step 1 "}),
            json.dumps({"type": "tool_step", "step": {"id": "tool-1", "name": "read_file", "status": "running"}}),
            json.dumps({"type": "delta", "delta": "Hello "}),
            json.dumps({"type": "delta", "delta": "world"}),
            json.dumps({"type": "tool_step", "step": {"id": "tool-1", "name": "read_file", "status": "completed"}}),
            json.dumps({"type": "usage", "usage": {"input": 12, "output": 8, "cacheRead": 2, "cacheWrite": 0}}),
            json.dumps({"type": "result", "status": "completed", "text": "Hello world!"}),
        ]
        fake_resp = _FakeStreamResponse(status_code=200, lines=ndjson_lines)
        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok-1",
            agent_run_cancel_url="http://127.0.0.1:19999/internal/cats/agent-run/cancel",
            trace_store=trace_store,
            client_factory=lambda: _FakeAgentHostHttpClient(stream_response=fake_resp),
        )
        emitted: list[str] = []
        run_ctx = SimpleNamespace(
            run_id="run-1",
            cat_id="cat-1",
            generation=2,
            token=None,
            emit_delta=emitted.append,
            conn=None,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "hi"}],
            system_prompt="You are a cat.",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )

        answer = executor(run_ctx, turn)

        assert answer == "Hello world!"
        assert emitted == ["Hello ", "world"]
        traces = trace_store.get_cat_traces("cat-1")
        assert "run-1" in traces
        assert traces["run-1"]["thinking"] == "step 1 "
        assert traces["run-1"]["usage"] == {
            "input": 12,
            "output": 8,
            "cacheRead": 2,
            "cacheWrite": 0,
            "requests": 1,
        }
        assert traces["run-1"]["tool_steps"] == [
            {"id": "tool-1", "name": "read_file", "status": "completed"}
        ]

    def test_cancel_token_triggers_cancel_endpoint_and_raises_interrupted(self, tmp_path):
        import threading
        import time

        trace_store = host.RunTraceStore(tmp_path / "traces.db")
        cancel_token = _DummyCancelToken()
        recorded_posts: list[dict] = []
        first_chunk_seen = threading.Event()

        class _SlowCancelStream(_FakeStreamResponse):
            def iter_lines(self):
                yield json.dumps({"type": "delta", "delta": "partial"})
                first_chunk_seen.set()
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    if cancel_token.is_set():
                        return
                    time.sleep(0.02)

        def _client_factory():
            return _FakeAgentHostHttpClient(
                stream_response=_SlowCancelStream(status_code=200),
                recorded_posts=recorded_posts,
            )

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok-cancel",
            agent_run_cancel_url="http://127.0.0.1:19999/internal/cats/agent-run/cancel",
            trace_store=trace_store,
            client_factory=_client_factory,
        )
        run_ctx = SimpleNamespace(
            run_id="run-cancel-1",
            cat_id="cat-cancel",
            generation=1,
            token=cancel_token,
            emit_delta=lambda _d: None,
            conn=None,
        )
        turn = SimpleNamespace(messages=[{"role": "user", "content": "stop"}], system_prompt="")

        def _trigger_cancel():
            assert first_chunk_seen.wait(timeout=1.5)
            cancel_token.set()

        t = threading.Thread(target=_trigger_cancel, daemon=True)
        t.start()

        with pytest.raises(host.HostProviderCancelled):
            executor(run_ctx, turn)

        t.join(timeout=1.0)
        assert len(recorded_posts) == 1
        assert recorded_posts[0]["url"] == "http://127.0.0.1:19999/internal/cats/agent-run/cancel"
        assert recorded_posts[0]["json"] == {"run_id": "run-cancel-1"}
        assert recorded_posts[0]["headers"]["authorization"] == "Bearer tok-cancel"

    def test_upstream_http_failure_and_disconnect_settle_cleanly(self, tmp_path):
        trace_store = host.RunTraceStore(tmp_path / "traces.db")
        bad_resp = _FakeStreamResponse(status_code=502, body=b"bad gateway")
        executor_http_err = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok-err",
            agent_run_cancel_url="http://127.0.0.1:19999/internal/cats/agent-run/cancel",
            trace_store=trace_store,
            client_factory=lambda: _FakeAgentHostHttpClient(stream_response=bad_resp),
        )
        cancel_token = _DummyCancelToken()
        run_ctx = SimpleNamespace(
            run_id="run-http-err",
            cat_id="cat-err",
            generation=1,
            token=cancel_token,
            emit_delta=None,
            conn=None,
        )
        turn = SimpleNamespace(messages=[{"role": "user", "content": "hi"}], system_prompt="")

        with pytest.raises(host.HostProviderError, match="agent_host_bridge_http_502: bad gateway"):
            executor_http_err(run_ctx, turn)

        disconnect_resp = _FakeStreamResponse(
            status_code=200,
            lines=[json.dumps({"type": "delta", "delta": "part"})],
            iter_error=ConnectionResetError("upstream reset"),
        )
        executor_disconnect = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok-err",
            agent_run_cancel_url="http://127.0.0.1:19999/internal/cats/agent-run/cancel",
            trace_store=trace_store,
            client_factory=lambda: _FakeAgentHostHttpClient(stream_response=disconnect_resp),
        )
        with pytest.raises(ConnectionResetError, match="upstream reset"):
            executor_disconnect(run_ctx, turn)


class TestBuildAppExecutorSelection:
    def _install_fake_cats(self, monkeypatch):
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

    def test_agent_host_mode_zero_with_urls_forces_chat_executor(self, tmp_path, monkeypatch, caplog):
        captured = self._install_fake_cats(monkeypatch)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        monkeypatch.setenv("CATS_AGENT_RUN_URL", "http://127.0.0.1:19999/internal/cats/agent-run")
        monkeypatch.setenv("CATS_AGENT_RUN_TOKEN", "tok-1")
        monkeypatch.setenv("CATS_AGENT_RUN_CANCEL_URL", "http://127.0.0.1:19999/internal/cats/agent-run/cancel")
        caplog.set_level("WARNING", logger="cats_host")

        host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )

        assert isinstance(captured["runtime"].chat_executor, host._AgentHostChatExecutor)
        assert isinstance(captured["runtime"].provider_transport, host.HostProviderTransport)
        assert any(
            "CATS_AGENT_HOST_MODE=0 ignored" in rec.message
            for rec in caplog.records
        )

    def test_agent_host_mode_zero_without_urls_keeps_standalone_provider_transport(
        self, tmp_path, monkeypatch
    ):
        captured = self._install_fake_cats(monkeypatch)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        monkeypatch.delenv("CATS_AGENT_RUN_URL", raising=False)
        monkeypatch.delenv("CATS_AGENT_RUN_TOKEN", raising=False)
        monkeypatch.delenv("CATS_AGENT_RUN_CANCEL_URL", raising=False)

        host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )

        assert captured["runtime"].chat_executor is None
        assert isinstance(captured["runtime"].provider_transport, host.HostProviderTransport)

    def test_agent_host_mode_enabled_selects_executor(self, tmp_path, monkeypatch):
        captured = self._install_fake_cats(monkeypatch)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "1")
        monkeypatch.setenv("CATS_AGENT_RUN_URL", "http://127.0.0.1:19999/internal/cats/agent-run")
        monkeypatch.setenv("CATS_AGENT_RUN_TOKEN", "tok-1")
        monkeypatch.setenv("CATS_AGENT_RUN_CANCEL_URL", "http://127.0.0.1:19999/internal/cats/agent-run/cancel")

        host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )

        assert isinstance(captured["runtime"].chat_executor, host._AgentHostChatExecutor)
        assert isinstance(captured["runtime"].provider_transport, host.HostProviderTransport)

class TestHandoffRowViewStateMatrix:
    """Real SQLite tables, no mocked row-view results for the ledger state matrix."""

    @staticmethod
    def _make_db(run_status: str):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE cat_runs ("
            "run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT, status TEXT, "
            "error_message TEXT, interrupted_reason TEXT, cancel_reason TEXT, "
            "finished_at TEXT, created_at TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_chat_messages ("
            "message_id TEXT PRIMARY KEY, run_id TEXT, role TEXT, content TEXT, created_at TEXT)"
        )
        conn.execute(
            "INSERT INTO cat_runs (run_id, cat_id, item_uid, status, error_message, "
            "interrupted_reason, cancel_reason, finished_at, created_at) "
            "VALUES (?, ?, NULL, ?, NULL, NULL, NULL, NULL, ?)",
            ("run-matrix", "cat-alpha", run_status, "2026-12-18T00:00:00Z"),
        )
        return conn

    @staticmethod
    def _item(item_state: str):
        return {
            "item_uid": "item-matrix",
            "cat_id": "cat-alpha",
            "title": "Matrix item",
            "state": item_state,
            "version": 2,
            "external_id": json.dumps({"run_id": "run-matrix", "owner_id": "cat-alpha"}),
            "created_at": "2026-12-18T00:00:00Z",
            "updated_at": "2026-12-18T00:01:00Z",
            "terminal_at": None,
        }

    @pytest.mark.parametrize("item_state", ["done", "canceled"])
    @pytest.mark.parametrize(
        "run_status",
        ["failed", "interrupted", "cancel_requested", "completed"],
    )
    def test_manual_terminal_item_state_wins_over_run_status(
        self, item_state, run_status
    ):
        conn = self._make_db(run_status)
        try:
            view = host._handoff_row_view(conn, self._item(item_state))
        finally:
            conn.close()
        assert view["state"] == item_state
        assert view["run_status"] == run_status
        assert view["effective_status"] == item_state

    @pytest.mark.parametrize(
        "run_status,expected",
        [
            ("failed", "failed"),
            ("interrupted", "blocked"),
            ("completed", "completed"),
        ],
    )
    def test_working_item_never_silently_becomes_done(self, run_status, expected):
        conn = self._make_db(run_status)
        try:
            view = host._handoff_row_view(conn, self._item("working"))
        finally:
            conn.close()
        assert view["state"] == "working"
        assert view["run_status"] == run_status
        assert view["effective_status"] == expected
        assert view["effective_status"] != "done"

    def test_missing_items_store_is_non_fatal_and_warns_once(
        self, tmp_path, monkeypatch, caplog
    ):
        captured = {}

        class _FakeApp:
            def get(self, _path):
                return lambda fn: fn

        def _create_app(config, *, runtime):
            captured["config"] = config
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
        monkeypatch.delitem(sys.modules, "cats.items_store", raising=False)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        caplog.set_level("WARNING", logger="cats_host")

        host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )

        warnings = [
            rec for rec in caplog.records if "cats.items_store unavailable" in rec.message
        ]
        assert len(warnings) == 1



class TestCatMail:
    class _ItemsStoreError(Exception):
        pass

    class _ItemNotFoundError(_ItemsStoreError):
        pass

    class _VersionConflictError(_ItemsStoreError):
        pass

    def _install(self, monkeypatch, tmp_path, *, routes_runtime="default", seed_cats=None):
        from fastapi import FastAPI, Request
        from fastapi.responses import JSONResponse

        globals()["Request"] = Request

        if seed_cats is None:
            seed_cats = (
                ("cat-alpha", "active"),
                ("cat-beta", "active"),
                ("cat-gamma", "active"),
                ("cat-paused", "paused"),
            )
        conn = sqlite3.connect(":memory:", check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE cats (cat_id TEXT PRIMARY KEY, display_name TEXT, state TEXT)"
        )
        conn.execute(
            "CREATE TABLE items ("
            "item_uid TEXT PRIMARY KEY, cat_id TEXT, title TEXT, state TEXT, version INTEGER, "
            "source TEXT, external_id TEXT, created_at TEXT, updated_at TEXT, terminal_at TEXT)"
        )
        for cat_id, state in seed_cats:
            conn.execute(
                "INSERT INTO cats (cat_id, display_name, state) VALUES (?, ?, ?)",
                (cat_id, cat_id.title(), state),
            )

        class _StoreImpl:
            seq = 0

            def create_item(self, conn_, *, cat_id, title, actor, actor_kind, source, external_id):
                _StoreImpl.seq += 1
                uid = f"item-mail-{_StoreImpl.seq}"
                now = "2026-12-19T00:00:00Z"
                conn_.execute(
                    "INSERT INTO items (item_uid, cat_id, title, state, version, source, external_id, created_at, updated_at, terminal_at) "
                    "VALUES (?, ?, ?, 'planned', 1, ?, ?, ?, ?, NULL)",
                    (uid, cat_id, title, source, external_id, now, now),
                )
                return {"item_uid": uid, "cat_id": cat_id, "state": "planned", "version": 1}

            def get_item(self, conn_, uid):
                row = conn_.execute("SELECT * FROM items WHERE item_uid = ?", (uid,)).fetchone()
                if row is None:
                    raise TestCatMail._ItemNotFoundError(f"item not found: {uid}")
                return dict(row)

            def transition_item(self, conn_, uid, to_state, *, expected_version, actor, actor_kind, reason):
                row = conn_.execute("SELECT * FROM items WHERE item_uid = ?", (uid,)).fetchone()
                if row is None:
                    raise TestCatMail._ItemNotFoundError(f"item not found: {uid}")
                if int(row["version"]) != int(expected_version):
                    raise TestCatMail._VersionConflictError("version conflict")
                allowed = {("planned", "working"), ("working", "done"), ("working", "canceled")}
                if (row["state"], to_state) not in allowed:
                    raise TestCatMail._ItemsStoreError(f"illegal transition {row['state']} -> {to_state}")
                now = "2026-12-19T00:00:01Z"
                conn_.execute(
                    "UPDATE items SET state = ?, version = version + 1, updated_at = ?, terminal_at = ? WHERE item_uid = ?",
                    (to_state, now, now if to_state in ("done", "canceled") else None, uid),
                )
                updated = conn_.execute("SELECT * FROM items WHERE item_uid = ?", (uid,)).fetchone()
                return dict(updated)

        store_impl = _StoreImpl()
        fake_items_store = SimpleNamespace(
            create_item=store_impl.create_item,
            get_item=store_impl.get_item,
            transition_item=store_impl.transition_item,
            ItemNotFoundError=TestCatMail._ItemNotFoundError,
            VersionConflictError=TestCatMail._VersionConflictError,
            ItemsStoreError=TestCatMail._ItemsStoreError,
        )

        app = FastAPI()
        chat_calls = []

        @app.post("/api/cats/{cat_id}/chat")
        async def fake_chat(cat_id: str, request: Request):
            body = await request.json()
            chat_calls.append(
                {
                    "cat_id": cat_id,
                    "body": body,
                    "authorization": request.headers.get("authorization"),
                    "csrf": request.headers.get("x-cats-csrf"),
                }
            )
            return JSONResponse(
                status_code=201,
                content={"run": {"run_id": f"run-{len(chat_calls)}", "status": "queued"}},
            )

        app.state.cats_worker = SimpleNamespace(
            submit=lambda op: _await_sync(op, conn)
        )

        def _create_app(config, *, runtime):
            return app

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
        fake_cats_pkg = SimpleNamespace(
            auth=fake_auth,
            app=fake_cats_app,
            items_store=fake_items_store,
        )
        monkeypatch.setitem(sys.modules, "cats", fake_cats_pkg)
        monkeypatch.setitem(sys.modules, "cats.auth", fake_auth)
        monkeypatch.setitem(sys.modules, "cats.app", fake_cats_app)
        monkeypatch.setitem(sys.modules, "cats.items_store", fake_items_store)
        if routes_runtime == "default":
            routes_runtime = SimpleNamespace(_owner_session=lambda request: SimpleNamespace(owner="test"))
        if routes_runtime is None:
            monkeypatch.delitem(sys.modules, "cats.routes_runtime", raising=False)
        else:
            monkeypatch.setitem(sys.modules, "cats.routes_runtime", routes_runtime)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        wrapped = host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )
        return wrapped, app, conn, chat_calls

    def _post(self, client, path, payload, headers=None):
        request_headers = dict(
            headers
            or {
                "Authorization": "Bearer test-token",
                "X-Cats-CSRF": "csrf-123",
                "Origin": "http://127.0.0.1:18900",
            }
        )
        # CATS-012: send/reply now require the trusted call Cat identity header.
        if path in ("/api/cats/mail/send", "/api/cats/mail/reply"):
            has_call_header = any(k.lower() == "x-cats-call-cat-id" for k in request_headers)
            from_cat_id = payload.get("from_cat_id") if isinstance(payload, dict) else None
            if not has_call_header and isinstance(from_cat_id, str) and from_cat_id.strip():
                request_headers["X-Cats-Call-Cat-Id"] = from_cat_id.strip()
        return client.post(
            path,
            json=payload,
            headers=request_headers,
        )

    def test_question_send_wakes_recipient_and_reply_wakes_sender(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        headers = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }

        sent = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-beta",
                "kind": "question",
                "subject": "API contract",
                "body": "What is the response shape?",
                "from_run_id": "run-alpha-1",
            },
            headers,
        )
        assert sent.status_code == 200, sent.text
        sent_body = sent.json()
        mail_id = sent_body["mail_id"]
        assert sent_body == {
            "mail_id": mail_id,
            "status": "sent",
            "woken_cat_id": "cat-beta",
        }

        assert len(chat_calls) == 1
        wake = chat_calls[0]
        assert wake["cat_id"] == "cat-beta"
        assert wake["authorization"] == "Bearer test-token"
        assert wake["csrf"] == "csrf-123"
        content = wake["body"]["content"]
        assert f"[Cat Mail (question) | mail_id={mail_id} | from=cat-alpha | hop=1]" in content
        assert "Subject: API contract" in content
        assert "What is the response shape?" in content
        assert f'reply_cat(mail_id="{mail_id}"' in content
        assert wake["body"]["client_message_id"] == f"cat-mail-{mail_id}-to-cat-beta"

        # Persisted item metadata uses source=cat_mail, planned->working, and external_id JSON.
        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
        assert row["source"] == "cat_mail"
        assert row["cat_id"] == "cat-beta"
        assert row["state"] == "working"
        meta = json.loads(row["external_id"])
        assert meta["kind"] == "question"
        assert meta["status"] == "pending"
        assert meta["from_cat_id"] == "cat-alpha"
        assert meta["to_cat_id"] == "cat-beta"
        assert meta["from_run_id"] == "run-alpha-1"
        assert meta["hop_count"] == 1
        assert meta["reply_body"] is None
        assert meta["replied_at"] is None

        for cat_id in ("cat-alpha", "cat-beta"):
            cat_headers = {**headers, "X-Cats-Call-Cat-Id": cat_id}
            inbox = client.get(
                f"/api/cats/mail/inbox?cat_id={cat_id}", headers=cat_headers
            )
            assert inbox.status_code == 200
            inbox_body = inbox.json()
            assert inbox_body["count"] == 1
            assert inbox_body["items"][0]["mail_id"] == mail_id
            assert inbox_body["items"][0]["status"] == "pending"

        replied = self._post(
            client,
            "/api/cats/mail/reply",
            {"mail_id": mail_id, "from_cat_id": "cat-beta", "body": "It returns {mail_id, status}."},
            headers,
        )
        assert replied.status_code == 200, replied.text
        assert replied.json() == {
            "mail_id": mail_id,
            "status": "replied",
            "woke_sender": True,
        }

        assert len(chat_calls) == 2
        wake_back = chat_calls[1]
        assert wake_back["cat_id"] == "cat-alpha"
        assert wake_back["authorization"] == "Bearer test-token"
        assert wake_back["csrf"] == "csrf-123"
        assert f"[Cat Mail Reply | mail_id={mail_id} | from=cat-beta]" in wake_back["body"]["content"]
        assert "It returns {mail_id, status}." in wake_back["body"]["content"]
        assert wake_back["body"]["client_message_id"] == f"cat-mail-reply-{mail_id}-to-cat-alpha"

        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
        assert row["state"] == "done"
        meta = json.loads(row["external_id"])
        assert meta["status"] == "replied"
        assert meta["reply_body"] == "It returns {mail_id, status}."
        assert meta["replied_at"]

        duplicate = self._post(
            client,
            "/api/cats/mail/reply",
            {"mail_id": mail_id, "from_cat_id": "cat-beta", "body": "again"},
            headers,
        )
        assert duplicate.status_code == 409
        assert duplicate.json()["error"]["code"] == "mail_already_replied"
        assert (
            duplicate.json()["error"]["message"]
            == "This mail has already been replied to; do not call reply_cat again."
        )
        conn.close()

    def test_mail_send_resolves_display_name_and_rejects_ambiguous_or_missing(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = self._install(
            monkeypatch,
            tmp_path,
            seed_cats=(
                ("cat-alpha", "active"),
                ("cat-beta", "active"),
                ("cat-dup-a", "active"),
                ("cat-dup-b", "active"),
                ("cat-retired-dup", "retired"),
            ),
        )
        conn.execute("UPDATE cats SET display_name = 'Only Active' WHERE cat_id = 'cat-beta'")
        conn.execute("UPDATE cats SET display_name = 'Only Active' WHERE cat_id = 'cat-retired-dup'")
        conn.execute("UPDATE cats SET display_name = 'Code Reviewer' WHERE cat_id IN ('cat-dup-a', 'cat-dup-b')")
        conn.execute("UPDATE cats SET display_name = 'Alpha Sender' WHERE cat_id = 'cat-alpha'")
        conn.commit()
        client = TestClient(wrapped, raise_server_exceptions=False)

        sent = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "  only active  ",
                "kind": "handoff",
                "subject": "Display-name target",
                "body": "Please take this over.",
            },
        )
        assert sent.status_code == 200, sent.text
        sent_body = sent.json()
        mail_id = sent_body["mail_id"]
        assert sent_body == {
            "mail_id": mail_id,
            "status": "sent",
            "woken_cat_id": "cat-beta",
        }
        assert len(chat_calls) == 1
        assert chat_calls[0]["cat_id"] == "cat-beta"
        assert chat_calls[0]["body"]["client_message_id"] == f"cat-mail-{mail_id}-to-cat-beta"
        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
        assert row["cat_id"] == "cat-beta"
        assert json.loads(row["external_id"])["to_cat_id"] == "cat-beta"

        ambiguous = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "code reviewer",
                "kind": "question",
                "subject": "Ambiguous",
                "body": "Which one?",
            },
        )
        assert ambiguous.status_code == 400, ambiguous.text
        assert ambiguous.json()["error"]["code"] == "ambiguous_cat_name"
        assert len(chat_calls) == 1

        missing = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "no such cat",
                "kind": "question",
                "subject": "Missing",
                "body": "Target",
            },
        )
        assert missing.status_code == 404, missing.text
        assert missing.json()["error"]["code"] == "cat_not_found"
        assert len(chat_calls) == 1

        self_by_display = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "alpha sender",
                "kind": "question",
                "subject": "Self via display name",
                "body": "Loop",
            },
        )
        assert self_by_display.status_code == 400, self_by_display.text
        assert self_by_display.json()["error"]["code"] == "invalid_self_mail"
        assert len(chat_calls) == 1
        conn.close()

    def test_handoff_reply_closes_without_waking_sender(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        sent = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-beta",
                "kind": "handoff",
                "subject": "Take over migration",
                "body": "Please finish the migration.",
            },
        )
        assert sent.status_code == 200, sent.text
        mail_id = sent.json()["mail_id"]
        assert len(chat_calls) == 1
        assert "[Cat Mail (handoff)" in chat_calls[0]["body"]["content"]

        replied = self._post(
            client,
            "/api/cats/mail/reply",
            {"mail_id": mail_id, "from_cat_id": "cat-beta", "body": "Handoff complete."},
        )
        assert replied.status_code == 200, replied.text
        assert replied.json() == {
            "mail_id": mail_id,
            "status": "replied",
            "woke_sender": False,
        }
        assert len(chat_calls) == 1
        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
        assert row["state"] == "done"
        conn.close()

    def test_mail_guards_reject_self_overhop_missing_inactive_non_recipient(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        self_mail = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-alpha",
                "kind": "question",
                "subject": "Loop",
                "body": "to myself",
            },
        )
        assert self_mail.status_code == 400
        assert self_mail.json()["error"]["code"] == "invalid_self_mail"

        overhop = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-beta",
                "kind": "question",
                "subject": "Too far",
                "body": "hop",
                "hop_count": host.MAX_CAT_MAIL_HOPS + 1,
            },
        )
        assert overhop.status_code == 400
        assert overhop.json()["error"]["code"] == "max_hops_exceeded"

        missing = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-missing",
                "kind": "question",
                "subject": "Missing",
                "body": "target",
            },
        )
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "cat_not_found"

        inactive = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-paused",
                "kind": "question",
                "subject": "Paused",
                "body": "target",
            },
        )
        assert inactive.status_code == 400
        assert inactive.json()["error"]["code"] == "cat_not_active"

        sent = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-beta",
                "kind": "question",
                "subject": "Ownership",
                "body": "Only beta may reply",
            },
        )
        assert sent.status_code == 200, sent.text
        mail_id = sent.json()["mail_id"]
        assert len(chat_calls) == 1

        wrong_cat = self._post(
            client,
            "/api/cats/mail/reply",
            {"mail_id": mail_id, "from_cat_id": "cat-gamma", "body": "not mine"},
        )
        assert wrong_cat.status_code == 403
        assert wrong_cat.json()["error"]["code"] == "forbidden_not_recipient"

        not_mail = self._post(
            client,
            "/api/cats/mail/reply",
            {"mail_id": "missing-id", "from_cat_id": "cat-beta", "body": "x"},
        )
        assert not_mail.status_code == 404
        assert not_mail.json()["error"]["code"] == "mail_not_found"
        conn.close()

    def test_call_cat_header_must_match_from_cat_id(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        base_headers = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }
        payload = {
            "from_cat_id": "cat-alpha",
            "to_cat_id": "cat-beta",
            "kind": "question",
            "subject": "Identity",
            "body": "Check caller header",
        }

        mismatch_send = self._post(
            client,
            "/api/cats/mail/send",
            payload,
            {**base_headers, "X-Cats-Call-Cat-Id": "cat-gamma"},
        )
        assert mismatch_send.status_code == 403
        assert mismatch_send.json()["error"]["code"] == "cat_identity_mismatch"
        assert len(chat_calls) == 0

        sent = self._post(
            client,
            "/api/cats/mail/send",
            payload,
            {**base_headers, "X-Cats-Call-Cat-Id": "cat-alpha"},
        )
        assert sent.status_code == 200, sent.text
        mail_id = sent.json()["mail_id"]

        mismatch_reply = self._post(
            client,
            "/api/cats/mail/reply",
            {"mail_id": mail_id, "from_cat_id": "cat-beta", "body": "wrong caller"},
            {**base_headers, "X-Cats-Call-Cat-Id": "cat-alpha"},
        )
        assert mismatch_reply.status_code == 403
        assert mismatch_reply.json()["error"]["code"] == "cat_identity_mismatch"
        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
        assert json.loads(row["external_id"])["status"] == "pending"

        matched_reply = self._post(
            client,
            "/api/cats/mail/reply",
            {"mail_id": mail_id, "from_cat_id": "cat-beta", "body": "verified caller"},
            {**base_headers, "X-Cats-Call-Cat-Id": "cat-beta"},
        )
        assert matched_reply.status_code == 200, matched_reply.text
        assert matched_reply.json()["woke_sender"] is True
        conn.close()

    def test_mutual_question_chain_derives_hops_and_blocks_seventh(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        for expected_hop in range(1, host.MAX_CAT_MAIL_HOPS + 1):
            sender, recipient = (
                ("cat-alpha", "cat-beta")
                if expected_hop % 2 == 1
                else ("cat-beta", "cat-alpha")
            )
            response = self._post(
                client,
                "/api/cats/mail/send",
                {
                    "from_cat_id": sender,
                    "to_cat_id": recipient,
                    "kind": "question",
                    "subject": f"Hop {expected_hop}",
                    "body": f"Question at hop {expected_hop}",
                },
            )
            assert response.status_code == 200, response.text
            mail_id = response.json()["mail_id"]
            row = dict(
                conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone()
            )
            meta = json.loads(row["external_id"])
            assert meta["hop_count"] == expected_hop
            assert f"| hop={expected_hop}]" in chat_calls[-1]["body"]["content"]

        rejected = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-beta",
                "kind": "question",
                "subject": "Hop 7",
                "body": "One hop too far",
            },
        )
        assert rejected.status_code == 400
        assert rejected.json()["error"]["code"] == "max_hops_exceeded"
        assert len(chat_calls) == host.MAX_CAT_MAIL_HOPS
        item_count = conn.execute("SELECT COUNT(*) FROM items").fetchone()[0]
        assert item_count == host.MAX_CAT_MAIL_HOPS
        conn.close()

    def test_inbox_filters_in_sql_before_limit(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        base_headers = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
            "X-Cats-Call-Cat-Id": "cat-alpha",
        }

        def _insert_mail(uid: str, from_cat: str, to_cat: str, created_at: str) -> None:
            meta = {
                "kind": "question",
                "from_cat_id": from_cat,
                "to_cat_id": to_cat,
                "subject": uid,
                "body": uid,
                "status": "pending",
                "reply_body": None,
                "from_run_id": None,
                "hop_count": 1,
                "created_at": created_at,
                "replied_at": None,
            }
            conn.execute(
                "INSERT INTO items (item_uid, cat_id, title, state, version, source, external_id, created_at, updated_at, terminal_at) "
                "VALUES (?, ?, ?, 'working', 2, ?, ?, ?, ?, NULL)",
                (
                    uid,
                    to_cat,
                    uid,
                    host._CAT_MAIL_SOURCE,
                    json.dumps(meta, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
                    created_at,
                    created_at,
                ),
            )
        _insert_mail("item-old-alpha", "cat-alpha", "cat-beta", "2026-01-01T00:00:00Z")
        for idx in range(510):
            _insert_mail(
                f"item-other-{idx}",
                "cat-gamma",
                "cat-beta",
                "2026-12-01T00:00:00Z",
            )
        conn.commit()

        inbox = client.get("/api/cats/mail/inbox?cat_id=cat-alpha", headers=base_headers)
        assert inbox.status_code == 200, inbox.text
        body = inbox.json()
        assert body["count"] == 1
        assert [item["mail_id"] for item in body["items"]] == ["item-old-alpha"]
        conn.close()

    def _seed_g3_item(
        self, conn, uid, cat_id, *, state="working", source=None, version=2, meta=None
    ):
        source = source or host._HANDOFF_SOURCE
        now = "2026-12-19T00:00:00Z"
        conn.execute(
            "INSERT INTO items (item_uid, cat_id, title, state, version, source, external_id, created_at, updated_at, terminal_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
            (
                uid,
                cat_id,
                uid,
                state,
                version,
                source,
                json.dumps(meta or {}, ensure_ascii=False),
                now,
                now,
            ),
        )
        conn.commit()

    def test_g3_collab_endpoints_require_call_cat_identity_and_filter_assignee(
        self, tmp_path, monkeypatch
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        base = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }
        self._seed_g3_item(conn, "handoff-alpha", "cat-alpha")
        self._seed_g3_item(conn, "handoff-beta", "cat-beta")
        self._seed_g3_item(
            conn, "todo-seed", "cat-alpha", state="planned", source=host._CAT_TODO_SOURCE
        )
        alpha = {**base, "X-Cats-Call-Cat-Id": "cat-alpha"}
        beta = {**base, "X-Cats-Call-Cat-Id": "cat-beta"}

        # Missing/empty X-Cats-Call-Cat-Id -> 403 on every G3 endpoint (incl. inbox).
        missing_cases = [
            client.get("/api/cats/mail/inbox?cat_id=cat-alpha", headers=base),
            client.get("/api/cats/handoff/items?assignee=cat-alpha", headers=base),
            client.post("/api/cats/handoff/items/handoff-alpha/cat-complete", json={}, headers=base),
            client.get("/api/cats/todos", headers=base),
            client.put("/api/cats/todos", json={"todos": []}, headers=base),
            client.get(
                "/api/cats/mail/inbox?cat_id=cat-alpha",
                headers={**base, "X-Cats-Call-Cat-Id": "  "},
            ),
        ]
        for response in missing_cases:
            assert response.status_code == 403, response.text
            assert response.json()["error"]["code"] == "missing_cat_identity"

        # Header must match query identity (inbox / assignee / todos?cat_id).
        assert client.get("/api/cats/mail/inbox?cat_id=cat-beta", headers=alpha).status_code == 403
        assert client.get("/api/cats/handoff/items?assignee=cat-beta", headers=alpha).status_code == 403
        assert client.get("/api/cats/todos?cat_id=cat-beta", headers=alpha).status_code == 403

        # Assignee list returns only that Cat's explicit handoff items.
        listed = client.get("/api/cats/handoff/items?assignee=cat-alpha", headers=alpha)
        assert listed.status_code == 200, listed.text
        listed_body = listed.json()
        assert [item["item_uid"] for item in listed_body["items"]] == ["handoff-alpha"]
        beta_listed = client.get("/api/cats/handoff/items?assignee=cat-beta", headers=beta)
        assert [item["item_uid"] for item in beta_listed.json()["items"]] == ["handoff-beta"]

        # Owner-wide list without assignee keeps existing contract (no header needed).
        owner_list = client.get("/api/cats/handoff/items", headers=base)
        assert owner_list.status_code == 200
        assert {item["item_uid"] for item in owner_list.json()["items"]} == {
            "handoff-alpha",
            "handoff-beta",
        }
        conn.close()

    def test_g3_cat_complete_enforces_assignee_actor_version_and_source(
        self, tmp_path, monkeypatch
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        base = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }
        alpha = {**base, "X-Cats-Call-Cat-Id": "cat-alpha"}
        beta = {**base, "X-Cats-Call-Cat-Id": "cat-beta"}
        self._seed_g3_item(conn, "handoff-alpha", "cat-alpha", version=2)
        self._seed_g3_item(conn, "handoff-other", "cat-alpha", version=2)
        self._seed_g3_item(conn, "not-handoff", "cat-alpha", source=host._CAT_MAIL_SOURCE)
        self._seed_g3_item(conn, "handoff-race", "cat-alpha", version=3)

        # A different Cat cannot complete someone else's item.
        forbidden = client.post(
            "/api/cats/handoff/items/handoff-alpha/cat-complete", json={}, headers=beta
        )
        assert forbidden.status_code == 403
        assert forbidden.json()["error"]["code"] == "forbidden_not_assignee"
        still_working = conn.execute(
            "SELECT state, version FROM items WHERE item_uid = 'handoff-alpha'"
        ).fetchone()
        assert tuple(still_working) == ("working", 2)

        # Assigned Cat succeeds; actor is passed as cat identity, state -> done.
        ok = client.post(
            "/api/cats/handoff/items/handoff-alpha/cat-complete",
            json={"expected_version": 2, "reason": "done by assigned cat"},
            headers=alpha,
        )
        assert ok.status_code == 200, ok.text
        item = ok.json()["item"]
        assert item["item_uid"] == "handoff-alpha"
        assert item["state"] == "done"
        assert item["version"] == 3

        # Repeat completion is idempotent even with an old expected_version.
        repeated = client.post(
            "/api/cats/handoff/items/handoff-alpha/cat-complete",
            json={"expected_version": 2},
            headers=alpha,
        )
        assert repeated.status_code == 200
        assert repeated.json()["item"]["state"] == "done"

        # Version conflict is rejected, no other actor can silently overwrite.
        conflict = client.post(
            "/api/cats/handoff/items/handoff-race/cat-complete",
            json={"expected_version": 1},
            headers=alpha,
        )
        assert conflict.status_code == 409
        assert conflict.json()["error"]["code"] == "version_conflict"

        not_handoff = client.post(
            "/api/cats/handoff/items/not-handoff/cat-complete", json={}, headers=alpha
        )
        assert not_handoff.status_code == 403
        assert not_handoff.json()["error"]["code"] == "not_handoff_item"

        missing = client.post(
            "/api/cats/handoff/items/no-such-item/cat-complete", json={}, headers=alpha
        )
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "item_not_found"
        conn.close()

    def test_g3_todos_are_isolated_by_cat_and_persisted_in_items_ledger(
        self, tmp_path, monkeypatch
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        base = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }
        alpha = {**base, "X-Cats-Call-Cat-Id": "cat-alpha"}
        beta = {**base, "X-Cats-Call-Cat-Id": "cat-beta"}

        initial = client.get("/api/cats/todos", headers=alpha)
        assert initial.status_code == 200
        assert initial.json() == {"cat_id": "cat-alpha", "todos": [], "count": 0}

        alpha_todos = [
            {"id": "t1", "content": "Inspect logs", "status": "completed", "activeForm": "Inspecting"},
            {"content": "Fix bug", "status": "in_progress"},
            {"content": "Ship", "status": "pending"},
            {"content": "Remove me", "status": "deleted"},
        ]
        put = client.put("/api/cats/todos", json={"todos": alpha_todos}, headers=alpha)
        assert put.status_code == 200, put.text
        body = put.json()
        assert body["cat_id"] == "cat-alpha"
        assert body["count"] == 3
        assert [todo["content"] for todo in body["todos"]] == [
            "Inspect logs",
            "Fix bug",
            "Ship",
        ]
        assert body["todos"][0]["status"] == "completed"
        assert body["todos"][0]["activeForm"] == "Inspecting"
        assert body["todos"][2]["id"] == "todo-3"

        rows = conn.execute(
            "SELECT item_uid, cat_id, source, external_id FROM items WHERE source = ? AND cat_id = ?",
            (host._CAT_TODO_SOURCE, "cat-alpha"),
        ).fetchall()
        assert len(rows) == 1
        stored_meta = json.loads(rows[0]["external_id"])
        assert [todo["content"] for todo in stored_meta["todos"]] == [
            "Inspect logs",
            "Fix bug",
            "Ship",
        ]
        restored = client.get("/api/cats/todos", headers=alpha)
        assert restored.status_code == 200
        assert restored.json()["todos"] == body["todos"]

        # Another Cat sees an empty list and writing it never touches cat-alpha.
        beta_empty = client.get("/api/cats/todos", headers=beta)
        assert beta_empty.status_code == 200
        assert beta_empty.json()["todos"] == []
        beta_put = client.put(
            "/api/cats/todos",
            json={"todos": [{"content": "Beta only", "status": "pending"}]},
            headers=beta,
        )
        assert beta_put.status_code == 200
        assert [todo["content"] for todo in beta_put.json()["todos"]] == ["Beta only"]
        alpha_after = client.get("/api/cats/todos", headers=alpha)
        assert [todo["content"] for todo in alpha_after.json()["todos"]] == [
            "Inspect logs",
            "Fix bug",
            "Ship",
        ]
        assert len(
            conn.execute(
                "SELECT * FROM items WHERE source = ? AND cat_id = ?",
                (host._CAT_TODO_SOURCE, "cat-alpha"),
            ).fetchall()
        ) == 1

        # Updating the same Cat reuses its ledger row (no orphan row buildup).
        replaced = client.put(
            "/api/cats/todos",
            json={"todos": [{"content": "Only one", "status": "pending"}]},
            headers=alpha,
        )
        assert replaced.status_code == 200
        assert replaced.json()["count"] == 1
        assert len(
            conn.execute(
                "SELECT * FROM items WHERE source = ? AND cat_id = ?",
                (host._CAT_TODO_SOURCE, "cat-alpha"),
            ).fetchall()
        ) == 1

        # Body cat_id must agree with the call identity.
        mismatch = client.put(
            "/api/cats/todos",
            json={"cat_id": "cat-beta", "todos": []},
            headers=alpha,
        )
        assert mismatch.status_code == 403
        assert mismatch.json()["error"]["code"] == "cat_identity_mismatch"

        # Invalid payloads are rejected 400 without clobbering existing todos.
        for bad_payload in (
            {"todos": "not-an-array"},
            {"todos": [{"content": "", "status": "pending"}]},
            {"todos": [{"content": "x", "status": "bogus"}]},
        ):
            bad = client.put("/api/cats/todos", json=bad_payload, headers=alpha)
            assert bad.status_code == 400, bad.text
            assert bad.json()["error"]["code"] == "invalid_todos"
        assert client.get("/api/cats/todos", headers=alpha).json()["count"] == 1
        conn.close()

    @pytest.mark.parametrize(
        "routes_runtime",
        [None, SimpleNamespace(_owner_session="not-callable")],
        ids=["missing-module", "non-callable"],
    )
    def test_mail_owner_session_fails_closed_with_503(
        self, tmp_path, monkeypatch, routes_runtime
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(
            monkeypatch, tmp_path, routes_runtime=routes_runtime
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        send_payload = {
            "from_cat_id": "cat-alpha",
            "to_cat_id": "cat-beta",
            "kind": "question",
            "subject": "Auth",
            "body": "fail closed",
        }
        for response in (
            client.post("/api/cats/mail/send", json=send_payload),
            client.post(
                "/api/cats/mail/reply",
                json={"mail_id": "x", "from_cat_id": "cat-beta", "body": "y"},
            ),
            client.get("/api/cats/mail/inbox?cat_id=cat-alpha"),
            client.get(
                "/api/cats/handoff/items?assignee=cat-alpha",
                headers={"X-Cats-Call-Cat-Id": "cat-alpha"},
            ),
            client.post(
                "/api/cats/handoff/items/item-x/cat-complete",
                json={},
                headers={"X-Cats-Call-Cat-Id": "cat-alpha"},
            ),
            client.get("/api/cats/todos", headers={"X-Cats-Call-Cat-Id": "cat-alpha"}),
            client.put(
                "/api/cats/todos",
                json={"todos": []},
                headers={"X-Cats-Call-Cat-Id": "cat-alpha"},
            ),
        ):
            assert response.status_code == 503
            assert response.json() == {"detail": "handoff_unavailable"}
        conn.close()

    # ------------------------------------------------------------------ #
    # Batch O3-F: G4 durable wake queue + G5 inbound connectors
    # ------------------------------------------------------------------ #
    def test_cat_mail_wake_queue_idempotent_retry_dead_cursor_and_restart(
        self, tmp_path
    ):
        db_path = tmp_path / "cats_host_state.db"
        clock = [1000.0]
        queue = host.CatMailWakeQueue(
            db_path,
            max_attempts=2,
            base_backoff_s=5.0,
            max_backoff_s=60.0,
            now_fn=lambda: clock[0],
        )
        assert queue.enqueue(
            "cat_mail:cat-beta:mail-1", "cat-beta", "cat_mail", {"content": "hi"}
        ) is True
        assert queue.enqueue(
            "cat_mail:cat-beta:mail-1", "cat-beta", "cat_mail", {"content": "hi"}
        ) is False
        seen = []
        assert queue.drain_once(lambda wake: seen.append(wake)) == 1
        assert seen[0]["wake_key"] == "cat_mail:cat-beta:mail-1"
        assert seen[0]["payload"] == {"content": "hi"}
        assert queue.get("cat_mail:cat-beta:mail-1")["status"] == "done"
        assert queue.cursor() == 1
        assert queue.drain_once(lambda wake: seen.append(wake)) == 0

        # Failure backs off, then dies after max_attempts; cursor stays monotonic.
        assert queue.enqueue("k-fail", "cat-beta", "cat_mail", {"content": "fail"}) is True
        calls = {"n": 0}

        def fail(_wake):
            calls["n"] += 1
            raise RuntimeError("wake offline")

        assert queue.drain_once(fail) == 1
        row = queue.get("k-fail")
        assert row["status"] == "pending"
        assert row["attempts"] == 1
        assert row["next_attempt_at"] == pytest.approx(1005.0)
        assert "wake offline" in row["last_error"]
        assert queue.drain_once(fail) == 0  # not due yet
        clock[0] = 1006.0
        assert queue.drain_once(fail) == 1
        row = queue.get("k-fail")
        assert row["status"] == "dead"
        assert row["attempts"] == 2
        assert calls["n"] == 2
        assert queue.cursor() >= int(row["id"])

        # A new queue over the same DB still sees pending rows after restart.
        assert queue.enqueue("k-restart", "cat-alpha", "cat_mail", {"content": "later"}) is True
        queue.close()
        reopened = host.CatMailWakeQueue(db_path, max_attempts=3, now_fn=lambda: clock[0])
        delivered = []
        assert reopened.drain_once(lambda wake: delivered.append(wake["wake_key"])) == 1
        assert delivered == ["k-restart"]
        assert reopened.get("k-restart")["status"] == "done"
        reopened.close()

    def test_wake_queue_scrubs_terminal_payload_and_prunes_finished_rows(self, tmp_path):
        db_path = tmp_path / "cats_host_state.db"
        clock = [1000.0]
        queue = host.CatMailWakeQueue(
            db_path,
            max_attempts=1,
            base_backoff_s=5.0,
            max_backoff_s=60.0,
            now_fn=lambda: clock[0],
        )
        secret_payload = {
            "content": "hello",
            "headers": {
                "authorization": "Bearer SECRET-TOKEN-123",
                "cookie": "cats_session=COOKIE-456",
                "x-cats-csrf": "CSRF-789",
                "origin": "http://127.0.0.1:18900",
            },
        }
        assert queue.enqueue("k-scrub-done", "cat-beta", "cat_mail", secret_payload) is True
        assert queue.drain_once(lambda wake: None) == 1
        assert queue.get("k-scrub-done")["status"] == "done"

        assert queue.enqueue("k-scrub-dead", "cat-beta", "cat_mail", secret_payload) is True

        def _fail(_wake):
            raise RuntimeError("offline")

        assert queue.drain_once(_fail) == 1
        assert queue.get("k-scrub-dead")["status"] == "dead"

        conn = sqlite3.connect(db_path)
        try:
            rows = conn.execute(
                "SELECT wake_key, payload_json FROM cat_mail_wakes ORDER BY id"
            ).fetchall()
        finally:
            conn.close()
        assert len(rows) == 2
        for _wake_key, raw_payload in rows:
            assert "SECRET-TOKEN-123" not in raw_payload
            assert "COOKIE-456" not in raw_payload
            assert "CSRF-789" not in raw_payload
            assert "Bearer" not in raw_payload
            assert '"headers"' not in raw_payload
            decoded = json.loads(raw_payload)
            assert decoded["content"] == "hello"
        db_bytes = db_path.read_bytes()
        assert b"SECRET-TOKEN-123" not in db_bytes
        assert b"COOKIE-456" not in db_bytes
        wal_path = db_path.with_name(db_path.name + "-wal")
        if wal_path.exists():
            wal_bytes = wal_path.read_bytes()
            assert b"SECRET-TOKEN-123" not in wal_bytes
            assert b"CSRF-789" not in wal_bytes

        # A pending row stays intact regardless of age; old terminal rows are pruned.
        assert queue.enqueue("k-pending", "cat-beta", "cat_mail", secret_payload) is True
        clock[0] = 1000.0 + 8 * 86400.0
        assert queue.prune_finished(older_than_sec=7 * 86400) == 2
        assert queue.get("k-scrub-done") is None
        assert queue.get("k-scrub-dead") is None
        assert queue.get("k-pending")["status"] == "pending"
        queue.close()

    def test_wake_queue_bare_string_terminal_does_not_retain_plaintext(self, tmp_path):
        db_path = tmp_path / "cats_host_state.db"
        queue = host.CatMailWakeQueue(db_path, max_attempts=1)
        secret = "BARE-STRING-SECRET-999"
        assert queue.enqueue("k-bare-done", "cat-beta", "cat_mail", secret) is True
        pending = queue.get("k-bare-done")
        assert pending["payload"] == {"content": secret}

        assert queue.drain_once(lambda wake: None) == 1
        assert queue.enqueue("k-bare-dead", "cat-beta", "cat_mail", secret) is True

        def _fail(_wake):
            raise RuntimeError("offline")

        assert queue.drain_once(_fail) == 1
        assert queue.get("k-bare-done")["status"] == "done"
        assert queue.get("k-bare-dead")["status"] == "dead"
        conn = sqlite3.connect(db_path)
        try:
            rows = conn.execute(
                "SELECT wake_key, payload_json FROM cat_mail_wakes ORDER BY id"
            ).fetchall()
        finally:
            conn.close()
        assert len(rows) == 2
        for _key, raw_payload in rows:
            assert secret not in raw_payload
            assert json.loads(raw_payload) == {}
        assert secret.encode() not in db_path.read_bytes()
        queue.close()

    def test_wake_drainer_prunes_finished_rows_on_start_and_periodically(self, tmp_path):
        clock = [1000.0]
        queue = host.CatMailWakeQueue(tmp_path / "state.db", max_attempts=1, now_fn=lambda: clock[0])
        assert queue.enqueue("k-start-done", "cat-beta", "cat_mail", {"content": "old"}) is True
        assert queue.drain_once(lambda wake: None) == 1
        clock[0] += 8 * 86400.0
        prune_calls = []
        original_prune = queue.prune_finished

        def counted_prune(older_than_sec=7 * 86400):
            prune_calls.append(older_than_sec)
            return original_prune(older_than_sec)

        queue.prune_finished = counted_prune

        async def _run():
            drainer = host._CatMailWakeDrainer(
                queue,
                lambda wake: None,
                interval_s=0.01,
                prune_interval_s=0.03,
            )
            drainer.start()
            await asyncio.sleep(0.02)
            assert queue.get("k-start-done") is None
            assert len(prune_calls) >= 1

            assert queue.enqueue("k-periodic-done", "cat-beta", "cat_mail", {"content": "later"}) is True
            await asyncio.sleep(0.03)
            assert queue.get("k-periodic-done")["status"] == "done"
            clock[0] += 8 * 86400.0
            await asyncio.sleep(0.1)
            assert queue.get("k-periodic-done") is None
            assert len(prune_calls) >= 2
            await drainer.stop()

        asyncio.run(_run())
        queue.close()

    def test_cat_mail_async_mode_queues_wake_without_inline_call(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = self._install(monkeypatch, tmp_path)
        monkeypatch.setenv("CATS_MAIL_WAKE_ASYNC", "1")
        client = TestClient(wrapped, raise_server_exceptions=False)
        headers = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }
        sent = self._post(
            client,
            "/api/cats/mail/send",
            {
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-beta",
                "kind": "question",
                "subject": "Async queue",
                "body": "Queue this wake",
            },
            headers,
        )
        assert sent.status_code == 200, sent.text
        body = sent.json()
        assert body["status"] == "sent"
        assert body["wake_status"] == "queued"
        assert chat_calls == []
        wake = wrapped.wake_queue.get(f"cat_mail:cat-beta:{body['mail_id']}")
        assert wake is not None
        assert wake["status"] == "pending"
        # B2: credentials must not be persisted; the row only carries a marker
        # and the real headers live in the bounded in-process LRU.
        assert "headers" not in wake["payload"]
        headers_ref = wake["payload"]["headers_ref"]
        assert headers_ref == f"cat_mail:cat-beta:{body['mail_id']}"
        in_memory = wrapped.wake_queue.get_wake_headers(headers_ref)
        assert in_memory is not None
        assert in_memory["authorization"] == "Bearer test-token"
        assert in_memory["x-cats-csrf"] == "csrf-123"
        with sqlite3.connect(tmp_path / "data" / "cats_host_state.db") as raw_conn:
            raw_payload = raw_conn.execute(
                "SELECT payload_json FROM cat_mail_wakes WHERE wake_key = ?",
                (headers_ref,),
            ).fetchone()[0]
        assert "Bearer test-token" not in raw_payload
        assert "csrf-123" not in raw_payload
        assert "authorization" not in raw_payload.lower()
        assert "cookie" not in raw_payload.lower()
        assert "csrf" not in raw_payload.lower()

        # Manual drain path is covered by CatMailWakeQueue tests; async mode left it pending.
        conn.close()

    def test_feishu_events_verification_idempotency_and_missing_cat(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(monkeypatch, tmp_path)
        company_now = "2026-12-19T00:00:00Z"
        meta = {
            "connector_type": "feishu",
            "label": "Feishu",
            "enabled": True,
            "config": {
                "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/token-1",
                "verification_token": "verify-secret",
                "allow_all_senders": True,
            },
            "created_at": company_now,
            "updated_at": company_now,
        }
        conn.execute(
            "INSERT INTO items (item_uid, cat_id, title, state, version, source, external_id, created_at, updated_at, terminal_at) "
            "VALUES (?, ?, ?, 'planned', 1, 'cat_connector', ?, ?, ?, NULL)",
            ("conn-feishu-1", "cat-alpha", "Feishu", json.dumps(meta), company_now, company_now),
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        url = "/api/cats/cat-alpha/connectors/feishu/events"

        wrong = client.post(
            url,
            json={"type": "url_verification", "challenge": "ping-1", "token": "wrong"},
        )
        assert wrong.status_code == 403, wrong.text
        assert wrong.json()["error"]["code"] == "invalid_verification_token"

        # R-B: non-ASCII tokens must fail closed with 403, never TypeError/500.
        non_ascii_wrong = client.post(
            url,
            json={"type": "url_verification", "challenge": "ping-cn", "token": "中文令牌"},
        )
        assert non_ascii_wrong.status_code == 403, non_ascii_wrong.text
        assert non_ascii_wrong.json()["error"]["code"] == "invalid_verification_token"

        challenge = client.post(
            url,
            json={"type": "url_verification", "challenge": "ping-1", "token": "verify-secret"},
        )
        assert challenge.status_code == 200, challenge.text
        assert challenge.json() == {"challenge": "ping-1"}

        event_payload = {
            "schema": "2.0",
            "header": {
                "event_id": "evt-001",
                "event_type": "im.message.receive_v1",
                "token": "verify-secret",
            },
            "event": {
                "sender": {"sender_id": {"open_id": "ou_sender_1"}},
                "message": {"chat_id": "oc_chat_1", "content": "hello"},
            },
        }
        first = client.post(url, json=event_payload)
        assert first.status_code == 200, first.text
        assert first.json()["status"] == "queued"
        duplicate = client.post(url, json=event_payload)
        assert duplicate.status_code == 200, duplicate.text
        assert duplicate.json() == {"status": "duplicate"}
        wake = wrapped.wake_queue.get("feishu:cat-alpha:evt-001")
        assert wake is not None
        assert wake["cat_id"] == "cat-alpha"
        assert wake["source"] == "feishu"
        assert wake["payload"]["event_id"] == "evt-001"
        assert wake["payload"]["event_type"] == "im.message.receive_v1"
        assert wake["payload"]["sender_id"] == "ou_sender_1"
        assert wake["payload"]["chat_id"] == "oc_chat_1"
        assert wake["payload"]["received_at"]
        assert "hello" in wake["payload"]["content"]
        assert "headers" not in wake["payload"]
        assert wrapped.wake_queue.count() == 1

        state_db = tmp_path / "data" / "cats_host_state.db"
        raw_conn = sqlite3.connect(state_db)
        try:
            raw_payload = raw_conn.execute(
                "SELECT payload_json FROM cat_mail_wakes WHERE wake_key = ?",
                ("feishu:cat-alpha:evt-001",),
            ).fetchone()[0]
        finally:
            raw_conn.close()
        assert "verify-secret" not in raw_payload
        assert '"token"' not in raw_payload
        assert '"schema"' not in raw_payload
        assert "Bearer" not in raw_payload

        # A non-ASCII configured token also verifies without raising 500.
        meta["config"]["verification_token"] = "中文令牌"
        conn.execute(
            "UPDATE items SET external_id = ? WHERE item_uid = ?",
            (json.dumps(meta), "conn-feishu-1"),
        )
        cn_ok = client.post(
            url,
            json={"type": "url_verification", "challenge": "ping-cn-ok", "token": "中文令牌"},
        )
        assert cn_ok.status_code == 200, cn_ok.text
        assert cn_ok.json() == {"challenge": "ping-cn-ok"}
        cn_bad = client.post(
            url,
            json={"type": "url_verification", "challenge": "ping-cn-bad", "token": "错误令牌"},
        )
        assert cn_bad.status_code == 403, cn_bad.text

        missing = client.post(
            "/api/cats/cat-missing/connectors/feishu/events",
            json={"schema": "2.0", "header": {"event_id": "evt-x", "token": "verify-secret"}},
        )
        assert missing.status_code == 404, missing.text
        assert missing.json()["error"]["code"] == "cat_not_found"
        conn.close()

    def test_feishu_events_without_token_require_explicit_inbound_switch(
        self, tmp_path, monkeypatch
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(monkeypatch, tmp_path)
        monkeypatch.delenv("CATS_FEISHU_INBOUND_ENABLED", raising=False)
        monkeypatch.delenv("CATS_FEISHU_EVENTS_ENABLED", raising=False)
        client = TestClient(wrapped, raise_server_exceptions=False)
        closed = client.post(
            "/api/cats/cat-alpha/connectors/feishu/events",
            json={"schema": "2.0", "header": {"event_id": "evt-closed"}},
        )
        assert closed.status_code == 403
        assert closed.json()["error"]["code"] == "feishu_inbound_disabled"

        # Connector validation accepts verification_token/inbound_enabled and masks the token.
        config, error = host._validate_connector_config(
            "feishu",
            {
                "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/token-1",
                "verification_token": "abcdef123456",
                "inbound_enabled": True,
            },
        )
        assert error is None and config is not None
        assert config["verification_token"] == "abcdef123456"
        assert config["inbound_enabled"] is True
        masked = host._masked_connector_config("feishu", config)
        assert masked["verification_token"].startswith("***")
        conn.close()

    def test_qq_mail_fetch_unread_sync_idempotent_and_no_network_without_credentials(
        self, tmp_path, monkeypatch
    ):
        queue = host.CatMailWakeQueue(tmp_path / "state.db")
        fake_unread = [
            {"uid": "101", "message_id": "<m101@qq.com>", "subject": "Hello"},
            {"UID": "102", "Message-ID": "<m102@qq.com>"},
        ]
        first = host._qq_mail_fetch_unread_sync(
            {"email": "cat@qq.com", "auth_code": "code"},
            fetch_fn=lambda cfg: fake_unread,
            wake_queue=queue,
            cat_id="cat-alpha",
        )
        assert [item["wake_key"] for item in first] == [
            "qq_mail:cat-alpha:101",
            "qq_mail:cat-alpha:102",
        ]
        assert all(item["enqueued"] for item in first)
        second = host._qq_mail_fetch_unread_sync(
            {"email": "cat@qq.com", "auth_code": "code"},
            fetch_fn=lambda cfg: fake_unread,
            wake_queue=queue,
            cat_id="cat-alpha",
        )
        assert all(not item["enqueued"] for item in second)
        assert queue.count() == 2
        assert queue.get("qq_mail:cat-alpha:101")["payload"]["message_id"] == "<m101@qq.com>"

        # Injectable fake IMAP client (factory returning an imaplib-like object).
        class _FakeImap:
            def login(self, user, password):
                return "OK", [b"logged in"]

            def select(self, mailbox, readonly=False):
                return "OK", [b"1"]

            def uid(self, command, *args):
                if command == "search":
                    return "OK", [b"201 202"]
                return "OK", [(b"header", f"Message-ID: <m{args[0]}@qq.com>\r\nSubject: Unread\n".encode())]

            def logout(self):
                return "BYE", []

        client_rows = host._qq_mail_fetch_unread_sync(
            {"email": "cat@qq.com", "auth_code": "code"},
            fetch_fn=lambda *a, **k: _FakeImap(),
            wake_queue=queue,
            cat_id="cat-beta",
        )
        assert [item["wake_key"] for item in client_rows] == [
            "qq_mail:cat-beta:201",
            "qq_mail:cat-beta:202",
        ]
        assert queue.count() == 4
        assert queue.get("qq_mail:cat-beta:202")["payload"]["message_id"] == "<m202@qq.com>"

        # Missing credentials must return immediately without touching IMAP.
        import imaplib

        def _boom(*_a, **_kw):
            raise AssertionError("network/IMAP must not be touched without credentials")

        monkeypatch.setattr(imaplib, "IMAP4_SSL", _boom)
        assert host._qq_mail_fetch_unread_sync(
            {"email": "", "auth_code": ""}, fetch_fn=None, wake_queue=queue, cat_id="cat-alpha"
        ) == []
        queue.close()

    def test_wake_drainer_starts_and_stops_cleanly_with_lifespan(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = self._install(monkeypatch, tmp_path)
        drainer = wrapped.wake_drainer
        assert not drainer.running
        with TestClient(wrapped) as client:
            assert drainer.running
            resp = client.get("/")
            assert resp.status_code in (200, 404)
        assert not drainer.running
        assert drainer._task is None
        conn.close()


async def _await_sync(op, conn):
    return op(conn)


class TestHandoffSecurityAndWorktreeOverride:
    def _install_fastapi_fake_cats(self, monkeypatch, tmp_path, *, routes_runtime):
        from fastapi import FastAPI

        app = FastAPI()

        def _create_app(config, *, runtime):
            return app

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
        fake_items_store = SimpleNamespace(
            create_item=lambda *a, **kw: {"item_uid": "i-1"},
            transition_item=lambda *a, **kw: {},
        )
        fake_cats_pkg = SimpleNamespace(
            auth=fake_auth,
            app=fake_cats_app,
            items_store=fake_items_store,
        )
        monkeypatch.setitem(sys.modules, "cats", fake_cats_pkg)
        monkeypatch.setitem(sys.modules, "cats.auth", fake_auth)
        monkeypatch.setitem(sys.modules, "cats.app", fake_cats_app)
        monkeypatch.setitem(sys.modules, "cats.items_store", fake_items_store)
        if routes_runtime is None:
            monkeypatch.delitem(sys.modules, "cats.routes_runtime", raising=False)
        else:
            monkeypatch.setitem(sys.modules, "cats.routes_runtime", routes_runtime)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        return host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )

    @pytest.mark.parametrize(
        "routes_runtime",
        [None, SimpleNamespace(_owner_session="not-callable")],
        ids=["missing-module", "non-callable"],
    )
    def test_handoff_owner_session_fails_closed_with_503(
        self, tmp_path, monkeypatch, routes_runtime
    ):
        from fastapi.testclient import TestClient

        app = self._install_fastapi_fake_cats(
            monkeypatch, tmp_path, routes_runtime=routes_runtime
        )
        client = TestClient(app, raise_server_exceptions=False)
        response = client.get("/api/cats/handoff/items")

        assert response.status_code == 503
        assert response.json() == {"detail": "handoff_unavailable"}

    def test_chat_middleware_stores_valid_override_and_strips_body_field(self, tmp_path):
        override_dir = tmp_path / "wt-override"
        override_dir.mkdir()
        raw = json.dumps(
            {
                "content": "work in worktree",
                "client_message_id": "client-msg-1",
                "workspace_path_override": str(override_dir),
            }
        ).encode("utf-8")
        overrides = host._WorkspacePathOverrideStore()
        captured: dict = {}
        sent: list[dict] = []

        async def downstream(scope, receive, send):
            message = await receive()
            captured["body"] = json.loads(message["body"].decode("utf-8"))
            captured["content_length"] = dict(scope["headers"]).get(b"content-length")
            await send({"type": "http.response.start", "status": 201, "headers": []})
            await send({"type": "http.response.body", "body": b"{}", "more_body": False})

        incoming = [{"type": "http.request", "body": raw, "more_body": False}]

        async def receive():
            return incoming.pop(0) if incoming else {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)

        scope = {
            "type": "http",
            "method": "POST",
            "path": "/api/cats/cat-alpha/chat",
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(raw)).encode("ascii")),
            ],
        }
        handled = asyncio.run(
            host._handle_chat_workspace_override(
                downstream, scope, receive, send, overrides, authenticate=lambda _scope: True
            )
        )

        assert handled is True
        assert captured["body"] == {
            "content": "work in worktree",
            "client_message_id": "client-msg-1",
        }
        assert b"workspace_path_override" not in json.dumps(captured["body"]).encode()
        assert captured["content_length"] == str(len(json.dumps(captured["body"]).encode("utf-8"))).encode("ascii")
        assert overrides.lookup("cat-alpha", "client-msg-1") == str(override_dir.resolve())
        assert sent[0]["status"] == 201

    def test_chat_middleware_rejects_missing_override_directory(self, tmp_path):
        raw = json.dumps(
            {
                "content": "work",
                "client_message_id": "client-msg-2",
                "workspace_path_override": str(tmp_path / "does-not-exist"),
            }
        ).encode("utf-8")
        overrides = host._WorkspacePathOverrideStore()
        downstream_called = False
        sent: list[dict] = []

        async def downstream(scope, receive, send):
            nonlocal downstream_called
            downstream_called = True

        incoming = [{"type": "http.request", "body": raw, "more_body": False}]

        async def receive():
            return incoming.pop(0) if incoming else {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)

        scope = {
            "type": "http",
            "method": "POST",
            "path": "/api/cats/cat-alpha/chat",
            "headers": [(b"content-type", b"application/json")],
        }
        asyncio.run(
            host._handle_chat_workspace_override(
                downstream, scope, receive, send, overrides, authenticate=lambda _scope: True
            )
        )

        assert downstream_called is False
        assert sent[0]["status"] == 400
        body = json.loads(sent[1]["body"].decode("utf-8"))
        assert body["error"]["code"] == "invalid_workspace_path_override"
        assert overrides.lookup("cat-alpha", "client-msg-2") is None

    def test_chat_middleware_strips_session_scope_and_binds_without_leaking(self, tmp_path):
        raw = json.dumps(
            {
                "content": "work in group",
                "client_message_id": "client-scope-1",
                "session_scope": "group:g1",
            }
        ).encode("utf-8")
        overrides = host._WorkspacePathOverrideStore()
        session_scopes = host._SessionScopeStore()
        captured: dict = {}
        sent: list[dict] = []

        async def downstream(scope, receive, send):
            message = await receive()
            captured["body"] = json.loads(message["body"].decode("utf-8"))
            captured["content_length"] = dict(scope["headers"]).get(b"content-length")
            await send({"type": "http.response.start", "status": 201, "headers": []})
            await send({"type": "http.response.body", "body": b"{}", "more_body": False})

        incoming = [{"type": "http.request", "body": raw, "more_body": False}]

        async def receive():
            return incoming.pop(0) if incoming else {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)

        scope = {
            "type": "http",
            "method": "POST",
            "path": "/api/cats/cat-alpha/chat",
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(raw)).encode("ascii")),
            ],
        }
        handled = asyncio.run(
            host._handle_chat_workspace_override(
                downstream,
                scope,
                receive,
                send,
                overrides,
                session_scopes,
                authenticate=lambda _scope: True,
            )
        )

        assert handled is True
        assert captured["body"] == {
            "content": "work in group",
            "client_message_id": "client-scope-1",
        }
        assert captured["content_length"] == str(
            len(json.dumps(captured["body"]).encode("utf-8"))
        ).encode("ascii")
        assert session_scopes.lookup("cat-alpha", "client-scope-1") == "group:g1"
        # Scope bindings never leak to another Cat or another client message.
        assert session_scopes.lookup("cat-beta", "client-scope-1") is None
        assert session_scopes.lookup("cat-alpha", "client-scope-2") is None

    @pytest.mark.parametrize(
        ("raw_scope", "expected"),
        [
            ("private", "private"),
            ("mail", "mail"),
            # F7: exact connector scope is legal and preserved (connector wake payloads).
            ("connector", "connector"),
            ("  connector  ", "connector"),
            ("connector:x", "private"),
            ("group:g1", "group:g1"),
            ("auto:a1", "auto:a1"),
            ("  group:g2  ", "group:g2"),
            ("", "private"),
            (None, "private"),
            ("group:", "private"),
            ("auto:", "private"),
            ("group:../escape", "private"),
            ("group:g1/../../x", "private"),
            ("group:g1\\..\\x", "private"),
            ("group:g1\x00mail", "private"),
            ("group:g1;rm -rf", "private"),
            ("group:g1\nmail", "private"),
            ("unknown:x", "private"),
            ("x" * 129, "private"),
            # F1: frozen hashes shared byte-for-byte with TS CatsAgentHostRunnerScope.test.ts
            ("group:g 1", "group:h_136c8832aa05975f"),
            ("group:研发 1号", "group:h_4990afc1f9a81394"),
            ("  group:研发 1号  ", "group:h_4990afc1f9a81394"),
            ("group:" + "x" * 200, "group:h_aa20c23e32018340"),
            ("auto:" + "a" * 200, "auto:h_c2a908d98f5df987"),
            ("auto:auto 中文", "auto:h_7c1d729274617d9b"),
        ],
    )
    def test_normalize_session_scope_fails_closed_and_hashes_legal_ids(
        self, raw_scope, expected
    ):
        assert host._normalize_session_scope(raw_scope) == expected
        # Hash encoding stays distinct from private and from the raw unsafe id.
        if ":h_" in expected:
            assert expected != "private"
            assert expected != raw_scope
            assert len(expected.split(":h_", 1)[1]) == 16

    def test_executor_resolves_session_scope_by_run_and_never_leaks(self, tmp_path):
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE cats (cat_id TEXT, display_name TEXT)")
        conn.execute("CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT)")
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT, cat_id TEXT, run_id TEXT, "
            "role TEXT, client_message_id TEXT, content TEXT, created_at TEXT)"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
        conn.executemany(
            "INSERT INTO cat_chat_messages VALUES (?, 'cat-1', ?, 'user', ?, 'hi', '2026-01-01')",
            [
                ("m-1", "run-group", "client-1"),
                ("m-2", "run-private", "client-2"),
                ("m-3", "run-auto", "client-3"),
                ("m-4", "run-item", "client-4"),
            ],
        )
        conn.execute("INSERT INTO cat_runs VALUES ('run-item', 'cat-1', 'item-mail-1')")
        session_scopes = host._SessionScopeStore()
        session_scopes.remember("cat-1", "client-1", "group:g1")
        session_scopes.remember("cat-1", "client-3", "auto:a1")
        session_scopes.remember("cat-1", None, "mail", item_uid="item-mail-1")

        recorded_streams: list[dict] = []

        class _RecordingClient(_FakeAgentHostHttpClient):
            def stream(self, method, url, headers=None, json=None):
                recorded_streams.append({"method": method, "url": url, "json": json})
                return _FakeStreamResponse(
                    status_code=200,
                    lines=['{"type": "result", "status": "completed", "text": "done"}'],
                )

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok",
            trace_store=host.RunTraceStore(tmp_path / "traces.db"),
            client_factory=lambda: _RecordingClient(),
            session_scopes=session_scopes,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "hi"}],
            system_prompt="",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )
        for run_id in ("run-group", "run-private", "run-auto", "run-item"):
            run_ctx = SimpleNamespace(
                run_id=run_id,
                cat_id="cat-1",
                generation=1,
                token=None,
                emit_delta=None,
                conn=conn,
            )
            assert executor(run_ctx, turn) == "done"

        assert [call["json"]["session_scope"] for call in recorded_streams] == [
            "group:g1",
            "private",
            "auto:a1",
            "mail",
        ]
        # Resolved scopes are pinned onto the run dimension for retries/generations.
        assert session_scopes.lookup("cat-1", None, run_id="run-group") == "group:g1"
        assert session_scopes.lookup("cat-1", None, run_id="run-private") is None
        assert session_scopes.lookup("cat-1", None, run_id="run-auto") == "auto:a1"
        conn.close()

    def test_executor_applies_override_only_to_matching_run_without_changing_binding(self, tmp_path):
        conn = sqlite3.connect(":memory:")
        conn.execute(
            "CREATE TABLE cat_workspace_bindings (binding_id TEXT, cat_id TEXT, repo_path TEXT, created_at TEXT)"
        )
        conn.execute("CREATE TABLE cats (cat_id TEXT, display_name TEXT)")
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT, cat_id TEXT, run_id TEXT, "
            "role TEXT, client_message_id TEXT, content TEXT, created_at TEXT)"
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings VALUES ('bind-1', 'cat-1', 'D:\\Temp\\global-ws', '2026-01-01')"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
        conn.execute(
            "INSERT INTO cat_chat_messages VALUES ('m-1', 'cat-1', 'run-1', 'user', 'client-1', 'hi', '2026-01-01')"
        )
        override_dir = tmp_path / "isolated-wt"
        override_dir.mkdir()
        overrides = host._WorkspacePathOverrideStore()
        overrides.remember("cat-1", "client-1", str(override_dir.resolve()))

        recorded_streams: list[dict] = []
        fake_resp = _FakeStreamResponse(
            status_code=200,
            lines=['{"type": "result", "status": "completed", "text": "done"}'],
        )

        class _RecordingClient(_FakeAgentHostHttpClient):
            def stream(self, method, url, headers=None, json=None):
                recorded_streams.append({"method": method, "url": url, "json": json})
                return fake_resp

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok",
            trace_store=host.RunTraceStore(tmp_path / "traces.db"),
            client_factory=lambda: _RecordingClient(),
            workspace_overrides=overrides,
        )
        run_ctx = SimpleNamespace(
            run_id="run-1",
            cat_id="cat-1",
            generation=1,
            token=None,
            emit_delta=None,
            conn=conn,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "hi"}],
            system_prompt="",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )

        answer = executor(run_ctx, turn)

        assert answer == "done"
        assert recorded_streams[0]["json"]["workspace_path"] == str(override_dir.resolve())
        binding = conn.execute(
            "SELECT repo_path FROM cat_workspace_bindings WHERE cat_id = 'cat-1'"
        ).fetchone()
        assert binding[0] == "D:\\Temp\\global-ws"
        conn.close()

    def test_executor_falls_back_to_global_binding_after_override_worktree_deleted(self, tmp_path):
        conn = sqlite3.connect(":memory:")
        conn.execute(
            "CREATE TABLE cat_workspace_bindings (binding_id TEXT, cat_id TEXT, repo_path TEXT, created_at TEXT)"
        )
        conn.execute("CREATE TABLE cats (cat_id TEXT, display_name TEXT)")
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT, cat_id TEXT, run_id TEXT, "
            "role TEXT, client_message_id TEXT, content TEXT, created_at TEXT)"
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings VALUES ('bind-1', 'cat-1', 'D:\\Temp\\global-ws', '2026-01-01')"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
        conn.execute(
            "INSERT INTO cat_chat_messages VALUES ('m-1', 'cat-1', 'run-1', 'user', 'client-1', 'hi', '2026-01-01')"
        )
        override_dir = tmp_path / "archived-wt"
        override_dir.mkdir()
        resolved_override = str(override_dir.resolve())
        overrides = host._WorkspacePathOverrideStore()
        overrides.remember(
            "cat-1",
            "client-1",
            resolved_override,
            run_id="run-1",
            item_uid="item-1",
        )
        override_dir.rmdir()

        assert overrides.lookup("cat-1", "client-1") is None
        assert overrides.lookup("cat-1", None, run_id="run-1") is None
        assert overrides.lookup("cat-1", None, item_uid="item-1") is None
        assert overrides.lookup_item("cat-1", "item-1") is None
        assert overrides.lookup("cat-1", "unseen-session") is None

        recorded_streams: list[dict] = []
        fake_resp = _FakeStreamResponse(
            status_code=200,
            lines=['{"type": "result", "status": "completed", "text": "done"}'],
        )

        class _RecordingClient(_FakeAgentHostHttpClient):
            def stream(self, method, url, headers=None, json=None):
                recorded_streams.append({"method": method, "url": url, "json": json})
                return fake_resp

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok",
            trace_store=host.RunTraceStore(tmp_path / "traces.db"),
            client_factory=lambda: _RecordingClient(),
            workspace_overrides=overrides,
        )
        run_ctx = SimpleNamespace(
            run_id="run-1",
            cat_id="cat-1",
            generation=1,
            token=None,
            emit_delta=None,
            conn=conn,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "hi"}],
            system_prompt="",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )

        answer = executor(run_ctx, turn)

        assert answer == "done"
        assert recorded_streams[0]["json"]["workspace_path"] == "D:\\Temp\\global-ws"
        conn.close()

    def test_override_store_refreshes_session_ttl_on_valid_lookup(self, tmp_path, monkeypatch):
        override_dir = tmp_path / "ttl-wt"
        override_dir.mkdir()
        resolved_override = str(override_dir.resolve())
        clock = [1000.0]
        monkeypatch.setattr(host.time, "monotonic", lambda: clock[0])
        store = host._WorkspacePathOverrideStore(ttl_s=10)
        store.remember("cat-1", "client-1", resolved_override)

        clock[0] = 1006.0
        assert store.lookup("cat-1", "unseen-1") == resolved_override
        # Original expiry was 1010; the valid session hit at 1006 must renew it to 1016.
        clock[0] = 1013.0
        assert store.lookup("cat-1", "unseen-2") == resolved_override
        # Still bounded by TTL: after the renewed expiry the session is pruned.
        clock[0] = 1100.0
        assert store.lookup("cat-1", "unseen-3") is None

    def test_override_store_binds_run_item_session_and_clears_by_cat(self, tmp_path):
        override_dir = tmp_path / "bound-wt"
        override_dir.mkdir()
        override_path = str(override_dir.resolve())
        store = host._WorkspacePathOverrideStore()
        store.remember(
            "cat-1",
            "client-1",
            override_path,
            run_id="run-1",
            item_uid="item-1",
        )

        assert store.lookup("cat-1", "client-1") == override_path
        assert store.lookup("cat-1", None, run_id="run-1") == override_path
        assert store.lookup("cat-1", None, item_uid="item-1") == override_path
        assert store.lookup_item("cat-1", "item-1") == override_path
        assert store.lookup("cat-1", "unseen-client") == override_path
        # Non-matching Cat must never inherit another Cat's active worktree override.
        assert store.lookup("cat-2", "unseen-client") is None

        store.clear("cat-1")
        assert store.lookup("cat-1", "client-1") is None
        assert store.lookup("cat-1", None, run_id="run-1") is None
        assert store.lookup_item("cat-1", "item-1") is None

    def test_executor_reuses_worktree_override_for_followup_turns(self, tmp_path):
        conn = sqlite3.connect(":memory:")
        conn.execute(
            "CREATE TABLE cat_workspace_bindings (binding_id TEXT, cat_id TEXT, repo_path TEXT, created_at TEXT)"
        )
        conn.execute("CREATE TABLE cats (cat_id TEXT, display_name TEXT)")
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT, cat_id TEXT, run_id TEXT, "
            "role TEXT, client_message_id TEXT, content TEXT, created_at TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT)"
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings VALUES ('bind-1', 'cat-1', 'D:\\Temp\\global-ws', '2026-01-01')"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
        conn.executemany(
            "INSERT INTO cat_chat_messages VALUES (?, 'cat-1', ?, 'user', ?, 'hi', '2026-01-01')",
            [
                ("m-1", "run-1", "client-1"),
                ("m-2", "run-2", "client-2"),
                ("m-3", "run-3", "client-3"),
            ],
        )
        conn.execute("INSERT INTO cat_runs VALUES ('run-1', 'cat-1', 'item-1')")
        conn.execute("INSERT INTO cat_runs VALUES ('run-2', 'cat-1', 'item-1')")
        conn.execute("INSERT INTO cat_runs VALUES ('run-3', 'cat-1', 'item-other')")
        override_dir = tmp_path / "isolated-wt"
        override_dir.mkdir()
        overrides = host._WorkspacePathOverrideStore()
        overrides.remember("cat-1", "client-1", str(override_dir.resolve()))

        recorded_streams: list[dict] = []

        class _RecordingClient(_FakeAgentHostHttpClient):
            def stream(self, method, url, headers=None, json=None):
                recorded_streams.append({"method": method, "url": url, "json": json})
                return _FakeStreamResponse(
                    status_code=200,
                    lines=['{"type": "result", "status": "completed", "text": "done"}'],
                )

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok",
            trace_store=host.RunTraceStore(tmp_path / "traces.db"),
            client_factory=lambda: _RecordingClient(),
            workspace_overrides=overrides,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "hi"}],
            system_prompt="",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )
        for run_id in ("run-1", "run-2", "run-3"):
            run_ctx = SimpleNamespace(
                run_id=run_id,
                cat_id="cat-1",
                generation=1,
                token=None,
                emit_delta=None,
                conn=conn,
            )
            assert executor(run_ctx, turn) == "done"

        assert [call["json"]["workspace_path"] for call in recorded_streams] == [
            str(override_dir.resolve()),
            str(override_dir.resolve()),
            str(override_dir.resolve()),
        ]
        binding = conn.execute(
            "SELECT repo_path FROM cat_workspace_bindings WHERE cat_id = 'cat-1'"
        ).fetchone()
        assert binding[0] == "D:\\Temp\\global-ws"
        conn.close()

    def test_executor_does_not_apply_other_cat_active_worktree_override(self, tmp_path):
        conn = sqlite3.connect(":memory:")
        conn.execute(
            "CREATE TABLE cat_workspace_bindings (binding_id TEXT, cat_id TEXT, repo_path TEXT, created_at TEXT)"
        )
        conn.execute("CREATE TABLE cats (cat_id TEXT, display_name TEXT)")
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT, cat_id TEXT, run_id TEXT, "
            "role TEXT, client_message_id TEXT, content TEXT, created_at TEXT)"
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings VALUES ('bind-1', 'cat-1', 'D:\\Temp\\ws-1', '2026-01-01')"
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings VALUES ('bind-2', 'cat-2', 'D:\\Temp\\ws-2', '2026-01-01')"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
        conn.execute("INSERT INTO cats VALUES ('cat-2', 'Cat Two')")
        conn.execute(
            "INSERT INTO cat_chat_messages VALUES ('m-c2', 'cat-2', 'run-c2', 'user', 'client-c2', 'hi', '2026-01-01')"
        )
        override_dir = tmp_path / "cat1-isolated-wt"
        override_dir.mkdir()
        overrides = host._WorkspacePathOverrideStore()
        overrides.remember("cat-1", "client-c1", str(override_dir.resolve()))

        recorded_streams: list[dict] = []

        class _RecordingClient(_FakeAgentHostHttpClient):
            def stream(self, method, url, headers=None, json=None):
                recorded_streams.append({"method": method, "url": url, "json": json})
                return _FakeStreamResponse(
                    status_code=200,
                    lines=['{"type": "result", "status": "completed", "text": "done"}'],
                )

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok",
            trace_store=host.RunTraceStore(tmp_path / "traces.db"),
            client_factory=lambda: _RecordingClient(),
            workspace_overrides=overrides,
        )
        run_ctx = SimpleNamespace(
            run_id="run-c2",
            cat_id="cat-2",
            generation=1,
            token=None,
            emit_delta=None,
            conn=conn,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "hi"}],
            system_prompt="",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )

        assert executor(run_ctx, turn) == "done"
        assert recorded_streams[0]["json"]["workspace_path"] == "D:\\Temp\\ws-2"
        conn.close()

    def test_explicit_clear_override_falls_back_to_global_binding(self, tmp_path):
        override_dir = tmp_path / "wt-cleared"
        override_dir.mkdir()
        overrides = host._WorkspacePathOverrideStore()
        overrides.remember("cat-1", "client-old", str(override_dir.resolve()))

        raw = json.dumps(
            {
                "content": "follow up after clear",
                "client_message_id": "client-new",
                "workspace_path_override": None,
            }
        ).encode("utf-8")
        captured: dict = {}

        async def downstream(scope, receive, send):
            message = await receive()
            captured["body"] = json.loads(message["body"].decode("utf-8"))
            await send({"type": "http.response.start", "status": 201, "headers": []})
            await send({"type": "http.response.body", "body": b"{}", "more_body": False})

        incoming = [{"type": "http.request", "body": raw, "more_body": False}]

        async def receive():
            return incoming.pop(0) if incoming else {"type": "http.disconnect"}

        async def send(message):
            pass

        scope = {
            "type": "http",
            "method": "POST",
            "path": "/api/cats/cat-1/chat",
            "headers": [(b"content-type", b"application/json")],
        }
        handled = asyncio.run(
            host._handle_chat_workspace_override(
                downstream, scope, receive, send, overrides, authenticate=lambda _scope: True
            )
        )
        assert handled is True
        assert "workspace_path_override" not in captured["body"]
        assert overrides.lookup("cat-1", "client-old") is None

        conn = sqlite3.connect(":memory:")
        conn.execute(
            "CREATE TABLE cat_workspace_bindings (binding_id TEXT, cat_id TEXT, repo_path TEXT, created_at TEXT)"
        )
        conn.execute("CREATE TABLE cats (cat_id TEXT, display_name TEXT)")
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT, cat_id TEXT, run_id TEXT, "
            "role TEXT, client_message_id TEXT, content TEXT, created_at TEXT)"
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings VALUES ('bind-1', 'cat-1', 'D:\\Temp\\global-ws', '2026-01-01')"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
        conn.execute(
            "INSERT INTO cat_chat_messages VALUES ('m-new', 'cat-1', 'run-new', 'user', 'client-new', 'hi', '2026-01-01')"
        )
        recorded_streams: list[dict] = []

        class _RecordingClient(_FakeAgentHostHttpClient):
            def stream(self, method, url, headers=None, json=None):
                recorded_streams.append({"method": method, "url": url, "json": json})
                return _FakeStreamResponse(
                    status_code=200,
                    lines=['{"type": "result", "status": "completed", "text": "done"}'],
                )

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok",
            trace_store=host.RunTraceStore(tmp_path / "traces.db"),
            client_factory=lambda: _RecordingClient(),
            workspace_overrides=overrides,
        )
        run_ctx = SimpleNamespace(
            run_id="run-new",
            cat_id="cat-1",
            generation=1,
            token=None,
            emit_delta=None,
            conn=conn,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "hi"}],
            system_prompt="",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )
        assert executor(run_ctx, turn) == "done"
        assert recorded_streams[0]["json"]["workspace_path"] == "D:\\Temp\\global-ws"
        conn.close()

    def test_worktree_metadata_is_encoded_by_post_and_echoed_by_row_view(self):
        payload = {
            "worktree_repo_root": " D:\\Temp\\repo ",
            "worktree_path": "D:\\Temp\\wt\\abc",
            "worktree_branch": "nexus/work-1",
        }
        meta = host._extract_handoff_worktree_meta(payload)
        assert meta == {
            "worktree_repo_root": "D:\\Temp\\repo",
            "worktree_path": "D:\\Temp\\wt\\abc",
            "worktree_branch": "nexus/work-1",
        }
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE cat_runs (run_id TEXT, status TEXT, error_message TEXT, "
            "interrupted_reason TEXT, cancel_reason TEXT, finished_at TEXT, item_uid TEXT, created_at TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT, run_id TEXT, role TEXT, content TEXT, created_at TEXT)"
        )
        row = {
            "item_uid": "item-wt",
            "cat_id": "cat-1",
            "title": "Worktree task",
            "state": "working",
            "version": 2,
            "external_id": json.dumps({"run_id": "run-wt", **meta}),
            "created_at": "2026-01-01",
            "updated_at": "2026-01-01",
            "terminal_at": None,
        }
        view = host._handoff_row_view(conn, row)
        conn.close()
        assert view["worktree_repo_root"] == "D:\\Temp\\repo"
        assert view["worktree_path"] == "D:\\Temp\\wt\\abc"
        assert view["worktree_branch"] == "nexus/work-1"


# --------------------------------------------------------------------------- #
# Batch O2-Backend: connectors (Feishu / QQ Mail) and automations.
# --------------------------------------------------------------------------- #
_O2_HEADERS = {
    "Authorization": "Bearer test-token",
    "X-Cats-CSRF": "csrf-123",
    "Origin": "http://127.0.0.1:18900",
}


class _O2StoreImpl:
    seq = 0

    def create_item(self, conn_, *, cat_id, title, actor, actor_kind, source, external_id):
        _O2StoreImpl.seq += 1
        uid = f"item-o2-{_O2StoreImpl.seq}"
        now = "2026-12-19T00:00:00Z"
        conn_.execute(
            "INSERT INTO items (item_uid, cat_id, title, state, version, source, external_id, "
            "created_at, updated_at, terminal_at) VALUES (?, ?, ?, 'planned', 1, ?, ?, ?, ?, NULL)",
            (uid, cat_id, title, source, external_id, now, now),
        )
        conn_.execute(
            "INSERT INTO item_events (item_uid, seq, event_type, to_state, version, actor, "
            "actor_kind, payload, occurred_at) VALUES (?, 1, 'created', 'planned', 1, ?, ?, '{}', ?)",
            (uid, actor, actor_kind, now),
        )
        return {"item_uid": uid, "cat_id": cat_id, "state": "planned", "version": 1}


def _install_o2_app(
    monkeypatch,
    tmp_path,
    *,
    routes_runtime="default",
    with_items_store=True,
    chat_status=201,
    legacy_automations_route=False,
):
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse

    globals()["Request"] = Request

    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute(
        "CREATE TABLE cats (cat_id TEXT PRIMARY KEY, display_name TEXT, state TEXT, "
        "version INTEGER DEFAULT 1, updated_at TEXT)"
    )
    conn.execute(
        "CREATE TABLE items (item_uid TEXT PRIMARY KEY, cat_id TEXT, title TEXT, state TEXT, "
        "version INTEGER, source TEXT, external_id TEXT, created_at TEXT, updated_at TEXT, "
        "terminal_at TEXT)"
    )
    conn.execute(
        "CREATE TABLE item_events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT "
        "NOT NULL REFERENCES items (item_uid) ON DELETE RESTRICT, seq INTEGER, event_type TEXT, "
        "to_state TEXT, version INTEGER, actor TEXT, actor_kind TEXT, payload TEXT, occurred_at TEXT)"
    )
    conn.execute(
        "CREATE TABLE cat_chat_messages (message_id TEXT PRIMARY KEY, cat_id TEXT, role TEXT, "
        "status TEXT, content TEXT, run_id TEXT, created_at TEXT, updated_at TEXT)"
    )
    for cat_id in ("cat-alpha", "cat-beta"):
        conn.execute(
            "INSERT INTO cats (cat_id, display_name, state) VALUES (?, ?, 'active')",
            (cat_id, cat_id.title()),
        )

    store_impl = _O2StoreImpl()
    fake_items_store = SimpleNamespace(
        create_item=store_impl.create_item,
        transition_item=lambda *a, **kw: {},
        ItemNotFoundError=LookupError,
        VersionConflictError=ValueError,
        ItemsStoreError=RuntimeError,
    )

    app = FastAPI()
    chat_calls = []

    @app.post("/api/cats/{cat_id}/chat")
    async def fake_chat(cat_id: str, request: Request):
        body = await request.json()
        chat_calls.append({"cat_id": cat_id, "body": body})
        return JSONResponse(
            status_code=chat_status,
            content={"run": {"run_id": f"run-{len(chat_calls)}", "status": "queued"}},
        )

    if legacy_automations_route:
        @app.get("/api/cats/{cat_id}/automations")
        async def legacy_list_cat_automations(cat_id: str):
            return {"cat_id": cat_id, "scheduled_jobs": [], "pr_watches": []}

    app.state.cats_worker = SimpleNamespace(submit=lambda op: _await_sync(op, conn))

    def _create_app(config, *, runtime):
        return app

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
    if with_items_store:
        fake_cats_pkg.items_store = fake_items_store
    monkeypatch.setitem(sys.modules, "cats", fake_cats_pkg)
    monkeypatch.setitem(sys.modules, "cats.auth", fake_auth)
    monkeypatch.setitem(sys.modules, "cats.app", fake_cats_app)
    if with_items_store:
        monkeypatch.setitem(sys.modules, "cats.items_store", fake_items_store)
    else:
        monkeypatch.delitem(sys.modules, "cats.items_store", raising=False)
    monkeypatch.delitem(sys.modules, "cats.memory_files", raising=False)
    if routes_runtime == "default":
        routes_runtime = SimpleNamespace(_owner_session=lambda request: SimpleNamespace(owner="test"))
    if routes_runtime is None:
        monkeypatch.delitem(sys.modules, "cats.routes_runtime", raising=False)
    else:
        monkeypatch.setitem(sys.modules, "cats.routes_runtime", routes_runtime)
    config_path = _write_config(tmp_path, {"providers": [_provider()]})
    monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
    data_dir = tmp_path / "data"
    wrapped = host.build_app(
        data_dir=data_dir,
        config_path=config_path,
        port=18900,
        cats_repo_path=tmp_path / "cats_repo",
        secrets_dir=tmp_path / "secrets",
    )
    return wrapped, app, conn, chat_calls, data_dir


class TestCatLifecycleRoutes:
    def _install_lifecycle_routes(self, monkeypatch):
        audit_events = []

        def _select_cat(conn, cat_id):
            row = conn.execute("SELECT * FROM cats WHERE cat_id = ?", (cat_id,)).fetchone()
            return dict(row) if row is not None else None

        def _row_to_cat(row):
            if row is None:
                return None
            return {
                "cat_id": row["cat_id"],
                "display_name": row.get("display_name") or row["cat_id"],
                "state": row["state"],
                "version": int(row.get("version") or 1),
                "updated_at": row.get("updated_at"),
            }

        def _utc_now():
            return "2026-12-19T04:00:00Z"

        def append_audit_event(conn, **kwargs):
            audit_events.append(kwargs)

        monkeypatch.setitem(
            sys.modules,
            "cats.routes_cats",
            SimpleNamespace(
                _select_cat=_select_cat,
                _row_to_cat=_row_to_cat,
                _utc_now=_utc_now,
            ),
        )
        monkeypatch.setitem(
            sys.modules,
            "cats.migrations",
            SimpleNamespace(append_audit_event=append_audit_event),
        )
        return audit_events

    def test_resume_handles_paused_active_missing_and_retired(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        audit_events = self._install_lifecycle_routes(monkeypatch)
        conn.execute(
            "UPDATE cats SET state = 'paused', version = 3 WHERE cat_id = 'cat-beta'"
        )
        conn.execute(
            "UPDATE cats SET state = 'retired', version = 5 WHERE cat_id = 'cat-alpha'"
        )
        client = TestClient(wrapped, raise_server_exceptions=False)

        resumed = client.post("/api/cats/cat-beta/resume", headers=_O2_HEADERS)
        assert resumed.status_code == 200, resumed.text
        body = resumed.json()
        assert body["cat"]["state"] == "active"
        assert body["cat"]["version"] == 4
        assert audit_events[-1]["action"] == "cat.resumed"
        assert audit_events[-1]["subject_id"] == "cat-beta"

        # Idempotent: resuming an already-active Cat returns 200 without bumping version.
        again = client.post("/api/cats/cat-beta/resume", headers=_O2_HEADERS)
        assert again.status_code == 200
        assert again.json()["cat"]["state"] == "active"
        assert again.json()["cat"]["version"] == 4
        assert conn.execute(
            "SELECT version FROM cats WHERE cat_id = 'cat-beta'"
        ).fetchone()[0] == 4

        missing = client.post("/api/cats/cat-missing/resume", headers=_O2_HEADERS)
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "cat_not_found"

        terminal = client.post("/api/cats/cat-alpha/resume", headers=_O2_HEADERS)
        assert terminal.status_code == 409
        assert terminal.json()["error"]["code"] == "cat_not_resumable"
        conn.close()

    def test_delete_retires_cat_and_is_idempotent_with_404(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        audit_events = self._install_lifecycle_routes(monkeypatch)
        client = TestClient(wrapped, raise_server_exceptions=False)

        deleted = client.delete("/api/cats/cat-alpha", headers=_O2_HEADERS)
        assert deleted.status_code == 200, deleted.text
        body = deleted.json()
        assert body["deleted"] is True
        assert body["cat_id"] == "cat-alpha"
        assert body["state"] == "retired"
        assert body["already"] is False
        assert conn.execute(
            "SELECT state, version FROM cats WHERE cat_id = 'cat-alpha'"
        ).fetchone()[:] == ("retired", 2)
        assert audit_events[-1]["action"] == "cat.retired"
        assert audit_events[-1]["subject_id"] == "cat-alpha"

        again = client.delete("/api/cats/cat-alpha", headers=_O2_HEADERS)
        assert again.status_code == 200
        assert again.json()["deleted"] is True
        assert again.json()["already"] is True
        assert conn.execute(
            "SELECT version FROM cats WHERE cat_id = 'cat-alpha'"
        ).fetchone()[0] == 2

        missing = client.delete("/api/cats/cat-missing", headers=_O2_HEADERS)
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "cat_not_found"
        conn.close()

    def test_lifecycle_routes_fail_closed_when_runtime_import_unavailable(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        monkeypatch.delitem(sys.modules, "cats.routes_cats", raising=False)
        monkeypatch.delitem(sys.modules, "cats.migrations", raising=False)
        # A SimpleNamespace parent is not a package: importing cats.routes_cats fails,
        # so both routes must respond 503 instead of crashing mid-request.
        client = TestClient(wrapped, raise_server_exceptions=False)
        resumed = client.post("/api/cats/cat-beta/resume", headers=_O2_HEADERS)
        assert resumed.status_code == 503
        assert resumed.json()["error"]["code"] == "cats_runtime_unavailable"
        deleted = client.delete("/api/cats/cat-beta", headers=_O2_HEADERS)
        assert deleted.status_code == 503
        assert deleted.json()["error"]["code"] == "cats_runtime_unavailable"
        conn.close()


class TestCatConnectors:
    def _create_feishu(self, client, **config):
        payload = {
            "connector_type": "feishu",
            "label": "研发群",
            "config": {
                "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                "app_id": "cli_a1",
                "app_secret": "secret-value-9876",
                **config,
            },
        }
        return client.post("/api/cats/cat-alpha/connectors", headers=_O2_HEADERS, json=payload)

    def test_automations_route_overrides_inherited_legacy_route(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(
            monkeypatch, tmp_path, legacy_automations_route=True
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        listed = client.get("/api/cats/cat-alpha/automations", headers=_O2_HEADERS)
        assert listed.status_code == 200, listed.text
        body = listed.json()
        assert "automations" in body
        assert "scheduled_jobs" not in body
        assert any(row["key"] == "memory_maintenance" for row in body["automations"])
        conn.close()

    def test_feishu_crud_masks_secrets_and_keeps_them_on_masked_update(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        created = self._create_feishu(client)
        assert created.status_code == 200, created.text
        connector = created.json()["connector"]
        connector_id = connector["connector_id"]
        config = connector["config"]
        assert connector["connector_type"] == "feishu"
        assert connector["label"] == "研发群"
        assert config["webhook_url"] == "https://open.feishu.cn/open-apis/bot/v2/hook/***7890"
        assert config["app_secret"] == "***9876"
        assert config["app_id"] == "cli_a1"
        assert "abcdef1234567890" not in created.text
        assert "secret-value-9876" not in created.text

        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (connector_id,)).fetchone())
        assert row["source"] == "cat_connector"
        assert row["cat_id"] == "cat-alpha"
        stored = json.loads(row["external_id"])
        assert stored["config"]["webhook_url"].endswith("/abcdef1234567890")
        assert stored["config"]["app_secret"] == "secret-value-9876"

        listed = client.get("/api/cats/cat-alpha/connectors", headers=_O2_HEADERS)
        assert listed.status_code == 200
        assert listed.json()["count"] == 1
        assert "abcdef1234567890" not in listed.text
        assert "secret-value-9876" not in listed.text

        # Sending the mask back must never overwrite the stored secret.
        updated = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_id": connector_id,
                "connector_type": "feishu",
                "config": {
                    "label": "研发群",
                    "webhook_url": config["webhook_url"],
                    "app_secret": config["app_secret"],
                },
            },
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["connector"]["label"] == "研发群"
        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (connector_id,)).fetchone())
        stored = json.loads(row["external_id"])
        assert stored["config"]["webhook_url"].endswith("/abcdef1234567890")
        assert stored["config"]["app_secret"] == "secret-value-9876"
        assert stored["config"]["app_id"] == "cli_a1"

        # An update that omits ``enabled`` must not re-enable a disabled connector.
        disabled = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_id": connector_id,
                "connector_type": "feishu",
                "enabled": False,
                "config": {"label": "研发群"},
            },
        )
        assert disabled.status_code == 200, disabled.text
        assert disabled.json()["connector"]["enabled"] is False
        kept = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_id": connector_id,
                "connector_type": "feishu",
                "config": {"label": "研发群"},
            },
        )
        assert kept.status_code == 200, kept.text
        assert kept.json()["connector"]["enabled"] is False
        assert kept.json()["connector"]["label"] == "研发群"

        # A disabled connector is never auto-selected for sending.
        skipped = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Hi", "content": "Body"},
        )
        assert skipped.status_code == 404
        assert skipped.json()["error"]["code"] == "connector_not_found"

        deleted = client.delete(
            f"/api/cats/cat-alpha/connectors/{connector_id}", headers=_O2_HEADERS
        )
        assert deleted.status_code == 200
        assert deleted.json() == {"deleted": True, "connector_id": connector_id}
        assert conn.execute(
            "SELECT COUNT(*) FROM items WHERE item_uid = ?", (connector_id,)
        ).fetchone()[0] == 0
        assert conn.execute(
            "SELECT COUNT(*) FROM item_events WHERE item_uid = ?", (connector_id,)
        ).fetchone()[0] == 0
        conn.close()

    def test_connector_payload_validation(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        def post(payload):
            return client.post("/api/cats/cat-alpha/connectors", headers=_O2_HEADERS, json=payload)

        bad_type = post({"connector_type": "slack", "config": {}})
        assert bad_type.status_code == 400
        assert bad_type.json()["error"]["code"] == "invalid_connector_type"

        app_only = post({"connector_type": "feishu", "config": {"app_id": "cli_a1"}})
        assert app_only.status_code == 400
        assert app_only.json()["error"]["code"] == "invalid_connector_config"

        bad_url = post({"connector_type": "feishu", "config": {"webhook_url": "ftp://example.com"}})
        assert bad_url.status_code == 400
        assert bad_url.json()["error"]["code"] == "invalid_connector_config"

        bad_config = post({"connector_type": "feishu", "config": "not-an-object"})
        assert bad_config.status_code == 400
        assert bad_config.json()["error"]["code"] == "invalid_connector_config"

        bad_email = post(
            {"connector_type": "qq_mail", "config": {"email": "not-an-email", "auth_code": "abc"}}
        )
        assert bad_email.status_code == 400
        assert bad_email.json()["error"]["code"] == "invalid_connector_config"

        no_auth = post({"connector_type": "qq_mail", "config": {"email": "cat@qq.com"}})
        assert no_auth.status_code == 400

        bad_port = post(
            {
                "connector_type": "qq_mail",
                "config": {"email": "cat@qq.com", "auth_code": "abc", "smtp_port": "abc"},
            }
        )
        assert bad_port.status_code == 400
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0
        conn.close()

    def test_delete_only_removes_connectors_of_the_same_cat(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        connector_id = self._create_feishu(client).json()["connector"]["connector_id"]

        foreign = client.delete(
            f"/api/cats/cat-beta/connectors/{connector_id}", headers=_O2_HEADERS
        )
        assert foreign.status_code == 404
        assert foreign.json()["error"]["code"] == "connector_not_found"

        conn.execute(
            "INSERT INTO items (item_uid, cat_id, title, state, version, source, external_id, "
            "created_at, updated_at, terminal_at) VALUES ('item-mail-1', 'cat-alpha', 'mail', "
            "'working', 1, 'cat_mail', '{}', '2026-12-19', '2026-12-19', NULL)"
        )
        not_connector = client.delete(
            "/api/cats/cat-alpha/connectors/item-mail-1", headers=_O2_HEADERS
        )
        assert not_connector.status_code == 404
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 2
        conn.close()

    def test_test_endpoint_uses_injected_probe(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        connector_id = self._create_feishu(client).json()["connector"]["connector_id"]
        seen = []

        def hook(kind, payload):
            seen.append((kind, payload))
            return {"ok": True, "detail": "probe ok"}

        monkeypatch.setitem(host._CONNECTOR_HOOKS, "feishu_probe", hook)
        probed = client.post(
            f"/api/cats/cat-alpha/connectors/{connector_id}/test", headers=_O2_HEADERS
        )
        assert probed.status_code == 200, probed.text
        assert probed.json()["ok"] is True
        assert probed.json()["detail"] == "probe ok"
        assert seen[0][0] == "feishu_probe"
        assert seen[0][1]["config"]["webhook_url"].endswith("/abcdef1234567890")

        monkeypatch.setitem(
            host._CONNECTOR_HOOKS, "feishu_probe", lambda kind, payload: {"ok": False, "detail": "boom"}
        )
        failed = client.post(
            f"/api/cats/cat-alpha/connectors/{connector_id}/test", headers=_O2_HEADERS
        )
        assert failed.status_code == 200
        assert failed.json()["ok"] is False
        assert failed.json()["detail"] == "boom"

        missing = client.post(
            "/api/cats/cat-alpha/connectors/item-missing/test", headers=_O2_HEADERS
        )
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "connector_not_found"
        conn.close()

    def test_feishu_send_uses_hook_and_never_echoes_the_token(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        app_only = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_type": "feishu",
                "config": {"app_id": "cli_0123456789abcdef", "app_secret": "secret-value-9876"},
            },
        )
        assert app_only.status_code == 200
        misconfigured = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Hi", "content": "Body"},
        )
        assert misconfigured.status_code == 400
        # CATS-016: app-credential connectors are now send-capable, but a
        # missing receive target is rejected before any token request.
        assert misconfigured.json()["error"]["code"] == "missing_receive_id"

        connector_id = self._create_feishu(client).json()["connector"]["connector_id"]
        seen = []
        monkeypatch.setitem(
            host._CONNECTOR_HOOKS,
            "feishu_send",
            lambda kind, payload: seen.append((kind, payload)) or {"ok": True, "detail": "sent"},
        )
        sent = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Build done", "content": "All green"},
        )
        assert sent.status_code == 200, sent.text
        assert sent.json()["ok"] is True
        assert seen[0][0] == "feishu_send"
        assert seen[0][1]["title"] == "Build done"
        assert seen[0][1]["content"] == "All green"

        invalid = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "", "content": "All green"},
        )
        assert invalid.status_code == 400
        assert invalid.json()["error"]["code"] == "invalid_feishu_message"

        monkeypatch.setitem(
            host._CONNECTOR_HOOKS,
            "feishu_send",
            lambda kind, payload: {
                "ok": False,
                "detail": "post failed: https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
            },
        )
        failed = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Build done", "content": "All green"},
        )
        assert failed.status_code == 502
        assert failed.json()["error"]["code"] == "feishu_send_failed"
        assert "abcdef1234567890" not in failed.text
        assert "secret-value-9876" not in failed.text

        no_connector = client.post(
            "/api/cats/cat-beta/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Build done", "content": "All green"},
        )
        assert no_connector.status_code == 404
        assert no_connector.json()["error"]["code"] == "connector_not_found"
        assert connector_id
        conn.close()

    def test_qq_mail_send_validates_recipients_and_uses_hook(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        created = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_type": "qq_mail",
                "config": {"email": "cat@qq.com", "auth_code": "auth-code-4321"},
            },
        )
        assert created.status_code == 200, created.text
        config = created.json()["connector"]["config"]
        assert config["auth_code"] == "***4321"
        assert config["smtp_host"] == "smtp.qq.com"
        assert config["smtp_port"] == 465
        assert config["imap_host"] == "imap.qq.com"
        assert config["imap_port"] == 993

        invalid = client.post(
            "/api/cats/cat-alpha/connectors/qq_mail/send",
            headers=_O2_HEADERS,
            json={"to": "not-an-email", "subject": "Hi", "body": "Body"},
        )
        assert invalid.status_code == 400
        assert invalid.json()["error"]["code"] == "invalid_email_message"

        seen = []
        monkeypatch.setitem(
            host._CONNECTOR_HOOKS,
            "qq_mail_send",
            lambda kind, payload: seen.append((kind, payload)) or {"ok": True, "detail": "sent"},
        )
        sent = client.post(
            "/api/cats/cat-alpha/connectors/qq_mail/send",
            headers=_O2_HEADERS,
            json={"to": ["a@qq.com", "b@qq.com"], "subject": "Hi", "body": "Body"},
        )
        assert sent.status_code == 200, sent.text
        assert seen[0][1]["to"] == ["a@qq.com", "b@qq.com"]
        assert seen[0][1]["config"]["auth_code"] == "auth-code-4321"

        monkeypatch.setitem(
            host._CONNECTOR_HOOKS,
            "qq_mail_send",
            lambda kind, payload: {"ok": False, "detail": "login failed for auth-code-4321"},
        )
        failed = client.post(
            "/api/cats/cat-alpha/connectors/qq_mail/send",
            headers=_O2_HEADERS,
            json={"to": "a@qq.com", "subject": "Hi", "body": "Body"},
        )
        assert failed.status_code == 502
        assert failed.json()["error"]["code"] == "qq_mail_send_failed"
        assert "auth-code-4321" not in failed.text
        conn.close()

    def _create_feishu_ws_connector(self, client):
        payload = {
            "connector_type": "feishu",
            "label": "WS Feishu",
            "config": {
                "app_id": "cli_0123456789abcdef",
                "app_secret": "secret-value-9876",
                "owner_open_id": "ou_owner",
                "allow_members": [{"kind": "person", "id": "ou_guest"}],
                "region": "feishu",
                "bot_open_id": "ou_bot",
            },
        }
        created = client.post("/api/cats/cat-alpha/connectors", headers=_O2_HEADERS, json=payload)
        assert created.status_code == 200, created.text
        return created.json()["connector"]

    def test_feishu_ws_configs_requires_internal_header_and_returns_raw_config(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        connector = self._create_feishu_ws_connector(client)

        no_header = client.get("/api/cats/feishu-ws/configs", headers=_O2_HEADERS)
        assert no_header.status_code == 403, no_header.text
        assert no_header.json()["error"]["code"] == "forbidden"

        internal_headers = {**_O2_HEADERS, "X-Cats-Internal-Feishu-Ws": "1"}
        listed = client.get("/api/cats/feishu-ws/configs", headers=internal_headers)
        assert listed.status_code == 200, listed.text
        body = listed.json()
        assert body["count"] == 1
        cfg = body["connectors"][0]
        assert cfg["connector_id"] == connector["connector_id"]
        assert cfg["cat_id"] == "cat-alpha"
        assert cfg["app_id"] == "cli_0123456789abcdef"
        assert cfg["app_secret"] == "secret-value-9876"
        assert cfg["owner_open_id"] == "ou_owner"
        assert cfg["allow_members"] == [{"kind": "person", "id": "ou_guest"}]
        assert cfg["allow_all_senders"] is False
        assert cfg["region"] == "feishu"
        conn.close()

    def test_feishu_ws_event_requires_internal_header_whitelist_and_enqueues_wake(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        connector = self._create_feishu_ws_connector(client)
        url = "/api/cats/cat-alpha/connectors/feishu/ws-event"
        internal_headers = {**_O2_HEADERS, "X-Cats-Internal-Feishu-Ws": "1"}
        payload = {
            "connector_id": connector["connector_id"],
            "event_id": "evt-ws-1",
            "message_id": "msg-ws-1",
            "sender_open_id": "ou_owner",
            "chat_id": "oc_chat_1",
            "content": "hello from verified sdk ws",
        }

        # R3: renderer cannot forge verified WS events without the internal header.
        no_header = client.post(url, headers=_O2_HEADERS, json=payload)
        assert no_header.status_code == 403, no_header.text
        assert no_header.json()["error"]["code"] == "forbidden"

        # Non-whitelisted sender is still rejected after internal-header auth.
        intruder = client.post(
            url, headers=internal_headers, json={**payload, "sender_open_id": "ou_intruder"}
        )
        assert intruder.status_code == 403, intruder.text
        assert intruder.json()["error"]["code"] == "sender_not_whitelisted"

        queued = client.post(url, headers=internal_headers, json=payload)
        assert queued.status_code == 200, queued.text
        assert queued.json()["status"] == "queued"
        wake = wrapped.wake_queue.get("feishu-ws:cat-alpha:msg-ws-1")
        assert wake is not None
        assert wake["cat_id"] == "cat-alpha"
        assert wake["source"] == "feishu"
        assert wake["payload"]["event_type"] == "im.message.receive_v1"
        assert wake["payload"]["message_id"] == "msg-ws-1"
        assert wake["payload"]["session_scope"] == "connector"
        assert wake["payload"]["sender_id"] == "ou_owner"
        assert "hello from verified sdk ws" in wake["payload"]["content"]

        duplicate = client.post(url, headers=internal_headers, json=payload)
        assert duplicate.status_code == 200, duplicate.text
        assert duplicate.json() == {"status": "duplicate"}
        assert wrapped.wake_queue.count() == 1
        conn.close()

    def test_feishu_ws_group_messages_require_bot_mention(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        connector = self._create_feishu_ws_connector(client)
        url = "/api/cats/cat-alpha/connectors/feishu/ws-event"
        internal_headers = {**_O2_HEADERS, "X-Cats-Internal-Feishu-Ws": "1"}
        base = {
            "connector_id": connector["connector_id"],
            "sender_open_id": "ou_owner",
            "chat_id": "oc_group_1",
            "chat_type": "group",
            "content": "hello group",
        }

        # G-12: a group message that does not @ this bot must not wake the Cat.
        no_mention = client.post(
            url,
            headers=internal_headers,
            json={**base, "event_id": "evt-g1", "message_id": "msg-g1"},
        )
        assert no_mention.status_code == 200, no_mention.text
        assert no_mention.json() == {"status": "ignored", "reason": "bot_not_mentioned"}
        assert wrapped.wake_queue.get("feishu-ws:cat-alpha:msg-g1") is None

        other_mention = client.post(
            url,
            headers=internal_headers,
            json={
                **base,
                "event_id": "evt-g2",
                "message_id": "msg-g2",
                "mentions": [{"key": "@_user_1", "name": "Guest", "openId": "ou_guest"}],
            },
        )
        assert other_mention.status_code == 200, other_mention.text
        assert other_mention.json() == {"status": "ignored", "reason": "bot_not_mentioned"}

        bot_mention = client.post(
            url,
            headers=internal_headers,
            json={
                **base,
                "event_id": "evt-g3",
                "message_id": "msg-g3",
                "mentions": [{"key": "@_user_1", "name": "Cats Bot", "openId": "ou_bot"}],
            },
        )
        assert bot_mention.status_code == 200, bot_mention.text
        assert bot_mention.json()["status"] == "queued"
        assert wrapped.wake_queue.get("feishu-ws:cat-alpha:msg-g3") is not None

        # p2p messages never require an @ mention.
        p2p = client.post(
            url,
            headers=internal_headers,
            json={
                **base,
                "event_id": "evt-p1",
                "message_id": "msg-p1",
                "chat_id": "oc_p2p_1",
                "chat_type": "p2p",
            },
        )
        assert p2p.status_code == 200, p2p.text
        assert p2p.json()["status"] == "queued"
        assert wrapped.wake_queue.get("feishu-ws:cat-alpha:msg-p1") is not None
        conn.close()

    def test_endpoints_fail_closed_without_owner_session_or_store(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        calls = [
            ("get", "/api/cats/cat-alpha/connectors", None),
            ("post", "/api/cats/cat-alpha/connectors", {"connector_type": "feishu"}),
            ("delete", "/api/cats/cat-alpha/connectors/item-1", None),
            ("post", "/api/cats/cat-alpha/connectors/item-1/test", {}),
            ("post", "/api/cats/cat-alpha/connectors/feishu/send", {"title": "a", "content": "b"}),
            ("post", "/api/cats/cat-alpha/connectors/qq_mail/send", {"to": "a@qq.com", "subject": "s", "body": "b"}),
            ("get", "/api/cats/cat-alpha/automations", None),
            ("post", "/api/cats/cat-alpha/automations", {"name": "n", "prompt": "p"}),
            ("patch", "/api/cats/cat-alpha/automations/item-1", {"enabled": False}),
            ("delete", "/api/cats/cat-alpha/automations/item-1", None),
            ("post", "/api/cats/cat-alpha/automations/item-1/run", {}),
        ]
        for kwargs in ({"routes_runtime": None}, {"with_items_store": False}):
            wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path, **kwargs)
            client = TestClient(wrapped, raise_server_exceptions=False)
            for method, path, payload in calls:
                if payload is None:
                    response = getattr(client, method)(path, headers=_O2_HEADERS)
                else:
                    response = getattr(client, method)(path, headers=_O2_HEADERS, json=payload)
                assert response.status_code == 503, (kwargs, method, path, response.text)
                assert response.json() == {"detail": "handoff_unavailable"}
            conn.close()


class TestCatAutomations:
    def test_lazy_init_memory_maintenance_and_protect_builtin(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        listed = client.get("/api/cats/cat-alpha/automations", headers=_O2_HEADERS)
        assert listed.status_code == 200, listed.text
        body = listed.json()
        assert body["count"] == 1
        builtin = body["automations"][0]
        assert builtin["key"] == "memory_maintenance"
        assert builtin["name"] == "整理记忆"
        assert builtin["schedule_type"] == "daily"
        assert builtin["schedule_expr"] == "0 3 * * *"
        assert builtin["enabled"] is True
        assert builtin["builtin"] is True
        assert builtin["last_run_at"] is None

        again = client.get("/api/cats/cat-alpha/automations", headers=_O2_HEADERS)
        assert again.json()["count"] == 1
        assert conn.execute("SELECT COUNT(*) FROM items WHERE source = 'cat_automation'").fetchone()[0] == 1

        blocked = client.delete(
            f"/api/cats/cat-alpha/automations/{builtin['automation_id']}", headers=_O2_HEADERS
        )
        assert blocked.status_code == 400
        assert blocked.json()["error"]["code"] == "builtin_automation_protected"

        patched = client.patch(
            f"/api/cats/cat-alpha/automations/{builtin['automation_id']}",
            headers=_O2_HEADERS,
            json={"enabled": False, "schedule_expr": "0 4 * * *"},
        )
        assert patched.status_code == 200, patched.text
        assert patched.json()["automation"]["enabled"] is False
        assert patched.json()["automation"]["schedule_expr"] == "0 4 * * *"

        empty = client.patch(
            f"/api/cats/cat-alpha/automations/{builtin['automation_id']}",
            headers=_O2_HEADERS,
            json={},
        )
        assert empty.status_code == 400
        assert empty.json()["error"]["code"] == "invalid_automation"
        conn.close()

    def test_create_patch_and_delete_custom_automation(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        missing = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={"name": "日报", "schedule_type": "cron"},
        )
        assert missing.status_code == 400
        assert missing.json()["error"]["code"] == "invalid_automation"

        bad_type = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={"name": "日报", "prompt": "p", "schedule_type": "weekly", "schedule_expr": "0 9 * * *"},
        )
        assert bad_type.status_code == 400
        assert bad_type.json()["error"]["code"] == "invalid_schedule_type"

        reserved = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={"key": "memory_maintenance", "name": "x", "prompt": "p", "schedule_type": "event"},
        )
        assert reserved.status_code == 400
        assert reserved.json()["error"]["code"] == "builtin_automation_reserved"

        created = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={
                "key": "daily_report",
                "name": "日报",
                "prompt": "生成今日日报",
                "schedule_type": "cron",
                "schedule_expr": "0 9 * * *",
            },
        )
        assert created.status_code == 200, created.text
        automation = created.json()["automation"]
        automation_id = automation["automation_id"]
        assert automation["builtin"] is False
        assert automation["enabled"] is True

        duplicate = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={
                "key": "daily_report",
                "name": "日报2",
                "prompt": "p",
                "schedule_type": "event",
            },
        )
        assert duplicate.status_code == 409
        assert duplicate.json()["error"]["code"] == "automation_key_conflict"

        patched = client.patch(
            f"/api/cats/cat-alpha/automations/{automation_id}",
            headers=_O2_HEADERS,
            json={"enabled": False, "name": "日报 v2", "prompt": "生成周报"},
        )
        assert patched.status_code == 200, patched.text
        assert patched.json()["automation"]["enabled"] is False
        assert patched.json()["automation"]["name"] == "日报 v2"
        assert patched.json()["automation"]["prompt"] == "生成周报"

        deleted = client.delete(
            f"/api/cats/cat-alpha/automations/{automation_id}", headers=_O2_HEADERS
        )
        assert deleted.status_code == 200
        assert deleted.json() == {"deleted": True, "automation_id": automation_id}
        gone = client.delete(
            f"/api/cats/cat-alpha/automations/{automation_id}", headers=_O2_HEADERS
        )
        assert gone.status_code == 404
        assert gone.json()["error"]["code"] == "automation_not_found"
        conn.close()

    def test_run_memory_maintenance_uses_memory_files_backend(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, data_dir = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        conn.executemany(
            "INSERT INTO cat_chat_messages (message_id, cat_id, role, status, content, run_id, "
            "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ("m1", "cat-alpha", "user", "committed", "帮我看看登录接口", "r1", "2026-12-19T01:00:00Z", "2026-12-19T01:00:00Z"),
                ("m2", "cat-alpha", "assistant", "completed", "登录接口返回 401", "r1", "2026-12-19T01:01:00Z", "2026-12-19T01:01:00Z"),
                ("m3", "cat-alpha", "user", "committed", "再查一下超时配置", "r2", "2026-12-19T02:00:00Z", "2026-12-19T02:00:00Z"),
                ("m4", "cat-beta", "user", "committed", "别的猫", "r3", "2026-12-19T02:00:00Z", "2026-12-19T02:00:00Z"),
            ],
        )
        builtin_id = client.get("/api/cats/cat-alpha/automations", headers=_O2_HEADERS).json()[
            "automations"
        ][0]["automation_id"]

        facts = []

        class _FakeMemoryFiles:
            def __init__(self, root, *, ensure=False):
                self.root = root
                self.ensure = ensure

            def add_fact(self, text, *, source_ref, actor, actor_kind, **kwargs):
                facts.append(
                    {"text": text, "source_ref": source_ref, "actor": actor, "actor_kind": actor_kind}
                )
                return SimpleNamespace(version=1)

        monkeypatch.setitem(
            sys.modules, "cats.memory_files", SimpleNamespace(MemoryFiles=_FakeMemoryFiles)
        )

        ran = client.post(
            f"/api/cats/cat-alpha/automations/{builtin_id}/run", headers=_O2_HEADERS
        )
        assert ran.status_code == 200, ran.text
        body = ran.json()
        assert body["ok"] is True
        assert body["mode"] == "memory_files"
        assert body["automation"]["last_status"] == "ok"
        assert body["automation"]["last_run_at"]
        assert len(facts) == 1
        fact = facts[0]
        assert "\n" not in fact["text"]
        assert "消息 3 条" in fact["text"]
        assert "user 2 / assistant 1" in fact["text"]
        assert "别的猫" not in fact["text"]
        assert fact["source_ref"].startswith("cats_automation:cat-alpha:")
        assert fact["actor_kind"] == "system"
        conn.close()

    def test_run_memory_maintenance_fallback_never_writes_memory_md(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, data_dir = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        builtin_id = client.get("/api/cats/cat-alpha/automations", headers=_O2_HEADERS).json()[
            "automations"
        ][0]["automation_id"]

        ran = client.post(
            f"/api/cats/cat-alpha/automations/{builtin_id}/run", headers=_O2_HEADERS
        )
        assert ran.status_code == 200, ran.text
        assert ran.json()["mode"] == "plain_append"
        topic = data_dir / "memory" / "memory" / "automation_cat-alpha.md"
        assert topic.exists()
        text = topic.read_text(encoding="utf-8")
        assert "## 整理记忆" in text
        assert not (data_dir / "memory" / "MEMORY.md").exists()
        conn.close()

    def test_run_custom_automation_wakes_cat_and_records_state(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        created = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={
                "name": "日报",
                "prompt": "生成今日日报",
                "schedule_type": "cron",
                "schedule_expr": "0 9 * * *",
            },
        )
        automation_id = created.json()["automation"]["automation_id"]

        ran = client.post(
            f"/api/cats/cat-alpha/automations/{automation_id}/run", headers=_O2_HEADERS
        )
        assert ran.status_code == 200, ran.text
        assert ran.json()["mode"] == "chat_wake"
        assert len(chat_calls) == 1
        assert chat_calls[0]["cat_id"] == "cat-alpha"
        content = chat_calls[0]["body"]["content"]
        assert content.startswith("[Automation: 日报]")
        assert "生成今日日报" in content
        assert ran.json()["automation"]["last_status"] == "ok"
        conn.close()

    def test_run_custom_automation_records_failure(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(
            monkeypatch, tmp_path, chat_status=500
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        automation_id = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={
                "name": "日报",
                "prompt": "生成今日日报",
                "schedule_type": "cron",
                "schedule_expr": "0 9 * * *",
            },
        ).json()["automation"]["automation_id"]

        ran = client.post(
            f"/api/cats/cat-alpha/automations/{automation_id}/run", headers=_O2_HEADERS
        )
        assert ran.status_code == 502
        assert ran.json()["error"]["code"] == "automation_run_failed"
        row = dict(
            conn.execute("SELECT * FROM items WHERE item_uid = ?", (automation_id,)).fetchone()
        )
        meta = json.loads(row["external_id"])
        assert meta["last_status"] == "failed"
        assert meta["last_run_at"]
        conn.close()

    def test_cat_mail_and_automation_wakes_bind_session_scope(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        automation_id = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={
                "name": "日报",
                "prompt": "生成今日日报",
                "schedule_type": "cron",
                "schedule_expr": "0 9 * * *",
            },
        ).json()["automation"]["automation_id"]
        ran = client.post(
            f"/api/cats/cat-alpha/automations/{automation_id}/run",
            headers=_O2_HEADERS,
        )
        assert ran.status_code == 200, ran.text
        auto_call = next(
            call
            for call in chat_calls
            if str(call["body"].get("client_message_id") or "").startswith("cat-automation-")
        )
        assert "session_scope" not in auto_call["body"]
        auto_cid = auto_call["body"]["client_message_id"]
        assert (
            wrapped._session_scopes.lookup("cat-alpha", auto_cid)
            == f"auto:{automation_id}"
        )

        sent = client.post(
            "/api/cats/mail/send",
            headers={**_O2_HEADERS, "X-Cats-Call-Cat-Id": "cat-alpha"},
            json={
                "from_cat_id": "cat-alpha",
                "to_cat_id": "cat-beta",
                "kind": "question",
                "subject": "Scope check",
                "body": "Please isolate this wake.",
            },
        )
        assert sent.status_code == 200, sent.text
        mail_id = sent.json()["mail_id"]
        mail_cid = f"cat-mail-{mail_id}-to-cat-beta"
        mail_call = next(
            call for call in chat_calls if call["body"].get("client_message_id") == mail_cid
        )
        assert "session_scope" not in mail_call["body"]
        assert wrapped._session_scopes.lookup("cat-beta", mail_cid) == "mail"
        conn.close()


class TestHandoffListBatchQuery:
    def test_list_handoff_items_uses_constant_sql_for_50_items(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        conn.execute(
            "CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT, "
            "status TEXT, error_message TEXT, interrupted_reason TEXT, cancel_reason TEXT, "
            "finished_at TEXT, created_at TEXT)"
        )
        now = "2026-12-19T00:00:00Z"
        for i in range(50):
            uid = f"item-batch-{i}"
            if i < 45:
                run_id = f"run-batch-{i}"
                meta = {
                    "run_id": run_id,
                    "description": f"batch item {i}",
                    "owner_id": "cat-alpha",
                }
                cat_run = (run_id, "cat-alpha", uid, "completed", None, None, None, now, now)
            else:
                run_id = f"fallback-run-batch-{i}"
                meta = {"description": f"fallback item {i}", "owner_id": "cat-alpha"}
                cat_run = (run_id, "cat-alpha", uid, "completed", None, None, None, now, now)
            conn.execute(
                "INSERT INTO items (item_uid, cat_id, title, state, version, source, external_id, "
                "created_at, updated_at, terminal_at) VALUES (?, 'cat-alpha', ?, 'working', 2, "
                "'explicit_handoff', ?, ?, ?, NULL)",
                (uid, f"Batch item {i}", json.dumps(meta), now, now),
            )
            conn.execute(
                "INSERT INTO cat_runs (run_id, cat_id, item_uid, status, error_message, "
                "interrupted_reason, cancel_reason, finished_at, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                cat_run,
            )
            conn.execute(
                "INSERT INTO cat_chat_messages (message_id, cat_id, role, status, content, "
                "run_id, created_at, updated_at) VALUES (?, 'cat-alpha', 'assistant', "
                "'completed', ?, ?, ?, ?)",
                (f"msg-batch-{i}", f"Completed batch result {i}", run_id, now, now),
            )
        conn.commit()

        client = TestClient(wrapped, raise_server_exceptions=False)
        statements: list[str] = []
        conn.set_trace_callback(statements.append)
        try:
            response = client.get("/api/cats/handoff/items", headers=_O2_HEADERS)
        finally:
            conn.set_trace_callback(None)
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["count"] == 50
        assert len(statements) <= 5, statements
        by_uid = {item["item_uid"]: item for item in body["items"]}
        assert by_uid["item-batch-0"]["run_id"] == "run-batch-0"
        assert by_uid["item-batch-0"]["output_summary"] == "Completed batch result 0"
        assert by_uid["item-batch-0"]["effective_status"] == "completed"
        assert by_uid["item-batch-45"]["run_id"] == "fallback-run-batch-45"
        assert by_uid["item-batch-45"]["output_summary"] == "Completed batch result 45"
        assert by_uid["item-batch-45"]["effective_status"] == "completed"
        conn.close()


class TestO3BCatFilesRoutes:
    def _setup(self, monkeypatch, tmp_path):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, data_dir = _install_o2_app(monkeypatch, tmp_path)
        root = (data_dir / "memory").resolve()
        root.mkdir(parents=True, exist_ok=True)
        (root / "SOUL.md").write_text("You are CatAlpha soul", encoding="utf-8")
        (root / "AGENTS.md").write_text("agents notes", encoding="utf-8")
        sub = root / "memory"
        sub.mkdir()
        (sub / "notes.md").write_text("# Notes\nmemory notes", encoding="utf-8")
        (root / ".env").write_text("TOKEN=very-secret", encoding="utf-8")
        (root / "private.key").write_text("PRIVATE KEY", encoding="utf-8")
        (root / "credentials.json").write_text("{\"secret\":true}", encoding="utf-8")
        (root / "cat_secret.txt").write_text("hidden secret", encoding="utf-8")
        return TestClient(wrapped, raise_server_exceptions=False), conn, root, data_dir

    def test_list_root_and_subdir_with_metadata_and_sorting(self, monkeypatch, tmp_path):
        client, conn, root, _data_dir = self._setup(monkeypatch, tmp_path)
        try:
            response = client.get("/api/cats/cat-alpha/files", headers=_O2_HEADERS)
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["cat_id"] == "cat-alpha"
            assert body["path"] == ""
            assert body["root"] == str(root)
            entries = body["entries"]
            names = [entry["name"] for entry in entries]
            # S1: sensitive filenames are omitted from list metadata entirely.
            assert names == ["memory", "AGENTS.md", "SOUL.md"]
            assert not any(
                sensitive in names
                for sensitive in (".env", "private.key", "credentials.json", "cat_secret.txt")
            )
            assert "very-secret" not in response.text
            assert "PRIVATE KEY" not in response.text
            assert names[0] == "memory"
            assert names.index("AGENTS.md") < names.index("SOUL.md")
            by_name = {entry["name"]: entry for entry in entries}
            assert by_name["memory"]["kind"] == "dir"
            assert by_name["memory"]["path"] == "memory"
            assert by_name["SOUL.md"]["kind"] == "file"
            assert by_name["SOUL.md"]["path"] == "SOUL.md"
            assert by_name["SOUL.md"]["size"] == len("You are CatAlpha soul")
            assert isinstance(by_name["SOUL.md"]["mtime"], int)

            sub = client.get(
                "/api/cats/cat-alpha/files",
                params={"path": "memory"},
                headers=_O2_HEADERS,
            )
            assert sub.status_code == 200, sub.text
            sub_body = sub.json()
            assert sub_body["path"] == "memory"
            expected_notes_size = (root / "memory" / "notes.md").stat().st_size
            assert sub_body["entries"] == [
                {
                    "name": "notes.md",
                    "path": "memory/notes.md",
                    "kind": "file",
                    "size": expected_notes_size,
                    "mtime": sub_body["entries"][0]["mtime"],
                }
            ]
        finally:
            conn.close()

    def test_read_text_file_and_reject_binary_or_large(self, monkeypatch, tmp_path):
        client, conn, root, _data_dir = self._setup(monkeypatch, tmp_path)
        try:
            ok = client.get(
                "/api/cats/cat-alpha/files/read",
                params={"path": "SOUL.md"},
                headers=_O2_HEADERS,
            )
            assert ok.status_code == 200, ok.text
            payload = ok.json()
            assert payload["content"] == "You are CatAlpha soul"
            assert payload["truncated"] is False
            assert payload["name"] == "SOUL.md"

            (root / "binary.dat").write_bytes(b"\x00\x01\x02\x03")
            binary = client.get(
                "/api/cats/cat-alpha/files/read",
                params={"path": "binary.dat"},
                headers=_O2_HEADERS,
            )
            assert binary.status_code == 400
            assert binary.json()["error"]["code"] == "binary_file"

            (root / "large.txt").write_text("A" * (host.MAX_CAT_FILE_PREVIEW_BYTES + 16), encoding="utf-8")
            large = client.get(
                "/api/cats/cat-alpha/files/read",
                params={"path": "large.txt"},
                headers=_O2_HEADERS,
            )
            assert large.status_code == 200, large.text
            large_body = large.json()
            assert large_body["truncated"] is True
            assert len(large_body["content"]) == host.MAX_CAT_FILE_PREVIEW_BYTES

            directory = client.get(
                "/api/cats/cat-alpha/files/read",
                params={"path": "memory"},
                headers=_O2_HEADERS,
            )
            assert directory.status_code == 400
            assert directory.json()["error"]["code"] == "not_a_file"
        finally:
            conn.close()

    def test_rejects_traversal_absolute_nul_and_sensitive_files(self, monkeypatch, tmp_path):
        client, conn, root, data_dir = self._setup(monkeypatch, tmp_path)
        (data_dir / "outside.txt").write_text("OUTSIDE-LEAK", encoding="utf-8")
        try:
            for bad_path in (
                "../outside.txt",
                "memory/../../outside.txt",
                str(root / "SOUL.md"),
                "/etc/passwd",
                "bad\x00name.txt",
            ):
                response = client.get(
                    "/api/cats/cat-alpha/files/read",
                    params={"path": bad_path},
                    headers=_O2_HEADERS,
                )
                assert response.status_code in (400, 403), (bad_path, response.status_code, response.text)
                assert "OUTSIDE-LEAK" not in response.text
                assert "You are CatAlpha soul" not in response.text

            for sensitive in (".env", "private.key", "credentials.json", "cat_secret.txt"):
                response = client.get(
                    "/api/cats/cat-alpha/files/read",
                    params={"path": sensitive},
                    headers=_O2_HEADERS,
                )
                assert response.status_code == 403, (sensitive, response.text)
                assert response.json()["error"]["code"] == "sensitive_file"
                assert "very-secret" not in response.text
                assert "PRIVATE KEY" not in response.text
        finally:
            conn.close()

    def test_symlink_escape_rejected_and_hidden_from_listing(self, monkeypatch, tmp_path):
        client, conn, root, _data_dir = self._setup(monkeypatch, tmp_path)
        outside = tmp_path / "outside-dir"
        outside.mkdir()
        (outside / "leak.txt").write_text("SYMLINK-OUTSIDE-LEAK", encoding="utf-8")
        link = root / "escape-link"
        try:
            link.symlink_to(outside, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            # Windows without SeCreateSymbolicLinkPrivilege still supports
            # directory junctions without elevation; use one as the escape link.
            try:
                import os
                import subprocess

                if os.name == "nt":
                    if os.path.lexists(link):
                        try:
                            os.rmdir(link)
                        except OSError:
                            try:
                                os.unlink(link)
                            except OSError:
                                pass
                    proc = subprocess.run(
                        ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    if proc.returncode != 0:
                        raise OSError(proc.stderr or proc.stdout or str(exc))
                else:
                    raise
            except (OSError, NotImplementedError) as junction_exc:
                conn.close()
                pytest.skip(f"symlink/junction creation unavailable on this host: {junction_exc}")
        try:
            response = client.get(
                "/api/cats/cat-alpha/files/read",
                params={"path": "escape-link/leak.txt"},
                headers=_O2_HEADERS,
            )
            assert response.status_code in (400, 403), response.text
            assert "SYMLINK-OUTSIDE-LEAK" not in response.text

            listing = client.get("/api/cats/cat-alpha/files", headers=_O2_HEADERS)
            assert listing.status_code == 200, listing.text
            names = [entry["name"] for entry in listing.json()["entries"]]
            assert "escape-link" not in names
        finally:
            conn.close()

    def test_missing_cat_returns_404_and_missing_owner_session_returns_503(self, monkeypatch, tmp_path):
        from fastapi.testclient import TestClient

        client, conn, _root, _data_dir = self._setup(monkeypatch, tmp_path)
        try:
            for path, params in (
                ("/api/cats/cat-missing/files", None),
                ("/api/cats/cat-missing/files/read", {"path": "SOUL.md"}),
            ):
                response = client.get(path, params=params, headers=_O2_HEADERS)
                assert response.status_code == 404, response.text
                assert response.json()["error"]["code"] == "cat_not_found"
        finally:
            conn.close()

        noauth_dir = tmp_path / "noauth"
        noauth_dir.mkdir()
        wrapped_no_auth, _app2, conn2, _calls2, _data2 = _install_o2_app(
            monkeypatch, noauth_dir, routes_runtime=None
        )
        try:
            unauth_client = TestClient(wrapped_no_auth, raise_server_exceptions=False)
            for path, params in (
                ("/api/cats/cat-alpha/files", None),
                ("/api/cats/cat-alpha/files/read", {"path": "SOUL.md"}),
            ):
                response = unauth_client.get(path, params=params)
                assert response.status_code == 503, response.text
                assert response.json() == {"detail": "handoff_unavailable"}
        finally:
            conn2.close()


# --------------------------------------------------------------------------- #
# Batch O3-K: Feishu QR registration protocol + who-can-ask whitelist.
# --------------------------------------------------------------------------- #
class TestFeishuQrRegistrationAndWhitelist:
    def _clear_sessions(self):
        with host._FEISHU_QR_LOCK:
            host._FEISHU_QR_SESSIONS.clear()
        return host

    def _fake_transport(self, *, poll_map, calls, activate_status=2):
        import json as _json
        from urllib.parse import parse_qs

        def _transport(method, url, headers, body):
            calls.append({"method": method, "url": url, "headers": dict(headers), "body": body or ""})
            if url.endswith("/oauth/v1/app/registration"):
                form = {k: v[0] for k, v in parse_qs(body or "").items()}
                action = form.get("action")
                if action == "init":
                    return 200, {"error": "", "error_description": ""}
                if action == "begin":
                    # Pick the next device code based on the call order.
                    begin_count = sum(
                        1 for call in calls
                        if call["url"].endswith("/oauth/v1/app/registration")
                        and "action=begin" in call["body"]
                    )
                    code = f"dev-{begin_count}"
                    return 200, {
                        "device_code": code,
                        "verification_uri_complete": "https://accounts.feishu.cn/qr/abc?user_code=U1",
                        "user_code": "U1",
                        "expires_in": 600,
                        "interval": 5,
                    }
                if action == "poll":
                    code = form.get("device_code", "")
                    nxt = poll_map.get(code)
                    if callable(nxt):
                        return nxt()
                    if isinstance(nxt, list):
                        return nxt.pop(0) if len(nxt) > 1 else nxt[0]
                    return nxt or (200, {"error": "authorization_pending"})
            if url.endswith("/open-apis/auth/v3/tenant_access_token/internal"):
                return 200, {"code": 0, "tenant_access_token": "tenant-token-123"}
            if url.endswith("/open-apis/bot/v3/info"):
                return 200, {
                    "code": 0,
                    "bot": {"open_id": "ou_bot_1", "app_name": "Alpha Bot", "activate_status": activate_status},
                }
            raise AssertionError(f"unexpected transport call: {method} {url}")

        return _transport

    def test_qr_start_url_addons_poll_completed_masks_secret_and_probe(self, tmp_path, monkeypatch):
        import base64 as _b64
        import gzip as _gzip
        import json as _json
        from urllib.parse import parse_qs, urlsplit
        from fastapi.testclient import TestClient

        self._clear_sessions()
        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        calls = []
        poll_state = {"already": False}

        def completed_poll():
            return 200, {
                "client_id": "cli_0123456789abcdef",
                "client_secret": "super-secret-QR-1234",
                "user_info": {
                    "open_id": "ou_owner_1",
                    "name": "Owner One",
                    "tenant_name": "Acme Corp",
                    "tenant_brand": "feishu",
                },
            }

        monkeypatch.setattr(
            host,
            "_FEISHU_HTTP_TRANSPORT",
            self._fake_transport(poll_map={"dev-1": completed_poll}, calls=calls),
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            started = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/start",
                headers=_O2_HEADERS,
                json={"region": "feishu"},
            )
            assert started.status_code == 200, started.text
            body = started.json()
            assert body["session_id"]
            assert body["region"] == "feishu"
            assert body["interval_sec"] == 5
            assert body["expires_in_sec"] == 600
            assert body["expires_at"].endswith("Z")
            url = body["verification_uri_complete"]
            parsed = urlsplit(url)
            assert parsed.netloc == "accounts.feishu.cn"
            query = {k: v[-1] for k, v in parse_qs(parsed.query).items()}
            assert query["from"] == "sdk"
            assert query["source"] == "node-sdk/native-science"
            assert query["tp"] == "sdk"
            assert query["name"] == "Cat-Alpha"
            assert query["desc"] == "Ask Cat-Alpha from Feishu or Lark."
            assert query["createOnly"] == "true"
            assert query["user_code"] == "U1"
            padded = query["addons"] + "=" * (-len(query["addons"]) % 4)
            addons = _json.loads(_gzip.decompress(_b64.urlsafe_b64decode(padded)))
            assert addons["preset"] is False
            assert "im:message.group_msg" in addons["scopes"]["tenant"]
            assert addons["events"]["items"]["tenant"] == [
                "im.message.receive_v1",
                "im.chat.member.bot.added_v1",
                "im.chat.member.bot.deleted_v1",
            ]
            assert addons["callbacks"]["items"] == ["card.action.trigger"]
            # init was silent + begin carried the official parameters.
            begin_calls = [c for c in calls if "action=begin" in c["body"]]
            assert len(begin_calls) == 1
            begin_form = parse_qs(begin_calls[0]["body"])
            assert begin_form["archetype"] == ["PersonalAgent"]
            assert begin_form["auth_method"] == ["client_secret"]
            assert begin_form["request_user_info"] == ["open_id"]

            polled = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/poll",
                headers=_O2_HEADERS,
                json={"session_id": body["session_id"]},
            )
            assert polled.status_code == 200, polled.text
            done = polled.json()
            assert done["status"] == "completed"
            assert done["owner_open_id"] == "ou_owner_1"
            assert done["owner_name"] == "Owner One"
            assert done["tenant_name"] == "Acme Corp"
            # R7: completed poll preserves probe status fields for the frontend detail page.
            assert done["probe_status"] == "connected"
            assert done["app_enabled"] is True
            assert done["group_msg_status"] == "unknown"
            assert "super-secret-QR-1234" not in polled.text
            connector = done["connector"]
            assert connector["connector_type"] == "feishu"
            assert connector["config"]["app_id"] == "cli_0123456789abcdef"
            assert connector["config"]["app_secret"] == "***1234"
            assert connector["config"]["region"] == "feishu"
            assert connector["config"]["owner_open_id"] == "ou_owner_1"
            assert connector["config"]["bot_name"] == "Alpha Bot"
            assert connector["config"]["bot_open_id"] == "ou_bot_1"
            assert connector["config"]["probe_status"] == "connected"
            assert connector["config"]["app_enabled"] is True
            assert connector["config"]["group_msg_status"] == "unknown"
            # CATS-002: QR setup stays visible but never opens token-less inbound.
            assert connector["config"]["qr_enabled"] is True
            assert connector["config"].get("inbound_enabled") is False
            # Real stored row carries the secret, masked view does not.
            row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (connector["connector_id"],)).fetchone())
            stored = _json.loads(row["external_id"])
            assert stored["config"]["app_secret"] == "super-secret-QR-1234"
            # Probe hit the official domains with bearer token.
            token_calls = [c for c in calls if c["url"].endswith("/tenant_access_token/internal")]
            bot_calls = [c for c in calls if c["url"].endswith("/open-apis/bot/v3/info")]
            assert token_calls and bot_calls
            assert token_calls[0]["url"] == "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal"
            assert bot_calls[0]["headers"]["Authorization"] == "Bearer tenant-token-123"
            # Session removed after completion -> subsequent poll is expired.
            again = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/poll",
                headers=_O2_HEADERS,
                json={"session_id": body["session_id"]},
            )
            assert again.status_code == 200
            assert again.json()["status"] == "expired"
            # The saved connector passes the built-in probe endpoint without leaking the secret.
            tested = client.post(
                f"/api/cats/cat-alpha/connectors/{connector['connector_id']}/test",
                headers=_O2_HEADERS,
            )
            assert tested.status_code == 200, tested.text
            assert tested.json()["ok"] is True
            assert "connected" in tested.json()["detail"]
            assert "super-secret-QR-1234" not in tested.text
        finally:
            conn.close()
            self._clear_sessions()

    def test_qr_poll_completed_preserves_pending_enable_probe_status(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        self._clear_sessions()
        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        calls = []

        def completed_poll():
            return 200, {
                "client_id": "cli_0123456789abcdef",
                "client_secret": "super-secret-QR-1234",
                "user_info": {
                    "open_id": "ou_owner_1",
                    "name": "Owner One",
                    "tenant_name": "Acme Corp",
                    "tenant_brand": "feishu",
                },
            }

        monkeypatch.setattr(
            host,
            "_FEISHU_HTTP_TRANSPORT",
            self._fake_transport(
                poll_map={"dev-1": completed_poll}, calls=calls, activate_status=1
            ),
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            started = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/start",
                headers=_O2_HEADERS,
                json={"region": "feishu"},
            )
            assert started.status_code == 200, started.text
            polled = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/poll",
                headers=_O2_HEADERS,
                json={"session_id": started.json()["session_id"]},
            )
            assert polled.status_code == 200, polled.text
            done = polled.json()
            assert done["status"] == "completed"
            # R7: pending_enable must not be flattened into a fake "connected".
            assert done["probe_status"] == "pending_enable"
            assert done["app_enabled"] is False
            assert done["group_msg_status"] == "pending_admin"
            connector = done["connector"]
            assert connector["config"]["probe_status"] == "pending_enable"
            assert connector["config"]["app_enabled"] is False
            assert connector["config"]["group_msg_status"] == "pending_admin"
        finally:
            conn.close()
            self._clear_sessions()

    def test_qr_poll_state_machine_pending_slow_down_denied_expired_switch_error_cancel(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        self._clear_sessions()
        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        calls = []
        poll_map = {
            "dev-1": [
                (200, {"error": "authorization_pending"}),
                (200, {"error": "slow_down"}),
            ],
            "dev-2": (200, {"error": "access_denied", "error_description": "user denied"}),
            "dev-3": (200, {"error": "expired_token"}),
            "dev-4": (200, {"tenant_brand": "lark", "user_info": {"open_id": "ou_x"}}),
            "dev-5": (400, {"error": "invalid_request", "message": "bad"}),
        }
        monkeypatch.setattr(
            host,
            "_FEISHU_HTTP_TRANSPORT",
            self._fake_transport(poll_map=poll_map, calls=calls),
        )
        client = TestClient(wrapped, raise_server_exceptions=False)

        def start(region="feishu"):
            response = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/start",
                headers=_O2_HEADERS,
                json={"region": region},
            )
            assert response.status_code == 200, response.text
            return response.json()

        def poll(session_id):
            return client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/poll",
                headers=_O2_HEADERS,
                json={"session_id": session_id},
            )

        try:
            s1 = start()
            p1 = poll(s1["session_id"]).json()
            assert p1["status"] == "pending"
            assert p1["interval_sec"] == 5
            p2 = poll(s1["session_id"]).json()
            assert p2["status"] == "pending"
            assert p2["next_interval_sec"] == 10
            assert p2["interval_sec"] == 10

            s2 = start()
            p3 = poll(s2["session_id"]).json()
            assert p3["status"] == "denied"
            assert p3["error"] == "access_denied"
            assert poll(s2["session_id"]).json()["status"] == "expired"

            s3 = start()
            assert poll(s3["session_id"]).json()["status"] == "expired"

            s4 = start("feishu")
            switched = poll(s4["session_id"]).json()
            assert switched["status"] == "domain_switched"
            assert switched["suggested_region"] == "lark"
            # Domain switch keeps session alive so the client can cancel/restart.
            assert s4["session_id"] in host._FEISHU_QR_SESSIONS

            s5 = start()
            err = poll(s5["session_id"]).json()
            assert err["status"] == "error"
            assert err["error"] == "invalid_request"

            # Cancel removes the session; subsequent poll reports expired.
            s6 = start("lark")
            assert s6["region"] == "lark"
            cancelled = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/cancel",
                headers=_O2_HEADERS,
                json={"session_id": s6["session_id"]},
            )
            assert cancelled.status_code == 200
            assert cancelled.json()["cancelled"] is True
            assert poll(s6["session_id"]).json()["status"] == "expired"

            # Invalid region -> 400.
            invalid = client.post(
                "/api/cats/cat-alpha/connectors/feishu/qr/start",
                headers=_O2_HEADERS,
                json={"region": "mars"},
            )
            assert invalid.status_code == 400
            assert invalid.json()["error"]["code"] == "invalid_region"
        finally:
            conn.close()
            self._clear_sessions()

    def test_app_id_regex_and_qr_endpoints_fail_closed_without_owner_session(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            bad = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {"app_id": "cli_a1", "app_secret": "secret-value-9876"},
                },
            )
            assert bad.status_code == 400
            assert bad.json()["error"]["code"] == "invalid_connector_config"
            assert "cli_" in bad.json()["error"]["message"]

            good = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {"app_id": "cli_0123456789ABCDEF", "app_secret": "secret-value-9876"},
                },
            )
            assert good.status_code == 200, good.text
            # Legacy webhook_url mode remains compatible (even with an old app_id).
            legacy = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {
                        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                        "app_id": "cli_a1",
                        "app_secret": "secret-value-9876",
                    },
                },
            )
            assert legacy.status_code == 200, legacy.text
            # Telegram validation is not a thing here; invalid allow_members > 200 rejected.
            too_many = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {
                        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                        "allow_members": [{"kind": "person", "id": f"ou_{i}"} for i in range(201)],
                    },
                },
            )
            assert too_many.status_code == 400
        finally:
            conn.close()

        noauth_dir = tmp_path / "noauth"
        noauth_dir.mkdir()
        wrapped_no_auth, _app2, conn2, _calls2, _data2 = _install_o2_app(
            monkeypatch, noauth_dir, routes_runtime=None
        )
        try:
            unauth = TestClient(wrapped_no_auth, raise_server_exceptions=False)
            for method, path, body in (
                ("post", "/api/cats/cat-alpha/connectors/feishu/qr/start", {"region": "feishu"}),
                ("post", "/api/cats/cat-alpha/connectors/feishu/qr/poll", {"session_id": "x"}),
                ("post", "/api/cats/cat-alpha/connectors/feishu/qr/cancel", {"session_id": "x"}),
                ("patch", "/api/cats/cat-alpha/connectors/item-1", {"add_members": [{"kind": "person", "id": "ou_x"}]}),
                ("get", "/api/cats/cat-alpha/connectors/item-1/members", None),
            ):
                response = getattr(unauth, method)(path, json=body) if body is not None else unauth.get(path)
                assert response.status_code == 503, response.text
                assert response.json() == {"detail": "handoff_unavailable"}
        finally:
            conn2.close()

    def test_whitelist_patch_remove_and_inbound_enforcement(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            created = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "label": "Feishu Owner Bot",
                    "config": {
                        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                        "verification_token": "verify-secret",
                        "owner_open_id": "ou_owner",
                        "owner_name": "Owner",
                        "allow_members": [
                            {"kind": "person", "id": "ou_friend", "name": "Friend"},
                            {"kind": "group", "id": "oc_group", "name": "Team"},
                        ],
                    },
                },
            )
            assert created.status_code == 200, created.text
            connector_id = created.json()["connector"]["connector_id"]
            cfg = created.json()["connector"]["config"]
            assert cfg["owner_open_id"] == "ou_owner"
            assert len(cfg["allow_members"]) == 2

            url = "/api/cats/cat-alpha/connectors/feishu/events"

            def event(event_id, sender, chat):
                return client.post(
                    url,
                    json={
                        "schema": "2.0",
                        "header": {
                            "event_id": event_id,
                            "event_type": "im.message.receive_v1",
                            "token": "verify-secret",
                        },
                        "event": {
                            "sender": {"sender_id": {"open_id": sender}},
                            "message": {"chat_id": chat, "content": "hello"},
                        },
                    },
                )

            denied = event("evt-deny", "ou_stranger", "oc_other")
            assert denied.status_code == 403, denied.text
            assert denied.json()["error"]["code"] == "sender_not_whitelisted"
            assert wrapped.wake_queue.get("feishu:cat-alpha:evt-deny") is None

            assert event("evt-owner", "ou_owner", "oc_other").json()["status"] == "queued"
            assert event("evt-friend", "ou_friend", "oc_other").json()["status"] == "queued"
            # Group allow_members matches the chat id.
            assert event("evt-group", "ou_stranger2", "oc_group").json()["status"] == "queued"

            # PATCH add + remove members and owner_* preservation.
            added = client.patch(
                f"/api/cats/cat-alpha/connectors/{connector_id}",
                headers=_O2_HEADERS,
                json={"add_members": [{"kind": "person", "id": "ou_new", "name": "Newbie"}]},
            )
            assert added.status_code == 200, added.text
            members = added.json()["connector"]["config"]["allow_members"]
            assert any(m["id"] == "ou_new" for m in members)
            assert len(members) == 3

            removed = client.patch(
                f"/api/cats/cat-alpha/connectors/{connector_id}",
                headers=_O2_HEADERS,
                json={"remove_members": [{"kind": "group", "id": "oc_group"}]},
            )
            assert removed.status_code == 200, removed.text
            members = removed.json()["connector"]["config"]["allow_members"]
            assert all(m["id"] != "oc_group" for m in members)
            assert len(members) == 2

            listed = client.get(
                f"/api/cats/cat-alpha/connectors/{connector_id}/members",
                headers=_O2_HEADERS,
            )
            assert listed.status_code == 200, listed.text
            assert listed.json()["owner_open_id"] == "ou_owner"
            assert [m["id"] for m in listed.json()["allow_members"]] == ["ou_friend", "ou_new"]

            assert event("evt-new", "ou_new", "oc_other").json()["status"] == "queued"
            group_now_denied = event("evt-group2", "ou_stranger3", "oc_group")
            assert group_now_denied.status_code == 403

            # Invalid member shape -> 400; non-feishu connector refuses whitelist patch.
            bad_member = client.patch(
                f"/api/cats/cat-alpha/connectors/{connector_id}",
                headers=_O2_HEADERS,
                json={"add_members": [{"kind": "robot", "id": "x"}]},
            )
            assert bad_member.status_code == 400
            qq = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "qq_mail",
                    "config": {"email": "cat@qq.com", "auth_code": "auth-code-4321"},
                },
            ).json()["connector"]["connector_id"]
            bad_type = client.patch(
                f"/api/cats/cat-alpha/connectors/{qq}",
                headers=_O2_HEADERS,
                json={"add_members": [{"kind": "person", "id": "ou_x"}]},
            )
            assert bad_type.status_code == 400
            assert bad_type.json()["error"]["code"] == "connector_type_unsupported"
            # R1: singular add_member / remove_member must also reject non-feishu.
            for singular_field in ("add_member", "remove_member"):
                singular = client.patch(
                    f"/api/cats/cat-alpha/connectors/{qq}",
                    headers=_O2_HEADERS,
                    json={singular_field: "ou_x"},
                )
                assert singular.status_code == 400, singular.text
                assert singular.json()["error"]["code"] == "connector_type_unsupported"
        finally:
            conn.close()

    def test_connector_test_persists_feishu_probe_status_for_reopen(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        self._clear_sessions()
        wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
        calls = []
        monkeypatch.setattr(
            host,
            "_FEISHU_HTTP_TRANSPORT",
            self._fake_transport(poll_map={}, calls=calls, activate_status=2),
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            created = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {
                        "app_id": "cli_0123456789abcdef",
                        "app_secret": "secret-value-9876",
                    },
                },
            )
            assert created.status_code == 200, created.text
            connector_id = created.json()["connector"]["connector_id"]

            # Seed a stale failing probe state to prove /test overwrites it.
            row = dict(
                conn.execute(
                    "SELECT external_id FROM items WHERE item_uid = ?", (connector_id,)
                ).fetchone()
            )
            meta = json.loads(row["external_id"])
            meta["config"]["probe_status"] = "auth_error"
            meta["config"]["app_enabled"] = False
            meta["config"]["group_msg_status"] = "pending_admin"
            conn.execute(
                "UPDATE items SET external_id = ? WHERE item_uid = ?",
                (json.dumps(meta, ensure_ascii=False), connector_id),
            )
            conn.commit()

            tested = client.post(
                f"/api/cats/cat-alpha/connectors/{connector_id}/test",
                headers=_O2_HEADERS,
            )
            assert tested.status_code == 200, tested.text
            body = tested.json()
            assert body["ok"] is True
            assert body["probe_status"] == "connected"
            assert body["app_enabled"] is True
            assert body["group_msg_status"] == "unknown"
            assert "secret-value-9876" not in tested.text

            # Re-reading the list (sidebar reopen) returns the persisted fresh probe.
            listed = client.get("/api/cats/cat-alpha/connectors", headers=_O2_HEADERS)
            assert listed.status_code == 200, listed.text
            connectors = listed.json()["connectors"]
            stored = next(c for c in connectors if c["connector_id"] == connector_id)
            assert stored["config"]["probe_status"] == "connected"
            assert stored["config"]["app_enabled"] is True
            assert stored["config"]["group_msg_status"] == "unknown"
            assert "secret-value-9876" not in listed.text

            # Raw stored row keeps the real secret and the new probe fields.
            raw = dict(
                conn.execute(
                    "SELECT external_id FROM items WHERE item_uid = ?", (connector_id,)
                ).fetchone()
            )
            raw_cfg = json.loads(raw["external_id"])["config"]
            assert raw_cfg["app_secret"] == "secret-value-9876"
            assert raw_cfg["probe_status"] == "connected"
        finally:
            conn.close()
            self._clear_sessions()


class TestSec1P0Security:
    def test_cats001_middleware_rejects_unauthenticated_override_without_state_write_or_probe(
        self, tmp_path
    ):
        import asyncio

        old_dir = tmp_path / "old-dir"
        old_dir.mkdir()
        override_dir = tmp_path / "override-dir"
        override_dir.mkdir()
        missing_dir = tmp_path / "missing-dir"

        overrides = host._WorkspacePathOverrideStore()
        overrides.remember("cat-alpha", "client-old", str(old_dir.resolve()))
        session_scopes = host._SessionScopeStore()
        session_scopes.remember("cat-alpha", "client-scope-old", "group:g1")

        downstream_called = False

        async def downstream(scope, receive, send):
            nonlocal downstream_called
            downstream_called = True

        async def receive():
            raise AssertionError("unauthenticated request must not have its body read")

        async def reject(_scope):
            return False

        middleware = host._HostTraceSseMiddleware(
            downstream,
            host.RunTraceStore(None),
            workspace_overrides=overrides,
            session_scopes=session_scopes,
            chat_authenticator=reject,
        )

        cases = [
            ("client-new", {"workspace_path_override": str(override_dir)}),
            ("client-null", {"workspace_path_override": None}),
            ("client-scope", {"session_scope": "group:g2"}),
            ("client-probe", {"workspace_path_override": str(missing_dir)}),
        ]
        for client_id, extra in cases:
            sent: list[dict] = []
            raw = json.dumps(
                {"content": "attack", "client_message_id": client_id, **extra}
            ).encode("utf-8")

            async def send(message):
                sent.append(message)

            scope = {
                "type": "http",
                "method": "POST",
                "path": "/api/cats/cat-alpha/chat",
                "headers": [(b"content-type", b"application/json")],
            }
            handled = asyncio.run(middleware(scope, receive, send))
            assert handled is None or handled is False
            assert sent[0]["status"] == 401, client_id
            # Existing bindings were neither cleared nor overwritten, and the
            # unauthenticated request never wrote a new binding.
            assert overrides.lookup("cat-alpha", "client-old") == str(old_dir.resolve())
            assert ("cat-alpha", client_id) not in overrides._items
            assert overrides._sessions["cat-alpha"][0] == str(old_dir.resolve())
            assert session_scopes.lookup("cat-alpha", "client-scope-old") == "group:g1"
        assert downstream_called is False
        # Nonexistent override directory returned 401, never a 400 existence oracle.
        assert ("cat-alpha", "client-probe") not in overrides._items

    def test_cats001_authenticated_override_integration_and_unauthenticated_401(self, tmp_path, monkeypatch):
        from fastapi import HTTPException
        from fastapi.testclient import TestClient

        def _owner_session(request):
            if request.headers.get("authorization") != "Bearer good":
                raise HTTPException(status_code=401, detail="unauthorized")
            return SimpleNamespace(owner="test")

        override_dir = tmp_path / "wt-auth"
        override_dir.mkdir()
        missing_dir = tmp_path / "missing-auth"
        wrapped, _app, conn, chat_calls, _data = _install_o2_app(
            monkeypatch,
            tmp_path,
            routes_runtime=SimpleNamespace(_owner_session=_owner_session),
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            unauth = client.post(
                "/api/cats/cat-alpha/chat",
                json={
                    "content": "attack",
                    "client_message_id": "client-unauth",
                    "workspace_path_override": str(override_dir),
                    "session_scope": "group:g-attack",
                },
            )
            assert unauth.status_code == 401, unauth.text
            assert wrapped._workspace_overrides.lookup("cat-alpha", "client-unauth") is None
            assert wrapped._session_scopes.lookup("cat-alpha", "client-unauth") is None
            assert chat_calls == []

            probe = client.post(
                "/api/cats/cat-alpha/chat",
                json={
                    "content": "attack",
                    "client_message_id": "client-probe",
                    "workspace_path_override": str(missing_dir),
                },
            )
            assert probe.status_code == 401, probe.text
            assert probe.status_code != 400
            assert wrapped._workspace_overrides.lookup("cat-alpha", "client-probe") is None

            authed = client.post(
                "/api/cats/cat-alpha/chat",
                headers={"Authorization": "Bearer good"},
                json={
                    "content": "legit",
                    "client_message_id": "client-ok",
                    "workspace_path_override": str(override_dir),
                    "session_scope": "group:g1",
                },
            )
            assert authed.status_code == 201, authed.text
            assert wrapped._workspace_overrides.lookup("cat-alpha", "client-ok") == str(
                override_dir.resolve()
            )
            assert wrapped._session_scopes.lookup("cat-alpha", "client-ok") == "group:g1"
            assert chat_calls[0]["body"] == {"content": "legit", "client_message_id": "client-ok"}
        finally:
            conn.close()

    def test_cats002_feishu_no_token_fails_closed_even_with_config_switches(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        monkeypatch.delenv("CATS_FEISHU_INBOUND_ENABLED", raising=False)
        monkeypatch.delenv("CATS_FEISHU_EVENTS_ENABLED", raising=False)
        wrapped, _app, conn, _chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            created = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {
                        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                        "inbound_enabled": True,
                        "events_enabled": True,
                        "allow_all_senders": True,
                    },
                },
            )
            assert created.status_code == 200, created.text
            url = "/api/cats/cat-alpha/connectors/feishu/events"
            event_payload = {
                "schema": "2.0",
                "header": {"event_id": "evt-no-token", "event_type": "im.message.receive_v1"},
                "event": {
                    "sender": {"sender_id": {"open_id": "ou_owner"}},
                    "message": {"chat_id": "oc_chat", "content": "hello"},
                },
            }
            closed = client.post(url, json=event_payload)
            assert closed.status_code == 403, closed.text
            assert closed.json()["error"]["code"] == "feishu_inbound_disabled"
            assert wrapped.wake_queue.get("feishu:cat-alpha:evt-no-token") is None

            # Config flags alone (including the legacy events env) cannot open it.
            monkeypatch.setenv("CATS_FEISHU_EVENTS_ENABLED", "1")
            still_closed = client.post(url, json=event_payload)
            assert still_closed.status_code == 403, still_closed.text
            assert still_closed.json()["error"]["code"] == "feishu_inbound_disabled"

            # Only the explicit test/local env switch admits a token-less event.
            monkeypatch.setenv("CATS_FEISHU_INBOUND_ENABLED", "1")
            allowed = client.post(url, json=event_payload)
            assert allowed.status_code == 200, allowed.text
            assert allowed.json()["status"] == "queued"
            assert wrapped.wake_queue.get("feishu:cat-alpha:evt-no-token") is not None
        finally:
            conn.close()

    def test_cats002_empty_whitelist_denied_and_event_type_whitelist(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        monkeypatch.delenv("CATS_FEISHU_INBOUND_ENABLED", raising=False)
        wrapped, _app, conn, _chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            created = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {
                        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                        "verification_token": "verify-secret",
                    },
                },
            )
            assert created.status_code == 200, created.text
            url = "/api/cats/cat-alpha/connectors/feishu/events"

            def payload(event_id, event_type="im.message.receive_v1"):
                return {
                    "schema": "2.0",
                    "header": {
                        "event_id": event_id,
                        "event_type": event_type,
                        "token": "verify-secret",
                    },
                    "event": {
                        "sender": {"sender_id": {"open_id": "ou_any"}},
                        "message": {"chat_id": "oc_chat", "content": "hello"},
                    },
                }

            ignored = client.post(
                url, json=payload("evt-other", "im.chat.member.bot.added_v1")
            )
            assert ignored.status_code == 200, ignored.text
            assert ignored.json() == {"status": "ignored"}
            assert wrapped.wake_queue.get("feishu:cat-alpha:evt-other") is None

            denied = client.post(url, json=payload("evt-empty-whitelist"))
            assert denied.status_code == 403, denied.text
            assert denied.json()["error"]["code"] == "owner_not_configured"
            assert wrapped.wake_queue.get("feishu:cat-alpha:evt-empty-whitelist") is None

            challenge = client.post(
                url,
                json={
                    "type": "url_verification",
                    "challenge": "ping-sec",
                    "token": "verify-secret",
                },
            )
            assert challenge.status_code == 200, challenge.text
            assert challenge.json() == {"challenge": "ping-sec"}
        finally:
            conn.close()

    def test_cats002_allow_all_senders_must_be_explicitly_true(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            created = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {
                        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                        "verification_token": "verify-secret",
                        "allow_all_senders": True,
                    },
                },
            )
            assert created.status_code == 200, created.text
            assert created.json()["connector"]["config"]["allow_all_senders"] is True
            resp = client.post(
                "/api/cats/cat-alpha/connectors/feishu/events",
                json={
                    "schema": "2.0",
                    "header": {
                        "event_id": "evt-allow-all",
                        "event_type": "im.message.receive_v1",
                        "token": "verify-secret",
                    },
                    "event": {
                        "sender": {"sender_id": {"open_id": "ou_stranger"}},
                        "message": {"chat_id": "oc_chat", "content": "hi"},
                    },
                },
            )
            assert resp.status_code == 200, resp.text
            assert resp.json()["status"] == "queued"
        finally:
            conn.close()

    def test_cats003_host_traces_requires_owner_session(self, tmp_path, monkeypatch):
        from fastapi import HTTPException
        from fastapi.testclient import TestClient

        def _owner_session(request):
            if request.headers.get("authorization") != "Bearer good":
                raise HTTPException(status_code=401, detail="unauthorized")
            return SimpleNamespace(owner="test")

        wrapped, _app, conn, _chat_calls, _data = _install_o2_app(
            monkeypatch,
            tmp_path,
            routes_runtime=SimpleNamespace(_owner_session=_owner_session),
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            unauth = client.get("/api/cats/cat-alpha/host-traces")
            assert unauth.status_code == 401, unauth.text
            authed = client.get(
                "/api/cats/cat-alpha/host-traces",
                headers={"Authorization": "Bearer good"},
            )
            assert authed.status_code == 200, authed.text
            assert "traces" in authed.json()
        finally:
            conn.close()

    def test_cats003_host_traces_missing_auth_dependency_fails_closed_503(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls, _data = _install_o2_app(
            monkeypatch, tmp_path, routes_runtime=None
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            response = client.get("/api/cats/cat-alpha/host-traces")
            assert response.status_code == 503, response.text
            assert response.json() == {"detail": "handoff_unavailable"}
        finally:
            conn.close()

    def test_cats003_record_tool_step_redacts_args_and_output_before_persist(self, tmp_path):
        import sqlite3

        db_path = tmp_path / "traces-sec1.db"
        store = host.RunTraceStore(db_path)
        secrets = (
            "super-secret-token-123",
            "sid-cookie-secret",
            "csrf-secret",
            "app-secret-value",
            "tok-123",
            "key-secret-abc",
            "leak-bearer-token-999",
            "csrf-leak",
            "secret-leak",
            "sk-super-secret-key-0123456789",
        )
        raw_step = {
            "id": "step-sec",
            "name": "read_file",
            "status": "failed",
            "args": {
                "path": "README.md",
                "authorization": "Bearer super-secret-token-123",
                "headers": {
                    "cookie": "sid-cookie-secret",
                    "x-cats-csrf": "csrf-secret",
                },
                "app_secret": "app-secret-value",
                "token": "tok-123",
                "query": {"api_key": "key-secret-abc"},
            },
            "output": (
                "OK Authorization: Bearer leak-bearer-token-999 "
                "x-cats-csrf: csrf-leak app_secret=secret-leak "
                "sk-super-secret-key-0123456789"
            ),
        }
        store.record_tool_step("cat-sec", "run-sec", raw_step)
        traces = store.get_cat_traces("cat-sec")
        recorded = traces["run-sec"]["tool_steps"][0]
        assert recorded["id"] == "step-sec"
        assert recorded["args"]["path"] == "README.md"
        assert recorded["args"]["authorization"] == "[redacted]"
        assert recorded["args"]["headers"]["cookie"] == "[redacted]"
        assert recorded["args"]["headers"]["x-cats-csrf"] == "[redacted]"
        assert recorded["args"]["app_secret"] == "[redacted]"
        assert recorded["args"]["token"] == "[redacted]"
        assert recorded["args"]["query"]["api_key"] == "[redacted]"
        serialized = json.dumps(recorded)
        for secret in secrets:
            assert secret not in serialized, secret
        assert "[redacted]" in serialized

        store.persist_run("cat-sec", "run-sec")
        store.close()
        raw_conn = sqlite3.connect(str(db_path))
        try:
            tool_steps_json = raw_conn.execute(
                "SELECT tool_steps_json FROM run_traces WHERE run_id = 'run-sec'"
            ).fetchone()[0]
        finally:
            raw_conn.close()
        for secret in secrets:
            assert secret not in tool_steps_json, secret
        fresh = host.RunTraceStore(db_path)
        try:
            fresh_steps = fresh.get_cat_traces("cat-sec")["run-sec"]["tool_steps"]
            assert fresh_steps[0]["args"]["authorization"] == "[redacted]"
            for secret in secrets:
                assert secret not in json.dumps(fresh_steps)
        finally:
            fresh.close()


class TestSec2HighSeverity:
    def _auth_headers(self, cat_id: str | None = None) -> dict[str, str]:
        headers = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }
        if cat_id is not None:
            headers["X-Cats-Call-Cat-Id"] = cat_id
        return headers

    def test_cats016_feishu_app_credentials_send_via_official_api(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        created = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_type": "feishu",
                "config": {
                    "app_id": "cli_0123456789abcdef",
                    "app_secret": "secret-value-9876",
                    "region": "feishu",
                    "owner_open_id": "ou_owner_config",
                },
            },
        )
        assert created.status_code == 200, created.text

        calls: list[dict] = []

        def fake_transport(method, url, headers, body):
            import json as _json

            parsed = _json.loads(body) if isinstance(body, str) and body else None
            calls.append(
                {"method": method, "url": url, "headers": dict(headers), "body": parsed}
            )
            if url.endswith("/open-apis/auth/v3/tenant_access_token/internal"):
                assert parsed == {
                    "app_id": "cli_0123456789abcdef",
                    "app_secret": "secret-value-9876",
                }
                return 200, {"code": 0, "tenant_access_token": "t-secret-token-abc", "expire": 7200}
            if "/open-apis/im/v1/messages" in url:
                assert headers.get("Authorization") == "Bearer t-secret-token-abc"
                assert parsed["receive_id"] in ("oc_chat_123", "ou_owner_config")
                assert parsed["msg_type"] == "text"
                assert _json.loads(parsed["content"])["text"].endswith("All green") or _json.loads(
                    parsed["content"]
                )["text"] == "Hello\n\nOwner"
                return 200, {"code": 0, "data": {"message_id": "om_1"}}
            raise AssertionError(f"unexpected url {url}")

        monkeypatch.setattr(host, "_FEISHU_HTTP_TRANSPORT", fake_transport)
        sent = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={
                "title": "Build done",
                "content": "All green",
                "receive_id": "oc_chat_123",
            },
        )
        assert sent.status_code == 200, sent.text
        body = sent.json()
        assert body["ok"] is True
        assert body["detail"] == "sent_via_feishu_app_api"
        assert "secret-value-9876" not in sent.text
        assert "t-secret-token-abc" not in sent.text
        assert len(calls) == 2
        assert calls[0]["url"].endswith("/open-apis/auth/v3/tenant_access_token/internal")
        assert "receive_id_type=chat_id" in calls[1]["url"]

        # open_id prefix inference + owner_open_id fallback both work.
        calls.clear()
        sent_open = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Hello", "content": "Owner"},
        )
        assert sent_open.status_code == 200, sent_open.text
        assert calls[1]["body"]["receive_id"] == "ou_owner_config"
        assert "receive_id_type=open_id" in calls[1]["url"]

        # Token failure is 502 feishu_token_failed and never leaks secrets.
        calls.clear()
        monkeypatch.setattr(
            host,
            "_FEISHU_HTTP_TRANSPORT",
            lambda method, url, headers, body: (200, {"code": 10003, "msg": "bad app secret secret-value-9876"}),
        )
        token_failed = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Hi", "content": "Body", "receive_id": "ou_user_1"},
        )
        assert token_failed.status_code == 502
        assert token_failed.json()["error"]["code"] == "feishu_token_failed"
        assert "secret-value-9876" not in token_failed.text

        # Send failure is 502 feishu_send_failed and redacts the token.
        def send_fail_transport(method, url, headers, body):
            if url.endswith("/open-apis/auth/v3/tenant_access_token/internal"):
                return 200, {"code": 0, "tenant_access_token": "t-leak-token-xyz"}
            return 200, {"code": 230001, "msg": "send failed t-leak-token-xyz"}

        monkeypatch.setattr(host, "_FEISHU_HTTP_TRANSPORT", send_fail_transport)
        send_failed = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Hi", "content": "Body", "open_id": "ou_user_1"},
        )
        assert send_failed.status_code == 502
        assert send_failed.json()["error"]["code"] == "feishu_send_failed"
        assert "t-leak-token-xyz" not in send_failed.text
        conn.close()

    def test_cats016_missing_receive_id_rejected_before_token_request(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        created = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_type": "feishu",
                "config": {
                    "app_id": "cli_0123456789abcdef",
                    "app_secret": "secret-value-9876",
                },
            },
        )
        assert created.status_code == 200, created.text
        calls: list[str] = []

        def fake_transport(method, url, headers, body):
            calls.append(url)
            return 200, {"code": 0, "tenant_access_token": "tok"}

        monkeypatch.setattr(host, "_FEISHU_HTTP_TRANSPORT", fake_transport)
        missing = client.post(
            "/api/cats/cat-alpha/connectors/feishu/send",
            headers=_O2_HEADERS,
            json={"title": "Hi", "content": "Body"},
        )
        assert missing.status_code == 400
        assert missing.json()["error"]["code"] == "missing_receive_id"
        assert calls == []
        conn.close()

    def test_cats011_automation_run_idempotency_key_dedupes_wake(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls, _data = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        automation_id = client.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={
                "name": "日报",
                "prompt": "生成今日日报",
                "schedule_type": "cron",
                "schedule_expr": "0 9 * * *",
            },
        ).json()["automation"]["automation_id"]
        key = f"auto:{automation_id}:1766000000000"
        first = client.post(
            f"/api/cats/cat-alpha/automations/{automation_id}/run",
            headers=_O2_HEADERS,
            json={"idempotency_key": key, "client_message_id": key},
        )
        assert first.status_code == 200, first.text
        assert first.json().get("duplicate") is not True
        assert len(chat_calls) == 1
        assert chat_calls[0]["body"]["client_message_id"] == key
        assert (
            wrapped._session_scopes.lookup("cat-alpha", key) == f"auto:{automation_id}"
        )
        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (automation_id,)).fetchone())
        saved = json.loads(row["external_id"])
        assert saved["last_idempotency_key"] == key
        assert saved["last_mode"] == "chat_wake"

        second = client.post(
            f"/api/cats/cat-alpha/automations/{automation_id}/run",
            headers=_O2_HEADERS,
            json={"idempotency_key": key, "client_message_id": key},
        )
        assert second.status_code == 200, second.text
        assert second.json().get("duplicate") is True
        assert len(chat_calls) == 1
        conn.close()

        # A failed run with a key is not treated as completed, so retry still runs.
        fail_dir = tmp_path / "fail"
        fail_dir.mkdir()
        wrapped2, _app2, conn2, calls2, _data2 = _install_o2_app(
            monkeypatch, fail_dir, chat_status=500
        )
        client2 = TestClient(wrapped2, raise_server_exceptions=False)
        auto2 = client2.post(
            "/api/cats/cat-alpha/automations",
            headers=_O2_HEADERS,
            json={
                "name": "坏任务",
                "prompt": "失败",
                "schedule_type": "cron",
                "schedule_expr": "0 9 * * *",
            },
        ).json()["automation"]["automation_id"]
        key2 = f"auto:{auto2}:1766000000001"
        failed1 = client2.post(
            f"/api/cats/cat-alpha/automations/{auto2}/run",
            headers=_O2_HEADERS,
            json={"idempotency_key": key2},
        )
        failed2 = client2.post(
            f"/api/cats/cat-alpha/automations/{auto2}/run",
            headers=_O2_HEADERS,
            json={"idempotency_key": key2},
        )
        assert failed1.status_code == 502
        assert failed2.status_code == 502
        assert len(calls2) == 2
        conn2.close()

    def test_cats012_mail_identity_required_and_handoff_cat_id_enforced(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = TestCatMail()._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        base = self._auth_headers()
        send_payload = {
            "from_cat_id": "cat-alpha",
            "to_cat_id": "cat-beta",
            "kind": "question",
            "subject": "Identity",
            "body": "Check header",
        }
        missing = client.post("/api/cats/mail/send", headers=base, json=send_payload)
        assert missing.status_code == 403
        assert missing.json()["error"]["code"] == "missing_cat_identity"
        blank = client.post(
            "/api/cats/mail/send",
            headers={**base, "X-Cats-Call-Cat-Id": "   "},
            json=send_payload,
        )
        assert blank.status_code == 403
        assert blank.json()["error"]["code"] == "missing_cat_identity"
        mismatch = client.post(
            "/api/cats/mail/send",
            headers={**base, "X-Cats-Call-Cat-Id": "cat-beta"},
            json=send_payload,
        )
        assert mismatch.status_code == 403
        assert mismatch.json()["error"]["code"] == "cat_identity_mismatch"
        assert chat_calls == []

        sent = client.post(
            "/api/cats/mail/send",
            headers={**base, "X-Cats-Call-Cat-Id": "cat-alpha"},
            json=send_payload,
        )
        assert sent.status_code == 200, sent.text
        mail_id = sent.json()["mail_id"]
        reply_payload = {"mail_id": mail_id, "from_cat_id": "cat-beta", "body": "Done"}
        reply_missing = client.post("/api/cats/mail/reply", headers=base, json=reply_payload)
        assert reply_missing.status_code == 403
        assert reply_missing.json()["error"]["code"] == "missing_cat_identity"
        reply_blank = client.post(
            "/api/cats/mail/reply",
            headers={**base, "X-Cats-Call-Cat-Id": ""},
            json=reply_payload,
        )
        assert reply_blank.status_code == 403
        assert reply_blank.json()["error"]["code"] == "missing_cat_identity"
        reply_ok = client.post(
            "/api/cats/mail/reply",
            headers={**base, "X-Cats-Call-Cat-Id": "cat-beta"},
            json=reply_payload,
        )
        assert reply_ok.status_code == 200, reply_ok.text

        # Owner-wide handoff list without cat_id/assignee remains allowed.
        owner_list = client.get("/api/cats/handoff/items", headers=base)
        assert owner_list.status_code == 200, owner_list.text
        no_cat_header = client.get(
            "/api/cats/handoff/items?cat_id=cat-beta", headers=base
        )
        assert no_cat_header.status_code == 403
        assert no_cat_header.json()["error"]["code"] == "missing_cat_identity"
        wrong_cat = client.get(
            "/api/cats/handoff/items?cat_id=cat-beta",
            headers={**base, "X-Cats-Call-Cat-Id": "cat-alpha"},
        )
        assert wrong_cat.status_code == 403
        assert wrong_cat.json()["error"]["code"] == "cat_identity_mismatch"
        scoped = client.get(
            "/api/cats/handoff/items?cat_id=cat-beta",
            headers={**base, "X-Cats-Call-Cat-Id": "cat-beta"},
        )
        assert scoped.status_code == 200, scoped.text
        conn.close()

    def test_cats013_ask_reply_ask_preserves_thread_and_blocks_hop_reset(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = TestCatMail()._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        def post(path: str, payload: dict, cat_id: str):
            return client.post(path, headers=self._auth_headers(cat_id), json=payload)

        def send_mail(sender: str, recipient: str, subject: str):
            return post(
                "/api/cats/mail/send",
                {
                    "from_cat_id": sender,
                    "to_cat_id": recipient,
                    "kind": "question",
                    "subject": subject,
                    "body": f"Body for {subject}",
                },
                sender,
            )

        def meta_for(mail_id: str) -> dict:
            row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
            return json.loads(row["external_id"])

        first = send_mail("cat-alpha", "cat-beta", "Round 1")
        assert first.status_code == 200, first.text
        mail1 = first.json()["mail_id"]
        meta1 = meta_for(mail1)
        assert meta1["hop_count"] == 1
        thread_id = meta1["thread_id"]
        assert thread_id

        reply1 = post(
            "/api/cats/mail/reply",
            {"mail_id": mail1, "from_cat_id": "cat-beta", "body": "Answer 1"},
            "cat-beta",
        )
        assert reply1.status_code == 200, reply1.text
        meta1_after = meta_for(mail1)
        assert meta1_after["status"] == "replied"
        assert meta1_after["thread_id"] == thread_id
        assert meta1_after["hop_count"] == 2

        second = send_mail("cat-alpha", "cat-beta", "Round 2")
        assert second.status_code == 200, second.text
        mail2 = second.json()["mail_id"]
        meta2 = meta_for(mail2)
        assert meta2["thread_id"] == thread_id
        assert meta2["hop_count"] == 3
        assert meta2["parent_mail_id"] == mail1

        reply2 = post(
            "/api/cats/mail/reply",
            {"mail_id": mail2, "from_cat_id": "cat-beta", "body": "Answer 2"},
            "cat-beta",
        )
        assert reply2.status_code == 200, reply2.text
        assert meta_for(mail2)["hop_count"] == 4

        third = send_mail("cat-alpha", "cat-beta", "Round 3")
        assert third.status_code == 200, third.text
        mail3 = third.json()["mail_id"]
        meta3 = meta_for(mail3)
        assert meta3["thread_id"] == thread_id
        assert meta3["hop_count"] == 5

        reply3 = post(
            "/api/cats/mail/reply",
            {"mail_id": mail3, "from_cat_id": "cat-beta", "body": "Answer 3"},
            "cat-beta",
        )
        assert reply3.status_code == 200, reply3.text
        assert meta_for(mail3)["hop_count"] == 6

        rejected = send_mail("cat-alpha", "cat-beta", "Round 4")
        assert rejected.status_code == 400
        assert rejected.json()["error"]["code"] == "max_hops_exceeded"
        conn.close()

    def test_cats003_p2_camelcase_keys_and_thinking_redacted(self, tmp_path):
        import sqlite3

        sanitized = host._sanitize_trace_value(
            {
                "apiKey": "key-value-123",
                "accessToken": "access-value-456",
                "appSecret": "app-secret-789",
                "verificationToken": "verify-value-abc",
                "authToken": "auth-value-def",
                "normalField": "visible",
            }
        )
        assert sanitized["apiKey"] == "[redacted]"
        assert sanitized["accessToken"] == "[redacted]"
        assert sanitized["appSecret"] == "[redacted]"
        assert sanitized["verificationToken"] == "[redacted]"
        assert sanitized["authToken"] == "[redacted]"
        assert sanitized["normalField"] == "visible"

        db_path = tmp_path / "traces-sec2.db"
        store = host.RunTraceStore(db_path)
        store.append_thinking(
            "cat-sec2",
            "run-sec2",
            "thinking Bearer thinking-token-999 sk-thinking-secret-0123456789 apiKey=api-value-xyz",
        )
        first_trace = store.get_cat_traces("cat-sec2")["run-sec2"]["thinking"]
        for secret in ("thinking-token-999", "sk-thinking-secret-0123456789", "api-value-xyz"):
            assert secret not in first_trace, secret
        store.persist_run("cat-sec2", "run-sec2")
        store.close()
        raw_conn = sqlite3.connect(str(db_path))
        try:
            persisted = raw_conn.execute(
                "SELECT thinking FROM run_traces WHERE run_id = 'run-sec2'"
            ).fetchone()[0]
        finally:
            raw_conn.close()
        for secret in ("thinking-token-999", "sk-thinking-secret-0123456789", "api-value-xyz"):
            assert secret not in persisted, secret
        fresh = host.RunTraceStore(db_path)
        try:
            assert "thinking-token-999" not in fresh.get_cat_traces("cat-sec2")["run-sec2"]["thinking"]
        finally:
            fresh.close()

    def test_g04_cats013_ttl_expires_thread_and_new_thread_escapes_hop_ceiling(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = TestCatMail()._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        def post(path: str, payload: dict, cat_id: str):
            return client.post(path, headers=self._auth_headers(cat_id), json=payload)

        def send_mail(sender: str, recipient: str, subject: str, **extra):
            return post(
                "/api/cats/mail/send",
                {
                    "from_cat_id": sender,
                    "to_cat_id": recipient,
                    "kind": "question",
                    "subject": subject,
                    "body": f"Body for {subject}",
                    **extra,
                },
                sender,
            )

        def meta_for(mail_id: str) -> dict:
            row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
            return json.loads(row["external_id"])

        first = send_mail("cat-alpha", "cat-beta", "Fresh 1")
        assert first.status_code == 200, first.text
        mail1 = first.json()["mail_id"]
        thread1 = meta_for(mail1)["thread_id"]
        reply1 = post(
            "/api/cats/mail/reply",
            {"mail_id": mail1, "from_cat_id": "cat-beta", "body": "Answer 1"},
            "cat-beta",
        )
        assert reply1.status_code == 200, reply1.text

        # Within TTL: ask -> reply -> ask keeps threading and increments hops.
        second = send_mail("cat-alpha", "cat-beta", "Fresh 2")
        assert second.status_code == 200, second.text
        mail2 = second.json()["mail_id"]
        meta2 = meta_for(mail2)
        assert meta2["thread_id"] == thread1
        assert meta2["hop_count"] == 3

        # Backdate every replied cat_mail beyond the TTL window.
        for row in conn.execute("SELECT item_uid, external_id FROM items WHERE source = 'cat_mail'").fetchall():
            meta = json.loads(row["external_id"])
            if meta.get("status") == "replied":
                meta["replied_at"] = "2020-01-01T00:00:00Z"
                meta["updated_at"] = "2020-01-01T00:00:00Z"
                conn.execute(
                    "UPDATE items SET external_id = ?, updated_at = ? WHERE item_uid = ?",
                    (json.dumps(meta), "2020-01-01T00:00:00Z", row["item_uid"]),
                )
        conn.commit()

        third = send_mail("cat-alpha", "cat-beta", "After TTL")
        assert third.status_code == 200, third.text
        mail3 = third.json()["mail_id"]
        meta3 = meta_for(mail3)
        assert meta3["thread_id"] and meta3["thread_id"] != thread1
        assert meta3["hop_count"] == 1
        assert not meta3.get("parent_mail_id")

        # Explicit new_thread starts a fresh thread even when a fresh context exists.
        reply3 = post(
            "/api/cats/mail/reply",
            {"mail_id": mail3, "from_cat_id": "cat-beta", "body": "Answer 3"},
            "cat-beta",
        )
        assert reply3.status_code == 200, reply3.text
        fourth = send_mail("cat-alpha", "cat-beta", "Explicit new thread", new_thread=True)
        assert fourth.status_code == 200, fourth.text
        meta4 = meta_for(fourth.json()["mail_id"])
        assert meta4["thread_id"] != meta3["thread_id"]
        assert meta4["hop_count"] == 1

        # Conflicting explicit options are rejected.
        conflict = send_mail(
            "cat-alpha",
            "cat-beta",
            "Bad options",
            new_thread=True,
            reply_to_mail_id=mail1,
        )
        assert conflict.status_code == 400
        assert conflict.json()["error"]["code"] == "invalid_new_thread"
        conn.close()

    def test_g04_secretkey_privatekey_and_historical_tool_steps_redacted(self, tmp_path):
        sanitized = host._sanitize_trace_value(
            {
                "secretKey": "secret-key-value-111",
                "privateKey": "private-key-value-222",
                "publicKey": "public-key-visible",
                "sortKey": "sort-key-visible",
                "nested": {"secretKey": "nested-secret-333", "private_key": "nested-private-444"},
            }
        )
        assert sanitized["secretKey"] == "[redacted]"
        assert sanitized["privateKey"] == "[redacted]"
        assert sanitized["nested"]["secretKey"] == "[redacted]"
        assert sanitized["nested"]["private_key"] == "[redacted]"
        assert sanitized["publicKey"] == "public-key-visible"
        assert sanitized["sortKey"] == "sort-key-visible"

        inline = host._redact(
            "secretKey=inline-secret-555 privateKey=inline-private-666 publicKey=public-visible-777"
        )
        assert "inline-secret-555" not in inline
        assert "inline-private-666" not in inline
        assert "publicKey=public-visible-777" in inline

        db_path = tmp_path / "traces-g04.db"
        seed = host.RunTraceStore(db_path)
        seed.append_thinking("cat-g04", "seed", "seed")
        seed.persist_run("cat-g04", "seed")
        seed.close()
        raw_conn = sqlite3.connect(str(db_path))
        try:
            raw_conn.execute(
                "INSERT INTO run_traces (run_id, cat_id, thinking, thinking_duration_ms, "
                "usage_json, tool_steps_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    "run-hist",
                    "cat-g04",
                    "thinking secretKey=think-secret-888",
                    10,
                    "{}",
                    json.dumps(
                        [
                            {
                                "id": "step-1",
                                "tool": "demo",
                                "arguments": {
                                    "secretKey": "hist-secret-999",
                                    "privateKey": "hist-private-aaa",
                                    "publicKey": "hist-public-bbb",
                                },
                            }
                        ]
                    ),
                    "2026-01-01T00:00:00Z",
                ),
            )
            raw_conn.commit()
        finally:
            raw_conn.close()

        fresh = host.RunTraceStore(db_path)
        try:
            traces = fresh.get_cat_traces("cat-g04")
            dumped = json.dumps(traces, ensure_ascii=False)
            assert "hist-secret-999" not in dumped
            assert "hist-private-aaa" not in dumped
            assert "think-secret-888" not in dumped
            assert traces["run-hist"]["tool_steps"][0]["arguments"]["secretKey"] == "[redacted]"
            assert traces["run-hist"]["tool_steps"][0]["arguments"]["privateKey"] == "[redacted]"
            assert traces["run-hist"]["tool_steps"][0]["arguments"]["publicKey"] == "hist-public-bbb"
        finally:
            fresh.close()

    def test_g04_r1_pending_outbound_asks_continue_thread_and_ttl_releases_them(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _chat_calls = TestCatMail()._install(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        def post(path: str, payload: dict, cat_id: str):
            return client.post(path, headers=self._auth_headers(cat_id), json=payload)

        def send_mail(sender: str, recipient: str, subject: str, **extra):
            return post(
                "/api/cats/mail/send",
                {
                    "from_cat_id": sender,
                    "to_cat_id": recipient,
                    "kind": "question",
                    "subject": subject,
                    "body": f"Body for {subject}",
                    **extra,
                },
                sender,
            )

        def meta_for(mail_id: str) -> dict:
            row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (mail_id,)).fetchone())
            return json.loads(row["external_id"])

        # No reply is ever sent. The sender's second/third ask before the first
        # reply arrives must stay on the same thread with incremented hops.
        first = send_mail("cat-alpha", "cat-beta", "Pending ask 1")
        assert first.status_code == 200, first.text
        mail1 = first.json()["mail_id"]
        meta1 = meta_for(mail1)
        assert meta1["status"] == "pending"
        assert meta1["hop_count"] == 1
        thread_id = meta1["thread_id"]
        assert thread_id

        expected_hop = 1
        previous_mail_id = mail1
        for index in range(2, host.MAX_CAT_MAIL_HOPS + 1):
            asked = send_mail("cat-alpha", "cat-beta", f"Pending ask {index}")
            assert asked.status_code == 200, asked.text
            mail_id = asked.json()["mail_id"]
            meta = meta_for(mail_id)
            assert meta["status"] == "pending"
            assert meta["thread_id"] == thread_id
            assert meta["hop_count"] == index
            assert meta["parent_mail_id"] == previous_mail_id
            assert meta["root_mail_id"] == thread_id
            expected_hop = index
            previous_mail_id = mail_id
        assert expected_hop == host.MAX_CAT_MAIL_HOPS

        # Continuous unreplied asks still hit the hop ceiling.
        over_limit = send_mail("cat-alpha", "cat-beta", "Pending ask beyond limit")
        assert over_limit.status_code == 400
        assert over_limit.json()["error"]["code"] == "max_hops_exceeded"

        # Backdate pending cat_mail rows beyond TTL -> new ask can open a fresh thread.
        for row in conn.execute(
            "SELECT item_uid, external_id FROM items WHERE source = 'cat_mail'"
        ).fetchall():
            meta = json.loads(row["external_id"])
            meta["created_at"] = "2020-01-01T00:00:00Z"
            meta["replied_at"] = "2020-01-01T00:00:00Z"
            meta["updated_at"] = "2020-01-01T00:00:00Z"
            conn.execute(
                "UPDATE items SET external_id = ?, updated_at = ? WHERE item_uid = ?",
                (json.dumps(meta), "2020-01-01T00:00:00Z", row["item_uid"]),
            )
        conn.commit()

        fresh = send_mail("cat-alpha", "cat-beta", "After pending TTL")
        assert fresh.status_code == 200, fresh.text
        fresh_meta = meta_for(fresh.json()["mail_id"])
        assert fresh_meta["thread_id"] and fresh_meta["thread_id"] != thread_id
        assert fresh_meta["hop_count"] == 1
        assert not fresh_meta.get("parent_mail_id")
        conn.close()

    def test_g04_r2_composite_sensitive_key_stems_and_pem_private_key_redaction(self):
        private_pem = (
            "-----BEGIN RSA PRIVATE KEY-----\n"
            "MIIEpAIBAAKCAQEAvery-private-material\n"
            "-----END RSA PRIVATE KEY-----"
        )
        public_pem = (
            "-----BEGIN PUBLIC KEY-----\n"
            "PUBLIC-KEY-MATERIAL-VISIBLE\n"
            "-----END PUBLIC KEY-----"
        )
        sanitized = host._sanitize_trace_value(
            {
                "clientSecretKey": "client-secret-value-111",
                "privateKeyPem": private_pem,
                "secretKeyValue": "secret-key-value-222",
                "apiKeyValue": "api-key-value-333",
                "accessTokenValue": "access-token-value-444",
                "authTokenValue": "auth-token-value-555",
                "verificationTokenValue": "verify-token-value-666",
                "publicKey": "public-key-visible",
                "sortKey": "sort-key-visible",
                "publicKeyPem": public_pem,
                "nested": {
                    "clientSecretKey": "nested-client-secret-777",
                    "privateKeyPem": private_pem,
                },
            }
        )
        for key in (
            "clientSecretKey",
            "privateKeyPem",
            "secretKeyValue",
            "apiKeyValue",
            "accessTokenValue",
            "authTokenValue",
            "verificationTokenValue",
        ):
            assert sanitized[key] == "[redacted]", key
        assert sanitized["nested"]["clientSecretKey"] == "[redacted]"
        assert sanitized["nested"]["privateKeyPem"] == "[redacted]"
        assert sanitized["publicKey"] == "public-key-visible"
        assert sanitized["sortKey"] == "sort-key-visible"
        assert sanitized["publicKeyPem"] == public_pem

        inline = host._redact(
            "clientSecretKey=inline-client-111 privateKeyPem=inline-pem-222 "
            "secretKeyValue=inline-secret-333 publicKey=public-visible-444 sortKey=sort-visible-555"
        )
        for secret in ("inline-client-111", "inline-pem-222", "inline-secret-333"):
            assert secret not in inline, secret
        assert "publicKey=public-visible-444" in inline
        assert "sortKey=sort-visible-555" in inline

        pem_text = f"before\n{private_pem}\nafter"
        redacted_pem = host._redact(pem_text)
        assert "very-private-material" not in redacted_pem
        assert "BEGIN RSA PRIVATE KEY" not in redacted_pem
        assert "[redacted]" in redacted_pem
        assert "before" in redacted_pem and "after" in redacted_pem

        openssh_private = (
            "-----BEGIN OPENSSH PRIVATE KEY-----\n"
            "b3BlbnNzaC1rZXktdjEAAAAAopensshsecret\n"
            "-----END OPENSSH PRIVATE KEY-----"
        )
        redacted_openssh = host._redact(openssh_private)
        assert "opensshsecret" not in redacted_openssh
        assert "[redacted]" in redacted_openssh

        # Public key PEM blocks must remain intact.
        assert host._redact(public_pem) == public_pem

    def test_g04_memory_history_and_byte_exact_undo_routes(self, tmp_path, monkeypatch):
        import importlib.util
        from pathlib import Path

        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, data_dir = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)

        memory_files_path = Path(r"D:\workspace\nexuscode\cats\cats\memory_files.py")
        assert memory_files_path.exists(), "real MemoryFiles module is required for G-04 verification"
        spec = importlib.util.spec_from_file_location("cats_memory_files_g04", memory_files_path)
        assert spec is not None and spec.loader is not None
        memory_mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = memory_mod
        spec.loader.exec_module(memory_mod)
        monkeypatch.setitem(sys.modules, "cats.memory_files", memory_mod)

        memory_root = data_dir / "memory"
        initial = memory_mod.MemoryFiles(memory_root, ensure=True)
        baseline_bytes = initial.read_bytes("MEMORY.md")
        assert (memory_root / "MEMORY.md").exists()

        conn.executemany(
            "INSERT INTO cat_chat_messages (message_id, cat_id, role, status, content, run_id, "
            "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ("g04-m1", "cat-alpha", "user", "committed", "G-04 question", "r1", "2026-12-19T01:00:00Z", "2026-12-19T01:00:00Z"),
                ("g04-m2", "cat-alpha", "assistant", "completed", "G-04 answer", "r1", "2026-12-19T01:01:00Z", "2026-12-19T01:01:00Z"),
            ],
        )
        builtin_id = client.get("/api/cats/cat-alpha/automations", headers=_O2_HEADERS).json()[
            "automations"
        ][0]["automation_id"]

        ran = client.post(
            f"/api/cats/cat-alpha/automations/{builtin_id}/run", headers=_O2_HEADERS
        )
        assert ran.status_code == 200, ran.text
        body = ran.json()
        assert body["mode"] == "memory_files"
        record = body["summary_record"]
        assert record["learned"] == 1
        assert record["filed"] == 0
        assert record["row_id"] == "MEMORY.md@2"
        assert "学到 1 条" in body["automation"]["last_summary"]
        assert "可撤销" in body["automation"]["last_summary"]
        assert body["automation"]["last_summary_record"]["row_id"] == "MEMORY.md@2"
        row = dict(conn.execute("SELECT * FROM items WHERE item_uid = ?", (builtin_id,)).fetchone())
        meta = json.loads(row["external_id"])
        assert meta["last_summary_record"]["learned"] == 1
        assert meta["last_summary_record"]["row_id"] == "MEMORY.md@2"
        changed_bytes = (memory_root / "MEMORY.md").read_bytes()
        assert changed_bytes != baseline_bytes

        history = client.get("/api/cats/cat-alpha/memory/history?limit=20", headers=_O2_HEADERS)
        assert history.status_code == 200, history.text
        history_body = history.json()
        assert history_body["items"], history_body
        latest = history_body["items"][0]
        assert latest["row_id"] == "MEMORY.md@2"
        assert latest["op"] == "add_fact"
        assert latest["can_undo"] is True
        assert latest["at"]
        assert "整理记忆" in latest["summary"]

        undone = client.post(
            "/api/cats/cat-alpha/memory/undo",
            headers=_O2_HEADERS,
            json={"row_id": latest["row_id"]},
        )
        assert undone.status_code == 200, undone.text
        undo_body = undone.json()
        assert undo_body["ok"] is True
        assert undo_body["row_id"] == "MEMORY.md@2"
        assert undo_body["restored_version"] == 1
        assert undo_body["automation"]["last_summary"] == "已撤销本次记忆整理"
        assert undo_body["automation"]["last_summary_record"] is None
        assert (memory_root / "MEMORY.md").read_bytes() == baseline_bytes

        after_history = client.get("/api/cats/cat-alpha/memory/history?limit=20", headers=_O2_HEADERS)
        assert after_history.status_code == 200, after_history.text
        after_items = after_history.json()["items"]
        assert after_items[0]["op"] == "undo"
        assert after_items[0]["can_undo"] is True
        old_row = next(item for item in after_items if item["row_id"] == "MEMORY.md@2")
        assert old_row["can_undo"] is False

        again = client.post(
            "/api/cats/cat-alpha/memory/undo",
            headers=_O2_HEADERS,
            json={"row_id": "MEMORY.md@2"},
        )
        assert again.status_code == 409
        assert again.json()["error"]["code"] in ("memory_undo_conflict", "memory_undo_unavailable")

        missing = client.post(
            "/api/cats/cat-alpha/memory/undo",
            headers=_O2_HEADERS,
            json={"row_id": "MEMORY.md@999"},
        )
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "memory_history_not_found"

        invalid = client.post(
            "/api/cats/cat-alpha/memory/undo",
            headers=_O2_HEADERS,
            json={},
        )
        assert invalid.status_code == 400
        assert invalid.json()["error"]["code"] == "invalid_row_id"

        # Fail closed when the MemoryFiles backend module is unavailable.
        monkeypatch.delitem(sys.modules, "cats.memory_files", raising=False)
        unavailable = client.get("/api/cats/cat-alpha/memory/history", headers=_O2_HEADERS)
        assert unavailable.status_code == 503
        assert unavailable.json()["error"]["code"] == "memory_unavailable"
        conn.close()


class TestB2P0SessionScopeAndWakeCredentials:
    """Batch B2: no wake credentials on disk + persisted scope + scoped history."""

    # ------------------------------------------------------------------ #
    # 1) Wake queue never persists credentials
    # ------------------------------------------------------------------ #
    def test_b2_wake_queue_payload_never_persists_credentials_and_survives_restart(self, tmp_path):
        db_path = tmp_path / "cats_host_state.db"
        queue = host.CatMailWakeQueue(db_path)
        secret_headers = {
            "Authorization": "Bearer B2-SECRET-AUTH-1",
            "Cookie": "cats_session=B2-SECRET-COOKIE-2",
            "X-Cats-CSRF": "B2-SECRET-CSRF-3",
            "Origin": "http://127.0.0.1:18900",
        }
        wake_key = "cat_mail:cat-beta:mail-b2-1"
        queue.store_wake_headers(wake_key, secret_headers)
        assert queue.enqueue(
            wake_key,
            "cat-beta",
            "cat_mail",
            {
                "content": "hello",
                "client_message_id": "cid-1",
                "session_scope": "mail",
                "headers_ref": wake_key,
            },
        ) is True
        pending = queue.get(wake_key)
        assert pending["payload"] == {
            "content": "hello",
            "client_message_id": "cid-1",
            "session_scope": "mail",
            "headers_ref": wake_key,
        }
        raw_conn = sqlite3.connect(db_path)
        try:
            raw_payload = raw_conn.execute(
                "SELECT payload_json FROM cat_mail_wakes WHERE wake_key = ?", (wake_key,)
            ).fetchone()[0]
        finally:
            raw_conn.close()
        lowered = raw_payload.lower()
        for needle in ("authorization", "cookie", "csrf", "bearer", "b2-secret"):
            assert needle not in lowered, (needle, raw_payload)
        # Real headers are available in-process only.
        assert queue.get_wake_headers(wake_key)["authorization"] == "Bearer B2-SECRET-AUTH-1"
        queue.close()

        # Simulated restart: a brand new queue instance on the same DB.
        reopened = host.CatMailWakeQueue(db_path)
        try:
            restarted = reopened.get(wake_key)
            assert restarted["status"] == "pending"
            assert "headers" not in restarted["payload"]
            assert restarted["payload"]["headers_ref"] == wake_key
            # Process-local credentials are gone after restart -> fail closed.
            assert reopened.get_wake_headers(wake_key) is None
            db_bytes = db_path.read_bytes()
            wal_path = db_path.with_name(db_path.name + "-wal")
            wal_bytes = wal_path.read_bytes() if wal_path.exists() else b""
            for blob in (db_bytes, wal_bytes):
                for needle in (b"B2-SECRET-AUTH-1", b"B2-SECRET-COOKIE-2", b"B2-SECRET-CSRF-3"):
                    assert needle not in blob
        finally:
            reopened.close()

    def test_b2_legacy_pending_row_credentials_are_migrated_to_memory(self, tmp_path):
        db_path = tmp_path / "cats_host_state.db"
        seed = host.CatMailWakeQueue(db_path)
        seed.close()

        wake_key = "cat_mail:cat-beta:legacy-1"
        legacy_payload = {
            "content": "legacy hello",
            "client_message_id": "cid-legacy",
            "session_scope": "mail",
            "headers": {
                "authorization": "Bearer B2-LEGACY-AUTH-9",
                "cookie": "cats_session=B2-LEGACY-COOKIE-8",
                "x-cats-csrf": "B2-LEGACY-CSRF-7",
                "origin": "http://127.0.0.1:18900",
            },
        }
        raw_conn = sqlite3.connect(db_path)
        try:
            raw_conn.execute(
                "INSERT INTO cat_mail_wakes (wake_key, cat_id, source, payload_json, status, "
                "attempts, next_attempt_at, last_error, created_at) "
                "VALUES (?, 'cat-beta', 'cat_mail', ?, 'pending', 0, 0, NULL, 1.0)",
                (wake_key, json.dumps(legacy_payload, sort_keys=True)),
            )
            raw_conn.commit()
        finally:
            raw_conn.close()

        migrated = host.CatMailWakeQueue(db_path)
        try:
            row = migrated.get(wake_key)
            assert row["status"] == "pending"
            assert "headers" not in row["payload"]
            assert row["payload"]["headers_ref"] == wake_key
            assert row["payload"]["content"] == "legacy hello"
            assert row["payload"]["client_message_id"] == "cid-legacy"
            headers = migrated.get_wake_headers(wake_key)
            assert headers is not None
            assert headers["authorization"] == "Bearer B2-LEGACY-AUTH-9"
            assert headers["x-cats-csrf"] == "B2-LEGACY-CSRF-7"
            raw_conn = sqlite3.connect(db_path)
            try:
                raw_payload = raw_conn.execute(
                    "SELECT payload_json FROM cat_mail_wakes WHERE wake_key = ?", (wake_key,)
                ).fetchone()[0]
            finally:
                raw_conn.close()
            lowered = raw_payload.lower()
            for needle in ("authorization", "cookie", "csrf", "bearer", "b2-legacy"):
                assert needle not in lowered, (needle, raw_payload)
            assert b"B2-LEGACY-AUTH-9" not in db_path.read_bytes()
        finally:
            migrated.close()

    def test_b2_wake_queue_enqueue_strips_sensitive_keys_and_lru_caps_memory(self, tmp_path):
        db_path = tmp_path / "cats_host_state.db"
        queue = host.CatMailWakeQueue(db_path, max_memory_headers=2)
        try:
            # Defense in depth: direct enqueue can never persist sensitive keys.
            assert queue.enqueue(
                "k-direct",
                "cat-beta",
                "cat_mail",
                {
                    "content": "x",
                    "headers": {"authorization": "Bearer DIRECT-LEAK-1"},
                    "token": "tok-LEAK-2",
                    "keep": "ok",
                },
            ) is True
            direct = queue.get("k-direct")
            assert direct["payload"] == {"content": "x", "keep": "ok"}
            raw_conn = sqlite3.connect(db_path)
            try:
                raw_payload = raw_conn.execute(
                    "SELECT payload_json FROM cat_mail_wakes WHERE wake_key = 'k-direct'"
                ).fetchone()[0]
            finally:
                raw_conn.close()
            assert "LEAK" not in raw_payload

            # Bounded in-memory LRU (max_memory_headers=2).
            queue.store_wake_headers("w1", {"authorization": "Bearer A"})
            queue.store_wake_headers("w2", {"authorization": "Bearer B"})
            assert queue.memory_header_count() == 2
            queue.store_wake_headers("w3", {"authorization": "Bearer C"})
            assert queue.memory_header_count() == 2
            assert queue.get_wake_headers("w1") is None  # oldest evicted
            assert queue.get_wake_headers("w2")["authorization"] == "Bearer B"
            # Touch w2 (LRU order: w3, w2) then add w4 -> w3 is evicted.
            assert queue.get_wake_headers("w2")["authorization"] == "Bearer B"
            queue.store_wake_headers("w4", {"authorization": "Bearer D"})
            assert queue.get_wake_headers("w3") is None
            assert queue.get_wake_headers("w2")["authorization"] == "Bearer B"
            assert queue.get_wake_headers("w4")["authorization"] == "Bearer D"
            queue.drop_wake_headers("w2")
            assert queue.get_wake_headers("w2") is None
        finally:
            queue.close()

    def test_b2_dispatch_uses_in_memory_credentials_then_scrubs_and_fails_closed(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, chat_calls = TestCatMail()._install(monkeypatch, tmp_path)
        monkeypatch.setenv("CATS_MAIL_WAKE_ASYNC", "1")
        client = TestClient(wrapped, raise_server_exceptions=False)
        headers = {
            "Authorization": "Bearer test-token",
            "X-Cats-CSRF": "csrf-123",
            "Origin": "http://127.0.0.1:18900",
        }
        try:
            sent = client.post(
                "/api/cats/mail/send",
                json={
                    "from_cat_id": "cat-alpha",
                    "to_cat_id": "cat-beta",
                    "kind": "question",
                    "subject": "B2 dispatch",
                    "body": "Wake with credentials from memory",
                },
                headers={**headers, "X-Cats-Call-Cat-Id": "cat-alpha"},
            )
            assert sent.status_code == 200, sent.text
            mail_id = sent.json()["mail_id"]
            wake_key = f"cat_mail:cat-beta:{mail_id}"
            wake = wrapped.wake_queue.get(wake_key)
            assert wake["status"] == "pending"
            assert "headers" not in wake["payload"]
            assert wake["payload"]["headers_ref"] == wake_key
            assert chat_calls == []

            asyncio.run(
                wrapped.wake_queue.drain_once_async(wrapped.wake_drainer.dispatch_fn)
            )
            assert len(chat_calls) == 1
            delivered = chat_calls[0]
            assert delivered["cat_id"] == "cat-beta"
            assert delivered["authorization"] == "Bearer test-token"
            assert delivered["csrf"] == "csrf-123"
            assert "Wake with credentials from memory" in delivered["body"]["content"]
            # Middleware stripped session_scope and bound it for the wake's client_message_id.
            assert "session_scope" not in delivered["body"]
            wake_cid = f"cat-mail-{mail_id}-to-cat-beta"
            assert wrapped._session_scopes.lookup("cat-beta", wake_cid) == "mail"
            # Terminal state scrubbed (incl. headers_ref) and memory entry dropped.
            done = wrapped.wake_queue.get(wake_key)
            assert done["status"] == "done"
            assert "headers_ref" not in json.loads(done["payload_json"])
            assert "csrf-123" not in done["payload_json"]
            assert "test-token" not in done["payload_json"]
            assert wrapped.wake_queue.get_wake_headers(wake_key) is None
            assert wrapped.wake_queue.memory_header_count() == 0

            # Second wake: credentials are lost from process memory (simulated
            # restart) -> dispatch fails closed, no request with empty auth is sent.
            sent2 = client.post(
                "/api/cats/mail/send",
                json={
                    "from_cat_id": "cat-alpha",
                    "to_cat_id": "cat-beta",
                    "kind": "question",
                    "subject": "B2 after restart",
                    "body": "Must not be sent without credentials",
                },
                headers={**headers, "X-Cats-Call-Cat-Id": "cat-alpha"},
            )
            assert sent2.status_code == 200, sent2.text
            mail_id2 = sent2.json()["mail_id"]
            wake_key2 = f"cat_mail:cat-beta:{mail_id2}"
            wrapped.wake_queue.drop_wake_headers(wake_key2)
            asyncio.run(
                wrapped.wake_queue.drain_once_async(wrapped.wake_drainer.dispatch_fn)
            )
            assert len(chat_calls) == 1  # nothing was sent
            after = wrapped.wake_queue.get(wake_key2)
            assert after["status"] == "pending"
            assert after["attempts"] == 1
            assert "wake_credentials_unavailable" in (after["last_error"] or "")
        finally:
            conn.close()

    # ------------------------------------------------------------------ #
    # 2) _SessionScopeStore persistence across restarts
    # ------------------------------------------------------------------ #
    def test_b2_session_scope_store_persists_across_restart_and_honours_ttl(self, tmp_path):
        db_path = tmp_path / "cats_host_state.db"
        # Pre-existing unrelated table must survive untouched.
        raw_conn = sqlite3.connect(db_path)
        raw_conn.execute("CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY, note TEXT)")
        raw_conn.execute("INSERT INTO legacy_marker (note) VALUES ('keep-me')")
        raw_conn.commit()
        raw_conn.close()

        store = host._SessionScopeStore(db_path=db_path)
        store.remember("cat-1", "client-group", "group:g1")
        store.remember("cat-1", "client-auto", "auto:a1", item_uid="item-auto-1")
        store.remember("cat-1", None, "mail", item_uid="item-mail-1")
        store.remember("cat-1", "client-bad", "group:../evil")
        store.remember_for_run("cat-1", "run-group", "group:g1")
        store.close()

        reopened = host._SessionScopeStore(db_path=db_path)
        try:
            assert reopened.lookup("cat-1", "client-group") == "group:g1"
            assert reopened.lookup("cat-1", "client-auto") == "auto:a1"
            assert reopened.lookup("cat-1", item_uid="item-auto-1") == "auto:a1"
            assert reopened.lookup("cat-1", item_uid="item-mail-1") == "mail"
            assert reopened.lookup("cat-1", None, run_id="run-group") == "group:g1"
            # Unknown/traversal scopes fail closed to private and stay isolated per Cat.
            assert reopened.lookup("cat-1", "client-bad") == "private"
            assert reopened.lookup("cat-2", "client-group") is None
            # Default TTL is permanent (expires_at NULL) and table schema matches contract.
            db_conn = sqlite3.connect(db_path)
            try:
                columns = [row[1] for row in db_conn.execute("PRAGMA table_info(cats_session_scope)")]
                assert columns == [
                    "client_message_id",
                    "cat_id",
                    "scope",
                    "created_at",
                    "expires_at",
                ]
                expires = db_conn.execute(
                    "SELECT expires_at FROM cats_session_scope WHERE client_message_id = 'client-group'"
                ).fetchone()[0]
                assert expires is None
                assert db_conn.execute("SELECT note FROM legacy_marker").fetchone()[0] == "keep-me"
            finally:
                db_conn.close()
        finally:
            reopened.close()

        # Finite TTL: expired rows are deleted on load, never silently passed through.
        ttl_db = tmp_path / "ttl_state.db"
        seed_ttl = host._SessionScopeStore(ttl_s=60.0, db_path=ttl_db)
        seed_ttl.remember("cat-1", "client-short-lived", "group:g9")
        seed_ttl.close()
        raw_conn = sqlite3.connect(ttl_db)
        raw_conn.execute(
            "UPDATE cats_session_scope SET expires_at = ? WHERE client_message_id = ?",
            (1.0, "client-short-lived"),
        )
        raw_conn.commit()
        raw_conn.close()
        expired_store = host._SessionScopeStore(ttl_s=60.0, db_path=ttl_db)
        try:
            assert expired_store.lookup("cat-1", "client-short-lived") is None
            raw_conn = sqlite3.connect(ttl_db)
            try:
                remaining = raw_conn.execute(
                    "SELECT COUNT(*) FROM cats_session_scope WHERE client_message_id = 'client-short-lived'"
                ).fetchone()[0]
            finally:
                raw_conn.close()
            assert remaining == 0
        finally:
            expired_store.close()

        # LRU eviction from memory still resolves through the persisted row.
        tiny = host._SessionScopeStore(max_entries=1, db_path=db_path)
        try:
            tiny.remember("cat-1", "client-extra", "group:g2")
            assert tiny.lookup("cat-1", "client-extra") == "group:g2"
            # "client-group" was evicted from memory by max_entries=1 but is still in SQLite.
            assert tiny.lookup("cat-1", "client-group") == "group:g1"
            assert tiny.lookup("cat-1", "client-group") == "group:g1"  # re-cached
        finally:
            tiny.close()

        # clear_cat removes both memory and persisted rows for that Cat only.
        cleaner = host._SessionScopeStore(db_path=db_path)
        try:
            cleaner.clear_cat("cat-1")
            assert cleaner.lookup("cat-1", "client-group") is None
        finally:
            cleaner.close()
        checker = host._SessionScopeStore(db_path=db_path)
        try:
            assert checker.lookup("cat-1", "client-group") is None
            assert checker.lookup("cat-1", item_uid="item-mail-1") is None
        finally:
            checker.close()

    # ------------------------------------------------------------------ #
    # 3) Executor history filtering by scope
    # ------------------------------------------------------------------ #
    @staticmethod
    def _seed_executor_db():
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE cats (cat_id TEXT PRIMARY KEY, display_name TEXT)")
        conn.execute(
            "CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT, source TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_chat_messages ("
            "message_id TEXT PRIMARY KEY, cat_id TEXT, generation INTEGER, role TEXT, "
            "client_message_id TEXT, run_id TEXT, status TEXT, content TEXT, "
            "created_at TEXT, updated_at TEXT)"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
        conn.executemany(
            "INSERT INTO cat_runs VALUES (?, 'cat-1', NULL, ?)",
            [
                ("run-home", "home_chat"),
                ("run-g1", "home_chat"),
                ("run-g2", "home_chat"),
                ("run-mention", "group_mention"),
                ("run-legacy", "home_chat"),
                ("run-auto", "home_chat"),
            ],
        )
        rows = [
            # Home/private generation-1 conversation.
            ("m-home-u", 1, "user", "client-home", "run-home", "committed", "HOME-SECRET question", "2026-12-19T01:00:00Z"),
            ("m-home-a", 1, "assistant", None, "run-home", "completed", "HOME-SECRET answer", "2026-12-19T01:01:00Z"),
            # Group g1 step (relay /chat with session_scope=group:g1).
            ("m-g1-u", 1, "user", "client-g1", "run-g1", "committed", "G1 question", "2026-12-19T02:00:00Z"),
            ("m-g1-a", 1, "assistant", None, "run-g1", "completed", "G1 answer", "2026-12-19T02:01:00Z"),
            # Group g2 step; its run is only resolvable through the sibling user row.
            ("m-g2-u", 1, "user", "client-g2", "run-g2", "committed", "G2 question", "2026-12-19T03:00:00Z"),
            ("m-g2-a", 1, "assistant", None, "run-g2", "completed", "G2 answer", "2026-12-19T03:01:00Z"),
            # Upstream group_mention run: no host binding, only cat_runs.source marker.
            ("m-ment-u", 1, "user", "client-mention", "run-mention", "committed", "MENTION question", "2026-12-19T04:00:00Z"),
            ("m-ment-a", 1, "assistant", None, "run-mention", "completed", "MENTION answer", "2026-12-19T04:01:00Z"),
            # Legacy/unscoped home row.
            ("m-legacy-u", 1, "user", "client-legacy", "run-legacy", "committed", "LEGACY question", "2026-12-19T05:00:00Z"),
            # Automation wake row (auto:a1) - stays visible in private, hidden from groups.
            ("m-auto-u", 1, "user", "client-auto", "run-auto", "committed", "AUTO prompt", "2026-12-19T06:00:00Z"),
            ("m-auto-a", 1, "assistant", None, "run-auto", "completed", "AUTO answer", "2026-12-19T06:01:00Z"),
            # Streaming/empty rows are excluded by the upstream predicate.
            ("m-empty-a", 1, "assistant", None, "run-g1", "streaming", "", "2026-12-19T06:30:00Z"),
            # Other generation must never appear.
            ("m-gen2-u", 2, "user", "client-gen2", "run-home", "committed", "GEN2 question", "2026-12-19T07:00:00Z"),
        ]
        conn.executemany(
            "INSERT INTO cat_chat_messages (message_id, cat_id, generation, role, client_message_id, "
            "run_id, status, content, created_at, updated_at) "
            "VALUES (?, 'cat-1', ?, ?, ?, ?, ?, ?, ?, ?)",
            [row + (row[-1],) for row in rows],
        )
        return conn

    def test_b2_executor_history_filters_private_group_and_group_mention_rows(self, tmp_path):
        conn = self._seed_executor_db()
        scope_db = tmp_path / "scope_state.db"
        session_scopes = host._SessionScopeStore(db_path=scope_db)
        session_scopes.remember("cat-1", "client-g1", "group:g1")
        session_scopes.remember("cat-1", "client-g2", "group:g2")
        session_scopes.remember("cat-1", "client-auto", "auto:a1")
        # Pin only run-g1; run-g2 (and its assistant row) must resolve via sibling user row.
        session_scopes.remember_for_run("cat-1", "run-g1", "group:g1")

        recorded_streams: list[dict] = []

        class _RecordingClient(_FakeAgentHostHttpClient):
            def stream(self, method, url, headers=None, json=None):
                recorded_streams.append({"method": method, "url": url, "json": json})
                return _FakeStreamResponse(
                    status_code=200,
                    lines=['{"type": "result", "status": "completed", "text": "done"}'],
                )

        executor = host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok",
            trace_store=host.RunTraceStore(tmp_path / "traces.db"),
            client_factory=lambda: _RecordingClient(),
            session_scopes=session_scopes,
        )
        turn = SimpleNamespace(
            messages=[{"role": "user", "content": "placeholder"}],
            system_prompt="",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )

        def _run(run_id: str) -> dict:
            recorded_streams.clear()
            run_ctx = SimpleNamespace(
                run_id=run_id,
                cat_id="cat-1",
                generation=1,
                token=None,
                emit_delta=None,
                conn=conn,
            )
            assert executor(run_ctx, turn) == "done"
            assert len(recorded_streams) == 1
            return recorded_streams[0]["json"]

        def _contents(payload: dict) -> list[str]:
            return [m["content"] for m in payload["history"]]

        # Group g1 session: only its own rows (both run-pinned and sibling-resolved).
        g1_payload = _run("run-g1")
        assert g1_payload["session_scope"] == "group:g1"
        assert _contents(g1_payload) == ["G1 question", "G1 answer"]

        # Group g2 session: run-g2 was never pinned; resolution goes through the
        # sibling user row client_message_id -> group:g2.
        g2_payload = _run("run-g2")
        assert g2_payload["session_scope"] == "group:g2"
        assert _contents(g2_payload) == ["G2 question", "G2 answer"]

        # Home/private session: group rows (g1, g2, group_mention) are dropped;
        # unscoped private rows and same-cat auto rows stay.
        home_payload = _run("run-home")
        assert home_payload["session_scope"] == "private"
        assert _contents(home_payload) == [
            "HOME-SECRET question",
            "HOME-SECRET answer",
            "LEGACY question",
            "AUTO prompt",
            "AUTO answer",
        ]

        # Upstream group_mention run: not bound to any group scope; resolves to
        # private and its own rows are dropped (fail closed).
        mention_payload = _run("run-mention")
        assert mention_payload["session_scope"] == "private"
        assert "MENTION question" not in _contents(mention_payload)
        assert "MENTION answer" not in _contents(mention_payload)
        assert "G1 question" not in _contents(mention_payload)
        assert "HOME-SECRET question" in _contents(mention_payload)

        # Restart simulation: a new store on the same DB keeps the bindings, so
        # the g2 run is still isolated after reload.
        session_scopes.close()
        reloaded = host._SessionScopeStore(db_path=scope_db)
        try:
            executor2 = host._AgentHostChatExecutor(
                agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
                agent_run_token="tok",
                trace_store=host.RunTraceStore(tmp_path / "traces.db"),
                client_factory=lambda: _RecordingClient(),
                session_scopes=reloaded,
            )
            recorded_streams.clear()
            run_ctx = SimpleNamespace(
                run_id="run-g2",
                cat_id="cat-1",
                generation=1,
                token=None,
                emit_delta=None,
                conn=conn,
            )
            assert executor2(run_ctx, turn) == "done"
            assert recorded_streams[0]["json"]["session_scope"] == "group:g2"
            assert _contents(recorded_streams[0]["json"]) == ["G2 question", "G2 answer"]
        finally:
            reloaded.close()
        conn.close()

    def test_b2_chat_scope_row_resolution_and_visibility_matrix(self, tmp_path):
        conn = self._seed_executor_db()
        session_scopes = host._SessionScopeStore(db_path=tmp_path / "scope_matrix.db")
        try:
            session_scopes.remember("cat-1", "client-g1", "group:g1")
            session_scopes.remember("cat-1", "client-g2", "group:g2")
            session_scopes.remember_for_run("cat-1", "run-g1", "group:g1")
            session_scopes.remember("cat-1", "client-auto", "auto:a1")

            # Row scope resolution decisions.
            assert host._resolve_chat_row_scope(
                conn, session_scopes, "cat-1", "client-g1", "run-g1"
            ) == "group:g1"
            # Assistant row without cid -> sibling user row of the same run.
            assert host._resolve_chat_row_scope(
                conn, session_scopes, "cat-1", None, "run-g2"
            ) == "group:g2"
            assert host._resolve_chat_row_scope(
                conn, session_scopes, "cat-1", "client-auto", "run-auto"
            ) == "auto:a1"
            # Unknown provenance but cat_runs.source='group_mention'.
            assert host._resolve_chat_row_scope(
                conn, session_scopes, "cat-1", "client-mention", "run-mention"
            ) == host._UPSTREAM_GROUP_MENTION_SCOPE
            # Legacy unscoped home row -> None (private default, never group).
            assert host._resolve_chat_row_scope(
                conn, session_scopes, "cat-1", "client-legacy", "run-legacy"
            ) is None
            # Unknown Cat is never attributed.
            assert host._resolve_chat_row_scope(
                conn, session_scopes, "cat-other", "client-g1", "run-g1"
            ) is None

            # Visibility matrix: private drops every group-origin row.
            assert host._chat_scope_visible(None, "private") is True
            assert host._chat_scope_visible(None, None) is True
            assert host._chat_scope_visible("private", "private") is True
            assert host._chat_scope_visible("auto:a1", "private") is True
            assert host._chat_scope_visible("mail", "private") is True
            assert host._chat_scope_visible("group:g1", "private") is False
            assert host._chat_scope_visible(host._UPSTREAM_GROUP_MENTION_SCOPE, "private") is False
            # F7: connector rows never leak into private / mail / auto viewers.
            assert host._chat_scope_visible("connector", "private") is False
            assert host._chat_scope_visible("connector", "mail") is False
            assert host._chat_scope_visible("connector", "auto:a1") is False
            # F7: connector viewer sees only connector rows (fail closed otherwise).
            assert host._chat_scope_visible("connector", "connector") is True
            assert host._chat_scope_visible("connector", "  connector  ") is True
            assert host._chat_scope_visible(None, "connector") is False
            assert host._chat_scope_visible("private", "connector") is False
            assert host._chat_scope_visible("group:g1", "connector") is False
            assert host._chat_scope_visible("auto:a1", "connector") is False
            assert host._chat_scope_visible("mail", "connector") is False
            assert host._chat_scope_visible("connector", "unknown-scope") is False
            # Visibility matrix: group sees only the exact same group scope.
            assert host._chat_scope_visible("group:g1", "group:g1") is True
            assert host._chat_scope_visible("group:g2", "group:g1") is False
            assert host._chat_scope_visible(host._UPSTREAM_GROUP_MENTION_SCOPE, "group:g1") is False
            assert host._chat_scope_visible(None, "group:g1") is False
            assert host._chat_scope_visible("private", "group:g1") is False
            assert host._chat_scope_visible("auto:a1", "group:g1") is False
            assert host._chat_scope_visible("mail", "group:g1") is False
            assert host._chat_scope_visible("connector", "group:g1") is False
            # Ambiguous/traversal viewer scope fails closed to private.
            assert host._chat_scope_visible("group:g1", "group:../evil") is False
            assert host._chat_scope_visible("group:g1", "unknown-scope") is False

            # Assistant row whose run is unknown and has no sibling -> None.
            assert host._resolve_chat_row_scope(
                conn, session_scopes, "cat-1", None, "run-missing"
            ) is None
        finally:
            session_scopes.close()
            conn.close()

    # ------------------------------------------------------------------ #
    # 4) Host override of GET /api/cats/{cat_id}/chat/messages
    # ------------------------------------------------------------------ #
    def _install_chat_messages_app(self, monkeypatch, tmp_path):
        from fastapi import FastAPI, Request
        from fastapi.responses import JSONResponse

        globals()["Request"] = Request

        conn = sqlite3.connect(":memory:", check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE cats (cat_id TEXT PRIMARY KEY, display_name TEXT, state TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_work (work_id TEXT PRIMARY KEY, cat_id TEXT, source TEXT, "
            "external_id TEXT, generation INTEGER, current INTEGER, state TEXT, "
            "created_at TEXT, updated_at TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT, "
            "work_id TEXT, source TEXT, generation INTEGER, status TEXT, provider TEXT, "
            "model TEXT, effort TEXT, error_message TEXT, interrupted_reason TEXT, "
            "created_at TEXT, updated_at TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT PRIMARY KEY, cat_id TEXT, "
            "work_id TEXT, generation INTEGER, role TEXT, client_message_id TEXT, "
            "run_id TEXT, status TEXT, content TEXT, checkpoint_seq INTEGER, "
            "created_at TEXT, updated_at TEXT)"
        )
        conn.execute("INSERT INTO cats VALUES ('cat-alpha', 'Cat Alpha', 'active')")
        conn.execute(
            "INSERT INTO cat_work VALUES ('work-1', 'cat-alpha', 'home_chat', 'cat-alpha', "
            "1, 1, 'active', '2026-12-19T00:00:00Z', '2026-12-19T00:00:00Z')"
        )
        conn.executemany(
            "INSERT INTO cat_runs (run_id, cat_id, item_uid, work_id, source, generation, "
            "status, provider, model, effort, error_message, interrupted_reason, "
            "created_at, updated_at) VALUES (?, 'cat-alpha', NULL, 'work-1', ?, 1, ?, "
            "'deepseek', 'deepseek-chat', 'medium', NULL, NULL, ?, ?)",
            [
                ("run-home", "home_chat", "completed", "2026-12-19T00:00:00Z", "2026-12-19T00:01:00Z"),
                ("run-g1", "home_chat", "completed", "2026-12-19T00:02:00Z", "2026-12-19T00:02:30Z"),
                ("run-mention", "group_mention", "completed", "2026-12-19T00:03:00Z", "2026-12-19T00:03:30Z"),
                ("run-active", "home_chat", "running", "2026-12-19T00:04:00Z", "2026-12-19T00:04:00Z"),
            ],
        )
        conn.executemany(
            "INSERT INTO cat_chat_messages (message_id, cat_id, work_id, generation, role, "
            "client_message_id, run_id, status, content, checkpoint_seq, created_at, updated_at) "
            "VALUES (?, 'cat-alpha', 'work-1', 1, ?, ?, ?, ?, ?, 0, ?, ?)",
            [
                ("m-home-u", "user", "client-home", "run-home", "committed", "home private question", "2026-12-19T00:00:10Z", "2026-12-19T00:00:10Z"),
                ("m-home-a", "assistant", None, "run-home", "completed", "home private answer", "2026-12-19T00:00:20Z", "2026-12-19T00:00:20Z"),
                ("m-g1-u", "user", "client-g1", "run-g1", "committed", "group g1 question", "2026-12-19T00:02:10Z", "2026-12-19T00:02:10Z"),
                ("m-g1-a", "assistant", None, "run-g1", "completed", "group g1 answer", "2026-12-19T00:02:20Z", "2026-12-19T00:02:20Z"),
                ("m-mention-u", "user", "client-mention", "run-mention", "committed", "group mention question", "2026-12-19T00:03:10Z", "2026-12-19T00:03:10Z"),
                ("m-mention-a", "assistant", None, "run-mention", "completed", "group mention answer", "2026-12-19T00:03:20Z", "2026-12-19T00:03:20Z"),
            ],
        )

        app = FastAPI()

        @app.get("/api/cats/{cat_id}/chat/messages")
        async def legacy_chat_messages(cat_id: str):
            # Inherited upstream-shaped route: returns every row unfiltered.
            return {"legacy": True, "cat_id": cat_id}

        @app.post("/api/cats/{cat_id}/chat")
        async def fake_chat(cat_id: str, request: Request):
            await request.json()
            return JSONResponse(
                status_code=201,
                content={"run": {"run_id": "run-x", "status": "queued"}},
            )

        app.state.cats_worker = SimpleNamespace(submit=lambda op: _await_sync(op, conn))

        def _create_app(config, *, runtime):
            return app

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
        monkeypatch.delitem(sys.modules, "cats.items_store", raising=False)
        monkeypatch.delitem(sys.modules, "cats.memory_files", raising=False)
        routes_runtime = SimpleNamespace(
            _owner_session=lambda request: SimpleNamespace(owner="test")
        )
        monkeypatch.setitem(sys.modules, "cats.routes_runtime", routes_runtime)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        data_dir = tmp_path / "data"
        wrapped = host.build_app(
            data_dir=data_dir,
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )
        return wrapped, app, conn, data_dir

    def test_b2_chat_messages_route_hides_group_rows_from_home(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, data_dir = self._install_chat_messages_app(monkeypatch, tmp_path)
        wrapped._session_scopes.remember("cat-alpha", "client-g1", "group:g1")
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            home = client.get(
                "/api/cats/cat-alpha/chat/messages",
                headers={"Authorization": "Bearer test-token"},
            )
            assert home.status_code == 200, home.text
            body = home.json()
            # Host route won over the inherited legacy route.
            assert "legacy" not in body
            assert body["generation"] == 1
            ids = [m["message_id"] for m in body["messages"]]
            # Home view: group relay rows (run-g1 via binding) and upstream
            # group_mention rows are filtered; private rows remain.
            assert ids == ["m-home-u", "m-home-a"]
            # Upstream-compatible message shape is preserved.
            first = body["messages"][0]
            assert set(first.keys()) == {
                "message_id",
                "cat_id",
                "generation",
                "role",
                "client_message_id",
                "run_id",
                "status",
                "content",
                "checkpoint_seq",
                "created_at",
                "updated_at",
            }
            assert first["content"] == "home private question"
            # active_run passthrough is unchanged (returned as-is).
            assert body["active_run"] is not None
            assert body["active_run"]["run_id"] == "run-active"
            assert body["active_run"]["status"] == "running"

            # Explicit group scope query keeps only that group's rows.
            group = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=group:g1",
                headers={"Authorization": "Bearer test-token"},
            )
            assert group.status_code == 200, group.text
            assert [m["message_id"] for m in group.json()["messages"]] == ["m-g1-u", "m-g1-a"]

            # Another group scope sees nothing from g1/private.
            other_group = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=group:g2",
                headers={"Authorization": "Bearer test-token"},
            )
            assert other_group.status_code == 200, other_group.text
            assert other_group.json()["messages"] == []

            # Unknown Cat follows the upstream 404 error envelope.
            missing = client.get(
                "/api/cats/cat-nope/chat/messages",
                headers={"Authorization": "Bearer test-token"},
            )
            assert missing.status_code == 404
            assert missing.json()["error"]["code"] == "cat_not_found"

            # Scope binding survives a restart via the sidecar state DB.
            state_db = data_dir / "cats_host_state.db"
            reloaded = host._SessionScopeStore(db_path=state_db)
            try:
                assert reloaded.lookup("cat-alpha", "client-g1") == "group:g1"
                assert host._chat_scope_visible("group:g1", "private") is False
            finally:
                reloaded.close()
        finally:
            conn.close()

    def test_f7_connector_scope_is_isolated_from_private_and_group_views(
        self, tmp_path, monkeypatch
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, data_dir = self._install_chat_messages_app(monkeypatch, tmp_path)
        # F7: a connector-originated run is stored as exact session_scope='connector'.
        wrapped._session_scopes.remember("cat-alpha", "client-g1", "connector")
        assert wrapped._session_scopes.lookup("cat-alpha", "client-g1") == "connector"
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            # Default Home/private view must NOT include connector rows.
            home = client.get(
                "/api/cats/cat-alpha/chat/messages",
                headers={"Authorization": "Bearer test-token"},
            )
            assert home.status_code == 200, home.text
            assert [m["message_id"] for m in home.json()["messages"]] == [
                "m-home-u",
                "m-home-a",
            ]

            # Connector viewer sees only its own connector rows (user + sibling-resolved assistant).
            connector = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=connector",
                headers={"Authorization": "Bearer test-token"},
            )
            assert connector.status_code == 200, connector.text
            assert [m["message_id"] for m in connector.json()["messages"]] == [
                "m-g1-u",
                "m-g1-a",
            ]

            # Group viewer never sees connector rows, and connector viewer never sees group rows.
            group = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=group:g1",
                headers={"Authorization": "Bearer test-token"},
            )
            assert group.status_code == 200, group.text
            assert group.json()["messages"] == []

            # Persisted binding stays exact 'connector' after a sidecar restart.
            state_db = data_dir / "cats_host_state.db"
            reloaded = host._SessionScopeStore(db_path=state_db)
            try:
                assert reloaded.lookup("cat-alpha", "client-g1") == "connector"
                assert host._chat_scope_visible("connector", "private") is False
                assert host._chat_scope_visible("connector", "connector") is True
            finally:
                reloaded.close()
        finally:
            conn.close()

    def test_f12_legacy_feishu_connector_rows_isolated_and_stats(
        self, tmp_path, monkeypatch
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, data_dir = self._install_chat_messages_app(monkeypatch, tmp_path)
        scopes = wrapped._session_scopes
        try:
            # Legacy database state: Feishu connector writes were normalized to
            # 'private' before connector became a legal exact scope.
            scopes.remember("cat-alpha", "feishu-ws-cat-alpha-om_1", "private")
            # Another legacy row whose sidecar mapping was evicted/lost (None).
            # New connector writes keep exact 'connector' and must stay unchanged.
            scopes.remember("cat-alpha", "feishu-ws-cat-alpha-new", "connector")
            scopes.remember("cat-alpha", "client-g1", "group:g1")
            scopes.remember("cat-alpha", "client-auto", "auto:a1")
            scopes.remember("cat-alpha", "client-mail", "mail")
            assert scopes.lookup("cat-alpha", "feishu-ws-cat-alpha-om_1") == "private"
            assert scopes.lookup("cat-alpha", "feishu-ws-cat-alpha-new") == "connector"

            assert host._is_legacy_feishu_connector_client_id("feishu-ws-cat-alpha-om_1") is True
            assert host._is_legacy_feishu_connector_client_id("feishu-cat-alpha-evt_2") is True
            assert host._is_legacy_feishu_connector_client_id("feishuish-1") is False
            assert host._is_legacy_feishu_connector_client_id("client-feishu-1") is False
            assert host._is_legacy_feishu_connector_client_id(None) is False
            assert host._is_legacy_feishu_connector_client_id(
                "feishu-ws-cat-alpha-om_1", "cat-alpha"
            ) is True
            assert host._is_legacy_feishu_connector_client_id(
                "feishu-ws-cat-beta-om_1", "cat-alpha"
            ) is False

            conn.executemany(
                "INSERT INTO cat_chat_messages (message_id, cat_id, work_id, generation, role, "
                "client_message_id, run_id, status, content, checkpoint_seq, created_at, updated_at) "
                "VALUES (?, 'cat-alpha', 'work-1', 1, ?, ?, ?, ?, ?, 0, ?, ?)",
                [
                    ("m-f12-legacy-ws-u", "user", "feishu-ws-cat-alpha-om_1", "run-f12-legacy-ws", "committed", "legacy ws question", "2026-12-19T00:10:10Z", "2026-12-19T00:10:10Z"),
                    ("m-f12-legacy-ws-a", "assistant", None, "run-f12-legacy-ws", "completed", "legacy ws answer", "2026-12-19T00:10:20Z", "2026-12-19T00:10:20Z"),
                    ("m-f12-legacy-rest-u", "user", "feishu-cat-alpha-evt_2", "run-f12-legacy-rest", "committed", "legacy rest question", "2026-12-19T00:11:10Z", "2026-12-19T00:11:10Z"),
                    ("m-f12-legacy-rest-a", "assistant", None, "run-f12-legacy-rest", "completed", "legacy rest answer", "2026-12-19T00:11:20Z", "2026-12-19T00:11:20Z"),
                    ("m-f12-new-conn-u", "user", "feishu-ws-cat-alpha-new", "run-f12-new", "committed", "new connector question", "2026-12-19T00:12:10Z", "2026-12-19T00:12:10Z"),
                    ("m-f12-auto-u", "user", "client-auto", "run-f12-auto", "committed", "auto question", "2026-12-19T00:13:10Z", "2026-12-19T00:13:10Z"),
                    ("m-f12-mail-u", "user", "client-mail", "run-f12-mail", "committed", "mail question", "2026-12-19T00:14:10Z", "2026-12-19T00:14:10Z"),
                ],
            )

            # Row resolution: stored-private / missing-mapping legacy rows become
            # connector; sibling user rows propagate to assistant rows; normal
            # home, group, auto, mail and new connector rows keep old behavior.
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", "feishu-ws-cat-alpha-om_1", "run-f12-legacy-ws"
            ) == "connector"
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", None, "run-f12-legacy-ws"
            ) == "connector"
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", "feishu-cat-alpha-evt_2", "run-f12-legacy-rest"
            ) == "connector"
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", None, "run-f12-legacy-rest"
            ) == "connector"
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", "feishu-ws-cat-alpha-new", "run-f12-new"
            ) == "connector"
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", "client-auto", "run-f12-auto"
            ) == "auto:a1"
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", "client-mail", "run-f12-mail"
            ) == "mail"
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", "client-home", "run-home"
            ) is None
            assert host._chat_scope_visible(None, "private") is True
            assert host._chat_scope_visible("auto:a1", "private") is True
            assert host._chat_scope_visible("mail", "private") is True
            assert host._chat_scope_visible("group:g1", "private") is False
            assert host._chat_scope_visible("connector", "private") is False

            # Read-only diagnostic stats (internal helper): 4 legacy rows (2 user
            # + 2 assistant); new connector row excluded; private vs missing split.
            total_rows_before_stats = conn.execute(
                "SELECT COUNT(*) FROM cat_chat_messages"
            ).fetchone()[0]
            stats = host.count_legacy_connector_rows(conn, session_scopes=scopes)
            assert stats == {
                "available": True,
                "total": 4,
                "private": 2,
                "missing": 2,
                "unattributable_assistant": 0,
                "by_cat": {
                    "cat-alpha": {
                        "total": 4,
                        "private": 2,
                        "missing": 2,
                        "unattributable_assistant": 0,
                    }
                },
            }
            cat_beta_stats = host.count_legacy_connector_rows(
                conn, cat_id="cat-beta", session_scopes=scopes
            )
            assert cat_beta_stats["total"] == 0 and cat_beta_stats["by_cat"] == {}
            # Read-only: total row count unchanged after stats.
            assert (
                conn.execute("SELECT COUNT(*) FROM cat_chat_messages").fetchone()[0]
                == total_rows_before_stats
            )

            client = TestClient(wrapped, raise_server_exceptions=False)
            home = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=private",
                headers={"Authorization": "Bearer test-token"},
            )
            assert home.status_code == 200, home.text
            home_ids = [m["message_id"] for m in home.json()["messages"]]
            assert home_ids == ["m-home-u", "m-home-a", "m-f12-auto-u", "m-f12-mail-u"]
            for hidden in (
                "m-f12-legacy-ws-u",
                "m-f12-legacy-ws-a",
                "m-f12-legacy-rest-u",
                "m-f12-legacy-rest-a",
                "m-f12-new-conn-u",
            ):
                assert hidden not in home_ids

            for viewer in ("mail", "auto:a1"):
                scoped = client.get(
                    f"/api/cats/cat-alpha/chat/messages?session_scope={viewer}",
                    headers={"Authorization": "Bearer test-token"},
                )
                assert scoped.status_code == 200, scoped.text
                scoped_ids = [m["message_id"] for m in scoped.json()["messages"]]
                for hidden in (
                    "m-f12-legacy-ws-u",
                    "m-f12-legacy-ws-a",
                    "m-f12-legacy-rest-u",
                    "m-f12-legacy-rest-a",
                ):
                    assert hidden not in scoped_ids

            connector = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=connector",
                headers={"Authorization": "Bearer test-token"},
            )
            assert connector.status_code == 200, connector.text
            connector_ids = [m["message_id"] for m in connector.json()["messages"]]
            assert connector_ids == [
                "m-f12-legacy-ws-u",
                "m-f12-legacy-ws-a",
                "m-f12-legacy-rest-u",
                "m-f12-legacy-rest-a",
                "m-f12-new-conn-u",
            ]

            group = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=group:g1",
                headers={"Authorization": "Bearer test-token"},
            )
            assert group.status_code == 200, group.text
            assert [m["message_id"] for m in group.json()["messages"]] == ["m-g1-u", "m-g1-a"]

            # Generation preview/count use the same private visibility filter, so
            # isolated legacy rows are not counted or leaked into previews.
            generations = client.get(
                "/api/cats/cat-alpha/chat/generations",
                headers={"Authorization": "Bearer test-token"},
            )
            assert generations.status_code == 200, generations.text
            gen1 = generations.json()["generations"][0]
            assert gen1["generation"] == 1
            assert gen1["message_count"] == 4
            assert gen1["first_user_preview"] == "home private question"
            assert gen1["last_assistant_preview"] == "home private answer"
        finally:
            conn.close()


class TestC4ChatGenerations:
    """Batch C4: Home Chat generation history list + read by generation (backend only)."""

    LONG_GEN1_QUESTION = "G1Q " + ("a" * 130)

    @classmethod
    def _full_expected_gen1_preview(cls) -> str:
        return cls.LONG_GEN1_QUESTION[:120] + "…"

    def _install_app(self, monkeypatch, tmp_path, schema_variant: str = "full"):
        from fastapi import FastAPI, HTTPException, Request
        from fastapi.responses import JSONResponse

        globals()["Request"] = Request
        tmp_path.mkdir(parents=True, exist_ok=True)

        conn = sqlite3.connect(":memory:", check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE cats (cat_id TEXT PRIMARY KEY, display_name TEXT, state TEXT)"
        )
        if schema_variant == "missing_work_state":
            # Old/partial schema: cat_work without the ``state`` column.
            conn.execute(
                "CREATE TABLE cat_work (work_id TEXT PRIMARY KEY, cat_id TEXT, source TEXT, "
                "external_id TEXT, generation INTEGER, current INTEGER, "
                "created_at TEXT, updated_at TEXT)"
            )
        else:
            conn.execute(
                "CREATE TABLE cat_work (work_id TEXT PRIMARY KEY, cat_id TEXT, source TEXT, "
                "external_id TEXT, generation INTEGER, current INTEGER, state TEXT, "
                "created_at TEXT, updated_at TEXT)"
            )
        conn.execute(
            "CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT, "
            "work_id TEXT, source TEXT, generation INTEGER, status TEXT, provider TEXT, "
            "model TEXT, effort TEXT, error_message TEXT, interrupted_reason TEXT, "
            "created_at TEXT, updated_at TEXT)"
        )
        if schema_variant == "missing_message_column":
            # Old/partial schema: cat_chat_messages without checkpoint_seq.
            conn.execute(
                "CREATE TABLE cat_chat_messages (message_id TEXT PRIMARY KEY, cat_id TEXT, "
                "work_id TEXT, generation INTEGER, role TEXT, client_message_id TEXT, "
                "run_id TEXT, status TEXT, content TEXT, created_at TEXT, updated_at TEXT)"
            )
        else:
            conn.execute(
                "CREATE TABLE cat_chat_messages (message_id TEXT PRIMARY KEY, cat_id TEXT, "
                "work_id TEXT, generation INTEGER, role TEXT, client_message_id TEXT, "
                "run_id TEXT, status TEXT, content TEXT, checkpoint_seq INTEGER, "
                "created_at TEXT, updated_at TEXT)"
            )
        conn.execute("INSERT INTO cats VALUES ('cat-alpha', 'Cat Alpha', 'active')")
        conn.execute("INSERT INTO cats VALUES ('cat-beta', 'Cat Beta', 'active')")

        if schema_variant == "missing_work_state":
            conn.execute(
                "INSERT INTO cat_work VALUES ('work-g3', 'cat-alpha', 'home_chat', 'cat-alpha', "
                "3, 1, '2026-12-19T01:00:00Z', '2026-12-19T01:05:00Z')"
            )
        elif schema_variant == "missing_message_column":
            conn.execute(
                "INSERT INTO cat_work VALUES ('work-g3', 'cat-alpha', 'home_chat', 'cat-alpha', "
                "3, 1, 'active', '2026-12-19T01:00:00Z', '2026-12-19T01:05:00Z')"
            )
        else:
            conn.executemany(
                "INSERT INTO cat_work VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    ("work-g1", "cat-alpha", "home_chat", "cat-alpha", 1, 0, "forgotten", "2026-12-17T01:00:00Z", "2026-12-17T01:05:00Z"),
                    ("work-g2", "cat-alpha", "home_chat", "cat-alpha", 2, 0, "completed", "2026-12-18T01:00:00Z", "2026-12-18T01:05:00Z"),
                    ("work-g3", "cat-alpha", "home_chat", "cat-alpha", 3, 1, "active", "2026-12-19T01:00:00Z", "2026-12-19T01:05:00Z"),
                    # Non-home_chat work must not appear in Home Chat generations.
                    ("work-mention", "cat-alpha", "group_mention", "cat-alpha", 99, 0, "completed", "2026-12-19T02:00:00Z", "2026-12-19T02:01:00Z"),
                    # home_chat work bound to another external_id must be ignored too.
                    ("work-foreign", "cat-alpha", "home_chat", "cat-alpha-other", 4, 0, "completed", "2026-12-19T03:00:00Z", "2026-12-19T03:01:00Z"),
                ],
            )
            conn.executemany(
                "INSERT INTO cat_runs (run_id, cat_id, item_uid, work_id, source, generation, status, "
                "provider, model, effort, error_message, interrupted_reason, created_at, updated_at) "
                "VALUES (?, 'cat-alpha', NULL, ?, ?, ?, ?, 'deepseek', 'deepseek-chat', 'medium', NULL, NULL, ?, ?)",
                [
                    ("run-g1-home", "work-g1", "home_chat", 1, "completed", "2026-12-17T01:00:00Z", "2026-12-17T01:01:00Z"),
                    ("run-g1-group", "work-g1", "home_chat", 1, "completed", "2026-12-17T01:00:30Z", "2026-12-17T01:01:30Z"),
                    ("run-g1-mention", "work-g1", "group_mention", 1, "completed", "2026-12-17T01:00:40Z", "2026-12-17T01:01:40Z"),
                    ("run-g2-group", "work-g2", "home_chat", 2, "completed", "2026-12-18T01:00:00Z", "2026-12-18T01:01:00Z"),
                    ("run-g3-home", "work-g3", "home_chat", 3, "completed", "2026-12-19T01:00:00Z", "2026-12-19T01:01:00Z"),
                    ("run-g3-group", "work-g3", "home_chat", 3, "completed", "2026-12-19T01:00:30Z", "2026-12-19T01:01:30Z"),
                    ("run-g3-active", "work-g3", "home_chat", 3, "running", "2026-12-19T01:04:00Z", "2026-12-19T01:04:00Z"),
                ],
            )
            conn.executemany(
                "INSERT INTO cat_chat_messages (message_id, cat_id, work_id, generation, role, "
                "client_message_id, run_id, status, content, checkpoint_seq, created_at, updated_at) "
                "VALUES (?, 'cat-alpha', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
                [
                    # generation 1: private rows + group relay rows + upstream mention rows.
                    ("m1-u", "work-g1", 1, "user", "client-g1-home", "run-g1-home", "committed", self.LONG_GEN1_QUESTION, "2026-12-17T01:00:10Z", "2026-12-17T01:00:10Z"),
                    ("m1-a", "work-g1", 1, "assistant", None, "run-g1-home", "completed", "gen1 private answer", "2026-12-17T01:00:20Z", "2026-12-17T01:00:20Z"),
                    ("m1-g-u", "work-g1", 1, "user", "client-g1-group", "run-g1-group", "committed", "GEN1-GROUP-SECRET question", "2026-12-17T01:00:30Z", "2026-12-17T01:00:30Z"),
                    ("m1-g-a", "work-g1", 1, "assistant", None, "run-g1-group", "completed", "GEN1-GROUP-SECRET answer", "2026-12-17T01:00:31Z", "2026-12-17T01:00:31Z"),
                    ("m1-ment-u", "work-g1", 1, "user", "client-g1-mention", "run-g1-mention", "committed", "GEN1-MENTION-SECRET question", "2026-12-17T01:00:40Z", "2026-12-17T01:00:40Z"),
                    ("m1-ment-a", "work-g1", 1, "assistant", None, "run-g1-mention", "completed", "GEN1-MENTION-SECRET answer", "2026-12-17T01:00:41Z", "2026-12-17T01:00:41Z"),
                    # generation 2: group-only steps -> zero private-visible rows.
                    ("m2-g-u", "work-g2", 2, "user", "client-g2-group", "run-g2-group", "committed", "GEN2-GROUP-SECRET question", "2026-12-18T01:00:10Z", "2026-12-18T01:00:10Z"),
                    ("m2-g-a", "work-g2", 2, "assistant", None, "run-g2-group", "completed", "GEN2-GROUP-SECRET answer", "2026-12-18T01:00:20Z", "2026-12-18T01:00:20Z"),
                    # generation 3 (current): private rows + one group relay row.
                    ("m3-u", "work-g3", 3, "user", "client-g3-home", "run-g3-home", "committed", "gen3 private question", "2026-12-19T01:00:10Z", "2026-12-19T01:00:10Z"),
                    ("m3-a", "work-g3", 3, "assistant", None, "run-g3-home", "completed", "gen3 private answer", "2026-12-19T01:00:20Z", "2026-12-19T01:00:20Z"),
                    ("m3-g-u", "work-g3", 3, "user", "client-g3-group", "run-g3-group", "committed", "GEN3-GROUP-SECRET question", "2026-12-19T01:00:30Z", "2026-12-19T01:00:30Z"),
                    ("m3-g-a", "work-g3", 3, "assistant", None, "run-g3-group", "completed", "GEN3-GROUP-SECRET answer", "2026-12-19T01:00:40Z", "2026-12-19T01:00:40Z"),
                ],
            )

        app = FastAPI()

        @app.get("/api/cats/{cat_id}/chat/messages")
        async def legacy_chat_messages(cat_id: str):
            # Inherited upstream-shaped route: returns every row unfiltered.
            return {"legacy": True, "route": "messages", "cat_id": cat_id}

        @app.get("/api/cats/{cat_id}/chat/generations")
        async def legacy_chat_generations(cat_id: str):
            # Inherited legacy route with the same path: must be shadowed by host.
            return {"legacy": True, "route": "generations", "cat_id": cat_id}

        @app.post("/api/cats/{cat_id}/chat")
        async def fake_chat(cat_id: str, request: Request):
            await request.json()
            return JSONResponse(
                status_code=201,
                content={"run": {"run_id": "run-x", "status": "queued"}},
            )

        app.state.cats_worker = SimpleNamespace(submit=lambda op: _await_sync(op, conn))

        def _create_app(config, *, runtime):
            return app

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
        monkeypatch.delitem(sys.modules, "cats.items_store", raising=False)
        monkeypatch.delitem(sys.modules, "cats.memory_files", raising=False)

        def _fake_owner_session(request):
            if not request.headers.get("authorization"):
                raise HTTPException(status_code=401, detail="owner session required")
            return SimpleNamespace(owner="test")

        routes_runtime = SimpleNamespace(_owner_session=_fake_owner_session)
        monkeypatch.setitem(sys.modules, "cats.routes_runtime", routes_runtime)
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
        data_dir = tmp_path / "data"
        wrapped = host.build_app(
            data_dir=data_dir,
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )
        return wrapped, app, conn, data_dir

    @staticmethod
    def _auth() -> dict[str, str]:
        return {"Authorization": "Bearer test-token"}

    def _remember_group_bindings(self, wrapped) -> None:
        wrapped._session_scopes.remember("cat-alpha", "client-g1-group", "group:g1")
        wrapped._session_scopes.remember("cat-alpha", "client-g2-group", "group:g2")
        wrapped._session_scopes.remember("cat-alpha", "client-g3-group", "group:g1")

    def test_c4_generations_lists_desc_current_and_private_only_previews(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _data_dir = self._install_app(monkeypatch, tmp_path)
        self._remember_group_bindings(wrapped)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            response = client.get("/api/cats/cat-alpha/chat/generations", headers=self._auth())
            assert response.status_code == 200, response.text
            body = response.json()
            # Host route won over the inherited legacy route.
            assert "legacy" not in body
            assert body["cat_id"] == "cat-alpha"
            generations = body["generations"]
            # generation DESC; non-home_chat works and foreign external_id rows excluded.
            assert [g["generation"] for g in generations] == [3, 2, 1]

            gen3, gen2, gen1 = generations
            assert gen3 == {
                "generation": 3,
                "current": True,
                "created_at": "2026-12-19T01:00:00Z",
                "updated_at": "2026-12-19T01:05:00Z",
                "state": "active",
                # Only m3-u + m3-a are private-visible; group row m3-g-* is excluded.
                "message_count": 2,
                "first_user_preview": "gen3 private question",
                "last_assistant_preview": "gen3 private answer",
            }
            assert gen2 == {
                "generation": 2,
                "current": False,
                "created_at": "2026-12-18T01:00:00Z",
                "updated_at": "2026-12-18T01:05:00Z",
                "state": "completed",
                # Group-only generation: zero private-visible rows, no previews.
                "message_count": 0,
                "first_user_preview": None,
                "last_assistant_preview": None,
            }
            assert gen1["generation"] == 1
            assert gen1["current"] is False
            assert gen1["state"] == "forgotten"
            assert gen1["created_at"] == "2026-12-17T01:00:00Z"
            assert gen1["updated_at"] == "2026-12-17T01:05:00Z"
            # Private rows only (group relay rows + upstream mention rows excluded).
            assert gen1["message_count"] == 2
            expected_preview = self._full_expected_gen1_preview()
            assert gen1["first_user_preview"] == expected_preview
            assert gen1["first_user_preview"].endswith("…")
            assert len(gen1["first_user_preview"]) == 121
            assert gen1["last_assistant_preview"] == "gen1 private answer"

            # No group secret ever appears in the serialized response.
            raw = response.text
            for needle in ("GEN1-GROUP-SECRET", "GEN1-MENTION-SECRET", "GEN2-GROUP-SECRET", "GEN3-GROUP-SECRET"):
                assert needle not in raw

            # Owner session is required by the host route.
            unauth = client.get("/api/cats/cat-alpha/chat/generations")
            assert unauth.status_code == 401
        finally:
            conn.close()

    def test_c4_messages_by_generation_keeps_scope_filter_and_validates(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _data_dir = self._install_app(monkeypatch, tmp_path)
        self._remember_group_bindings(wrapped)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            # Default (no generation param) stays on the current generation.
            default = client.get("/api/cats/cat-alpha/chat/messages", headers=self._auth())
            assert default.status_code == 200, default.text
            default_body = default.json()
            assert "legacy" not in default_body
            assert default_body["generation"] == 3
            assert [m["message_id"] for m in default_body["messages"]] == ["m3-u", "m3-a"]
            assert default_body["active_run"]["run_id"] == "run-g3-active"

            # ?generation=1 -> historical generation, private rows only; no active run.
            gen1 = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=1", headers=self._auth()
            )
            assert gen1.status_code == 200, gen1.text
            gen1_body = gen1.json()
            assert gen1_body["generation"] == 1
            assert [m["message_id"] for m in gen1_body["messages"]] == ["m1-u", "m1-a"]
            assert gen1_body["messages"][0]["content"] == self.LONG_GEN1_QUESTION
            assert gen1_body["active_run"] is None

            # ?generation=2 -> group-only generation is empty for private Home.
            gen2 = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=2", headers=self._auth()
            )
            assert gen2.status_code == 200, gen2.text
            gen2_body = gen2.json()
            assert gen2_body["generation"] == 2
            assert gen2_body["messages"] == []
            assert gen2_body["active_run"] is None

            # Scope filter still applies together with an explicit generation.
            gen3_g1 = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=3&session_scope=group:g1",
                headers=self._auth(),
            )
            assert gen3_g1.status_code == 200, gen3_g1.text
            assert [m["message_id"] for m in gen3_g1.json()["messages"]] == ["m3-g-u", "m3-g-a"]
            assert gen3_g1.json()["active_run"]["run_id"] == "run-g3-active"

            gen1_g1 = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=1&session_scope=group:g1",
                headers=self._auth(),
            )
            assert gen1_g1.status_code == 200, gen1_g1.text
            # group:g1 sees its own rows only; upstream mention rows stay hidden.
            assert [m["message_id"] for m in gen1_g1.json()["messages"]] == ["m1-g-u", "m1-g-a"]
            assert gen1_g1.json()["active_run"] is None

            gen1_g2 = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=1&session_scope=group:g2",
                headers=self._auth(),
            )
            assert gen1_g2.status_code == 200, gen1_g2.text
            assert gen1_g2.json()["messages"] == []

            # generation 99 only exists as a group_mention work row -> 404.
            not_found = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=99", headers=self._auth()
            )
            assert not_found.status_code == 404
            assert not_found.json()["error"]["code"] == "chat_generation_not_found"

            # generation 4 is a home_chat work bound to another external_id -> 404.
            foreign = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=4", headers=self._auth()
            )
            assert foreign.status_code == 404
            assert foreign.json()["error"]["code"] == "chat_generation_not_found"

            # Non-positive generation: 422 with stable error envelope.
            for bad in ("0", "-3"):
                invalid = client.get(
                    f"/api/cats/cat-alpha/chat/messages?generation={bad}", headers=self._auth()
                )
                assert invalid.status_code == 422, (bad, invalid.text)
                assert invalid.json()["error"]["code"] == "invalid_generation"

            # Non-numeric generation: 422 from FastAPI's own int parsing.
            non_numeric = client.get(
                "/api/cats/cat-alpha/chat/messages?generation=abc", headers=self._auth()
            )
            assert non_numeric.status_code == 422, non_numeric.text
            detail = non_numeric.json()["detail"]
            assert isinstance(detail, list) and detail
            assert detail[0]["loc"][-1] == "generation"
            assert detail[0]["type"] == "int_parsing"

            # cat without any work: default falls back to generation 1 (empty),
            # explicit generation = 404 chat_generation_not_found.
            beta_default = client.get("/api/cats/cat-beta/chat/messages", headers=self._auth())
            assert beta_default.status_code == 200, beta_default.text
            assert beta_default.json() == {"generation": 1, "messages": [], "active_run": None}
            beta_gen = client.get(
                "/api/cats/cat-beta/chat/messages?generation=1", headers=self._auth()
            )
            assert beta_gen.status_code == 404
            assert beta_gen.json()["error"]["code"] == "chat_generation_not_found"
        finally:
            conn.close()

    def test_c4_generations_empty_for_cat_without_work_and_unknown_cat(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _data_dir = self._install_app(monkeypatch, tmp_path)
        self._remember_group_bindings(wrapped)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            beta = client.get("/api/cats/cat-beta/chat/generations", headers=self._auth())
            assert beta.status_code == 200, beta.text
            body = beta.json()
            assert "legacy" not in body
            assert body == {"cat_id": "cat-beta", "generations": []}

            unknown = client.get("/api/cats/cat-nope/chat/generations", headers=self._auth())
            assert unknown.status_code == 404
            assert unknown.json()["error"]["code"] == "cat_not_found"

            unknown_messages = client.get(
                "/api/cats/cat-nope/chat/messages?generation=1", headers=self._auth()
            )
            assert unknown_messages.status_code == 404
            assert unknown_messages.json()["error"]["code"] == "cat_not_found"
        finally:
            conn.close()

    def test_c4_broken_or_old_schema_returns_503(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        # cat_work without ``state`` -> generations list fails closed with 503.
        wrapped_missing_state, _app1, conn1, _dir1 = self._install_app(
            monkeypatch, tmp_path / "missing_state", schema_variant="missing_work_state"
        )
        client1 = TestClient(wrapped_missing_state, raise_server_exceptions=False)
        try:
            broken = client1.get("/api/cats/cat-alpha/chat/generations", headers=self._auth())
            assert broken.status_code == 503
            assert broken.json()["error"]["code"] == "chat_generations_unavailable"
        finally:
            conn1.close()

        # cat_chat_messages without ``checkpoint_seq`` -> both routes fail closed with 503.
        wrapped_missing_col, _app2, conn2, _dir2 = self._install_app(
            monkeypatch, tmp_path / "missing_col", schema_variant="missing_message_column"
        )
        client2 = TestClient(wrapped_missing_col, raise_server_exceptions=False)
        try:
            broken_gen = client2.get("/api/cats/cat-alpha/chat/generations", headers=self._auth())
            assert broken_gen.status_code == 503
            assert broken_gen.json()["error"]["code"] == "chat_generations_unavailable"
            broken_msg = client2.get("/api/cats/cat-alpha/chat/messages", headers=self._auth())
            assert broken_msg.status_code == 503
            assert broken_msg.json()["error"]["code"] == "chat_messages_unavailable"
        finally:
            conn2.close()

    def test_e1_generation_bounds_and_unknown_cat_priority(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _data_dir = self._install_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            # Above SQLite INTEGER max: 422 invalid_generation (previously OverflowError -> 503).
            for too_big in ("99999999999999999999", str(1 << 63)):
                response = client.get(
                    f"/api/cats/cat-alpha/chat/messages?generation={too_big}",
                    headers=self._auth(),
                )
                assert response.status_code == 422, (too_big, response.text)
                assert response.json()["error"]["code"] == "invalid_generation"

            # Largest signed 64-bit generation is a valid SQLite INTEGER -> not found, not 422/503.
            max_generation = (1 << 63) - 1
            upper = client.get(
                f"/api/cats/cat-alpha/chat/messages?generation={max_generation}",
                headers=self._auth(),
            )
            assert upper.status_code == 404, upper.text
            assert upper.json()["error"]["code"] == "chat_generation_not_found"

            # Current priority: invalid generation is rejected with 422 even when the cat does not exist.
            unknown_invalid = client.get(
                "/api/cats/cat-nope/chat/messages?generation=0", headers=self._auth()
            )
            assert unknown_invalid.status_code == 422, unknown_invalid.text
            assert unknown_invalid.json()["error"]["code"] == "invalid_generation"

            unknown_too_big = client.get(
                "/api/cats/cat-nope/chat/messages?generation=99999999999999999999",
                headers=self._auth(),
            )
            assert unknown_too_big.status_code == 422, unknown_too_big.text
            assert unknown_too_big.json()["error"]["code"] == "invalid_generation"
        finally:
            conn.close()

    def test_e1_duplicate_home_chat_work_rows_collapse_to_one_generation(
        self, tmp_path, monkeypatch
    ):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _data_dir = self._install_app(monkeypatch, tmp_path)
        self._remember_group_bindings(wrapped)
        conn.executemany(
            "INSERT INTO cat_work VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                # gen3 duplicate non-current row: the existing current=1 row must win.
                ("work-g3-dup", "cat-alpha", "home_chat", "cat-alpha", 3, 0, "completed", "2026-12-19T00:59:00Z", "2026-12-19T01:04:00Z"),
                # gen2 duplicate current row: the current=1 row must win over the existing current=0 row.
                ("work-g2-dup", "cat-alpha", "home_chat", "cat-alpha", 2, 1, "active", "2026-12-18T00:59:00Z", "2026-12-18T01:04:00Z"),
                # gen1 duplicate non-current row: first returned row kept, count must not double.
                ("work-g1-dup", "cat-alpha", "home_chat", "cat-alpha", 1, 0, "completed", "2026-12-17T00:59:00Z", "2026-12-17T01:04:00Z"),
            ],
        )
        client = TestClient(wrapped, raise_server_exceptions=False)
        try:
            response = client.get("/api/cats/cat-alpha/chat/generations", headers=self._auth())
            assert response.status_code == 200, response.text
            generations = response.json()["generations"]
            assert [g["generation"] for g in generations] == [3, 2, 1]
            assert len(generations) == 3
            gen3, gen2, gen1 = generations

            assert gen3["current"] is True
            assert gen3["state"] == "active"
            assert gen3["created_at"] == "2026-12-19T01:00:00Z"
            assert gen3["updated_at"] == "2026-12-19T01:05:00Z"
            assert gen3["message_count"] == 2
            assert gen3["first_user_preview"] == "gen3 private question"
            assert gen3["last_assistant_preview"] == "gen3 private answer"

            assert gen2["current"] is True
            assert gen2["state"] == "active"
            assert gen2["created_at"] == "2026-12-18T00:59:00Z"
            assert gen2["updated_at"] == "2026-12-18T01:04:00Z"
            assert gen2["message_count"] == 0
            assert gen2["first_user_preview"] is None
            assert gen2["last_assistant_preview"] is None

            # Message rows are counted once per generation, not once per work row.
            assert gen1["message_count"] == 2
        finally:
            conn.close()


def _load_real_f10_cats_modules(monkeypatch):
    """Load real upstream cats.memory_files + cats.tidy_up into sys.modules.

    Kept independent of any fake ``cats`` package installed by app fixtures.
    """
    import types

    cats_root = Path(r"D:\workspace\nexuscode\cats") / "cats"
    memory_path = cats_root / "memory_files.py"
    tidy_path = cats_root / "tidy_up.py"
    assert memory_path.exists(), "real MemoryFiles module is required for F10 verification"
    assert tidy_path.exists(), "real tidy_up module is required for F10 verification"

    memory_spec = importlib.util.spec_from_file_location("cats_memory_files_f10", memory_path)
    assert memory_spec is not None and memory_spec.loader is not None
    memory_mod = importlib.util.module_from_spec(memory_spec)
    sys.modules[memory_spec.name] = memory_mod
    memory_spec.loader.exec_module(memory_mod)
    monkeypatch.setitem(sys.modules, "cats.memory_files", memory_mod)

    existing_cats = sys.modules.get("cats")
    pkg = types.ModuleType("cats")
    pkg.__path__ = [str(cats_root)]
    setattr(pkg, "memory_files", memory_mod)
    sys.modules["cats"] = pkg
    try:
        tidy_spec = importlib.util.spec_from_file_location("cats_tidy_up_f10", tidy_path)
        assert tidy_spec is not None and tidy_spec.loader is not None
        tidy_mod = importlib.util.module_from_spec(tidy_spec)
        sys.modules[tidy_spec.name] = tidy_mod
        tidy_spec.loader.exec_module(tidy_mod)
    finally:
        if existing_cats is None:
            sys.modules.pop("cats", None)
        else:
            sys.modules["cats"] = existing_cats
    monkeypatch.setitem(sys.modules, "cats.tidy_up", tidy_mod)
    return memory_mod, tidy_mod


def _tidy_block(ops) -> str:
    return (
        "BEGIN_MEMORY_OPS\n"
        + json.dumps(ops, ensure_ascii=False)
        + "\nEND_MEMORY_OPS"
    )


class _F10JsonResponse:
    def __init__(self, status_code=200, payload=None, raw_text=None, invalid_json=False):
        self.status_code = status_code
        self._payload = payload
        self.text = raw_text if raw_text is not None else json.dumps(payload or {})
        self._invalid_json = invalid_json

    def json(self):
        if self._invalid_json:
            raise ValueError("invalid json")
        return self._payload


class _F10CaptureClient:
    def __init__(self, response):
        self.response = response
        self.calls = []
        self.closed = False

    def post(self, url, headers=None, json=None, timeout=None):  # noqa: A002 - mirror httpx signature
        self.calls.append({"url": url, "headers": dict(headers or {}), "json": json, "timeout": timeout})
        return self.response

    def close(self):
        self.closed = True


class _F10Generator:
    def __init__(self, output):
        self.output = output
        self.contexts = []

    def __call__(self, context):
        self.contexts.append(context)
        if isinstance(self.output, BaseException):
            raise self.output
        return self.output


class TestMemoryTidyPhase1F10:
    """F10: memory tidy-up Phase 1 host adapter + plain-text provider transport."""

    def _seed_memory(self, memory_mod, memory_dir):
        files = memory_mod.MemoryFiles(memory_dir, ensure=True)
        files.add_fact(
            "Owner verified fact",
            source_ref="owner:seed",
            actor="owner",
            actor_kind="owner",
            trust_level="owner",
            owner_confirmed=True,
        )
        files.add_fact(
            "User works in Wuhan",
            source_ref="verify:ext",
            actor="tidy-test",
            actor_kind="llm",
        )
        view = files.read_memory()
        return files, view

    def _install_endpoint(self, monkeypatch, tmp_path):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _calls, data_dir = _install_o2_app(monkeypatch, tmp_path)
        client = TestClient(wrapped, raise_server_exceptions=False)
        memory_mod, tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        memory_root = data_dir / "memory"
        files, view = self._seed_memory(memory_mod, memory_root)
        conn.executemany(
            "INSERT INTO cat_chat_messages (message_id, cat_id, role, status, content, run_id, "
            "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ("f10-m1", "cat-alpha", "user", "committed", "F10 private question", "r1", "2026-12-19T01:00:00Z", "2026-12-19T01:00:00Z"),
                ("f10-m2", "cat-alpha", "assistant", "completed", "F10 private answer", "r1", "2026-12-19T01:01:00Z", "2026-12-19T01:01:00Z"),
            ],
        )
        builtin_id = client.get("/api/cats/cat-alpha/automations", headers=_O2_HEADERS).json()[
            "automations"
        ][0]["automation_id"]
        return client, conn, memory_mod, tidy_mod, memory_root, files, view, builtin_id

    # ------------------------------------------------------------------ #
    # tidy service unit matrix
    # ------------------------------------------------------------------ #
    def test_legal_ops_apply_atomically_via_upstream_tidy_up(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files, view = self._seed_memory(memory_mod, tmp_path / "memory")
        baseline_bytes = files.read_bytes("MEMORY.md")
        ext_fact = next(f for f in view.facts if f.trust_level == "external_candidate")
        gen = _F10Generator(
            _tidy_block(
                [
                    {"op": "rewrite", "fact_id": ext_fact.fact_id, "text": "User is based in Wuhan, China"},
                    {
                        "op": "add",
                        "text": "F10 tidy added candidate",
                        "source_ref": "f10:add",
                        "trust_level": "external_candidate",
                    },
                ]
            )
        )
        service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen, llm_enabled=True)
        result = service.run(
            host.MemoryTidyRequest(
                cat_id="cat-alpha",
                automation_id="auto-memory",
                messages=[{"role": "user", "content": "F10 private question", "created_at": "2026-12-19T01:00:00Z"}],
                now="2026-12-19T02:00:00Z",
            )
        )
        assert result["ok"] is True and result["applied"] is True
        assert result["mode"] == "tidy_up"
        assert result["summary_record"]["learned"] == 1
        assert result["summary_record"]["replaced"] == 1
        assert result["summary_record"]["row_id"] == f"MEMORY.md@{view.version + 1}"
        assert "整理记忆完成" in result["summary"]
        after_bytes = files.read_bytes("MEMORY.md")
        assert after_bytes != baseline_bytes
        after = files.read_memory()
        assert after.version == view.version + 1
        assert "User is based in Wuhan, China" in after.text
        assert "F10 tidy added candidate" in after.text
        assert any(r.get("action") == "tidy_up" for r in files.history("MEMORY.md"))
        assert gen.contexts and gen.contexts[0]["messages"][0]["content"] == "F10 private question"

        audit_path = tmp_path / "memory" / ".memory" / "tidy_runs.jsonl"
        lines = [json.loads(line) for line in audit_path.read_text(encoding="utf-8").splitlines()]
        assert len(lines) == 1
        record = lines[0]
        assert record["event"] == "run" and record["status"] == "applied"
        assert record["run_id"] == result["run_id"]
        assert record["ops_summary"] == {"remove": 0, "rewrite": 1, "file": 0, "add": 1}
        assert len(record["writes"]) == 1
        write = record["writes"][0]
        assert write["path"] == "MEMORY.md"
        assert write["version_before"] == view.version
        assert write["version_after"] == view.version + 1
        assert len(write["before_sha256"]) == 64 and len(write["after_sha256"]) == 64
        assert write["row_id"] == f"MEMORY.md@{view.version + 1}"

    def test_stale_expected_version_rejected_without_byte_changes(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files, view = self._seed_memory(memory_mod, tmp_path / "memory")
        baseline = files.read_bytes("MEMORY.md")
        ext_fact = next(f for f in view.facts if f.trust_level == "external_candidate")
        gen = _F10Generator(_tidy_block([{"op": "remove", "fact_id": ext_fact.fact_id}]))
        service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen, llm_enabled=True)
        result = service.run(
            host.MemoryTidyRequest(cat_id="cat-alpha", messages=[], memory_version=1)
        )
        assert result["ok"] is False and result["applied"] is False
        assert result["mode"] == "tidy_up"
        assert result["error"]["stage"] == "tidy_up"
        assert result["error"]["kind"] == "TidyUpStaleVersionError"
        assert files.read_bytes("MEMORY.md") == baseline
        assert files.current_version("MEMORY.md") == view.version
        assert not any(r.get("action") == "tidy_up" for r in files.history("MEMORY.md"))
        audit = [
            json.loads(line)
            for line in (tmp_path / "memory" / ".memory" / "tidy_runs.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        assert audit[-1]["status"] == "failed" and audit[-1]["writes"] == []

    def test_owner_fact_delete_rejected_by_upstream_trust_gate(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files, view = self._seed_memory(memory_mod, tmp_path / "memory")
        baseline = files.read_bytes("MEMORY.md")
        owner_fact = next(f for f in view.facts if f.trust_level == "owner")
        gen = _F10Generator(_tidy_block([{"op": "remove", "fact_id": owner_fact.fact_id}]))
        service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen, llm_enabled=True)
        result = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert result["ok"] is False and result["applied"] is False
        assert result["error"]["kind"] == "TidyUpTrustViolationError"
        assert files.read_bytes("MEMORY.md") == baseline
        assert files.current_version("MEMORY.md") == view.version

    def test_malformed_missing_empty_and_oversized_ops_rejected_zero_writes(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files, view = self._seed_memory(memory_mod, tmp_path / "memory")
        baseline = files.read_bytes("MEMORY.md")
        too_many = _tidy_block(
            [
                {"op": "add", "text": f"bulk {i}", "source_ref": "f10:bulk", "trust_level": "external_candidate"}
                for i in range(201)
            ]
        )
        cases = [
            ("no markers at all", "missing_markers"),
            ("BEGIN_MEMORY_OPS\nnot-json\nEND_MEMORY_OPS", "invalid_json"),
            ("BEGIN_MEMORY_OPS\n[]\nEND_MEMORY_OPS", "empty_ops"),
            ("BEGIN_MEMORY_OPS\n{\"op\":\"add\"}\nEND_MEMORY_OPS", "not_list"),
            (_tidy_block([{"op": "delete", "fact_id": "mem_x"}]), "unknown_op"),
            (too_many, "too_many_ops"),
            ("BEGIN_MEMORY_OPS\n" + ("x" * 70000) + "\nEND_MEMORY_OPS", "ops_too_large"),
        ]
        for output, expected_code in cases:
            gen = _F10Generator(output)
            service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen, llm_enabled=True)
            result = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
            assert result["ok"] is False and result["applied"] is False, expected_code
            assert result["error"]["stage"] == "parse"
            assert result["error"]["code"] == expected_code
            assert files.read_bytes("MEMORY.md") == baseline
            assert files.current_version("MEMORY.md") == view.version
        audit = [
            json.loads(line)
            for line in (tmp_path / "memory" / ".memory" / "tidy_runs.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        assert len(audit) == len(cases)
        assert all(row["status"] == "failed" and row["writes"] == [] for row in audit)

    def test_generator_error_timeout_and_missing_generator_zero_writes(self, tmp_path, monkeypatch):
        import time

        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files, view = self._seed_memory(memory_mod, tmp_path / "memory")
        baseline = files.read_bytes("MEMORY.md")

        broken = host.CatMemoryTidyService(
            tmp_path / "memory", generator=_F10Generator(RuntimeError("generator exploded")), llm_enabled=True
        )
        result = broken.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert result["ok"] is False and result["error"]["kind"] == "RuntimeError"
        assert files.read_bytes("MEMORY.md") == baseline

        def sleepy(_context):
            time.sleep(0.25)
            return _tidy_block([{"op": "add", "text": "late", "source_ref": "f10:late"}])

        slow = host.CatMemoryTidyService(
            tmp_path / "memory", generator=sleepy, llm_enabled=True, timeout_s=0.02
        )
        t0 = time.monotonic()
        result = slow.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert time.monotonic() - t0 < 1.0
        assert result["ok"] is False and result["error"]["kind"] == "TimeoutError"
        assert files.read_bytes("MEMORY.md") == baseline

        no_gen = host.CatMemoryTidyService(tmp_path / "memory", generator=None, llm_enabled=True)
        result = no_gen.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert result["ok"] is False and result["applied"] is False
        assert result["error"]["stage"] == "config"
        assert result["error"]["code"] == "missing_generator"
        assert files.read_bytes("MEMORY.md") == baseline
        assert files.current_version("MEMORY.md") == view.version

    def test_history_append_and_undo_restores_bytes_but_refuses_after_manual_change(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files, view = self._seed_memory(memory_mod, tmp_path / "memory")
        baseline = files.read_bytes("MEMORY.md")
        baseline_version = view.version
        ext_fact = next(f for f in view.facts if f.trust_level == "external_candidate")
        ops = [
            {"op": "rewrite", "fact_id": ext_fact.fact_id, "text": "User is based in Wuhan, China"},
            {"op": "add", "text": "F10 undo candidate", "source_ref": "f10:undo"},
        ]
        gen = _F10Generator(_tidy_block(ops))
        service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen, llm_enabled=True)
        applied = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert applied["ok"] is True
        history = service.list_history("cat-alpha")
        assert history and history[0]["event"] == "run"
        assert history[0]["run_id"] == applied["run_id"]

        undone = service.undo_last(cat_id="cat-alpha")
        assert undone["ok"] is True and undone["status"] == "undone"
        assert undone["run_id"] == applied["run_id"]
        assert undone["restored_version"] == baseline_version
        assert undone["path"] == "MEMORY.md"
        assert files.read_bytes("MEMORY.md") == baseline
        assert files.current_version("MEMORY.md") > baseline_version
        audit = [
            json.loads(line)
            for line in (tmp_path / "memory" / ".memory" / "tidy_runs.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        assert [row["event"] for row in audit] == ["run", "undo"]
        assert audit[1]["status"] == "undone" and audit[1]["restored"][0]["path"] == "MEMORY.md"

        # A later tidy run followed by a manual edit must NOT be overwritten by undo.
        applied2 = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert applied2["ok"] is True
        files.add_fact("Manual owner-era candidate", source_ref="manual:1", actor="tidy-test", actor_kind="llm")
        manual_bytes = files.read_bytes("MEMORY.md")
        manual_version = files.current_version("MEMORY.md")
        refused = service.undo_last(cat_id="cat-alpha")
        assert refused["ok"] is False and refused["status"] == "conflict"
        assert refused["error"]["kind"] == "after_sha256_mismatch"
        assert files.read_bytes("MEMORY.md") == manual_bytes
        assert files.current_version("MEMORY.md") == manual_version
        audit = [
            json.loads(line)
            for line in (tmp_path / "memory" / ".memory" / "tidy_runs.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        assert audit[-1]["event"] == "undo" and audit[-1]["status"] == "conflict"

    def test_multi_file_tidy_run_is_refused_by_undo(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files, view = self._seed_memory(memory_mod, tmp_path / "memory")
        baseline = files.read_bytes("MEMORY.md")
        ext_fact = next(f for f in view.facts if f.trust_level == "external_candidate")
        gen = _F10Generator(_tidy_block([{"op": "file", "fact_id": ext_fact.fact_id, "topic": "preferences"}]))
        service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen, llm_enabled=True)
        applied = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert applied["ok"] is True
        assert len(applied["writes"]) == 2
        tidied_bytes = files.read_bytes("MEMORY.md")
        refused = service.undo_last(cat_id="cat-alpha")
        assert refused["ok"] is False and refused["status"] == "conflict"
        assert refused["error"]["kind"] == "multi_file_undo_unsupported"
        assert files.read_bytes("MEMORY.md") == tidied_bytes
        assert tidied_bytes != baseline

    def test_feature_flag_default_deterministic_and_llm_disabled_ignore_generator(self, tmp_path, monkeypatch):
        monkeypatch.delenv("CATS_MEMORY_TIDY_MODE", raising=False)
        assert host._memory_tidy_mode() == "deterministic"
        gen = _F10Generator(_tidy_block([{"op": "add", "text": "should not run", "source_ref": "f10:x"}]))
        service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen)
        result = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert service.llm_enabled is False
        assert result["ok"] is False and result["status"] == "disabled" and result["applied"] is False
        assert gen.contexts == []
        assert not (tmp_path / "memory" / ".memory" / "tidy_runs.jsonl").exists()
        assert not (tmp_path / "memory").exists()

    # ------------------------------------------------------------------ #
    # Host wiring: private-only messages + flag + deterministic fallback
    # ------------------------------------------------------------------ #
    def test_private_scope_message_filter_excludes_group_mail_auto_connector(self):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT PRIMARY KEY, cat_id TEXT, role TEXT, "
            "status TEXT, content TEXT, client_message_id TEXT, run_id TEXT, created_at TEXT)"
        )
        rows = [
            ("m1", "cat-alpha", "user", "committed", "private hi", "cid-private", "r1", "2026-12-19T01:07:00Z"),
            ("m2", "cat-alpha", "assistant", "completed", "private answer", None, "r1", "2026-12-19T01:06:00Z"),
            ("m3", "cat-alpha", "user", "committed", "group secret", "cid-group", "r2", "2026-12-19T01:05:00Z"),
            ("m4", "cat-alpha", "assistant", "completed", "group answer", None, "r2", "2026-12-19T01:04:00Z"),
            ("m5", "cat-alpha", "user", "committed", "automation msg", "cid-auto", "r3", "2026-12-19T01:03:00Z"),
            ("m6", "cat-alpha", "user", "committed", "mail msg", "cid-mail", "r4", "2026-12-19T01:02:00Z"),
            ("m7", "cat-alpha", "user", "committed", "connector msg", "cid-conn", "r5", "2026-12-19T01:01:00Z"),
            ("m8", "cat-alpha", "user", "committed", "legacy feishu private-labeled msg", "feishu-ws-cat-alpha-old", "r6", "2026-12-19T01:00:30Z"),
        ]
        conn.executemany(
            "INSERT INTO cat_chat_messages (message_id, cat_id, role, status, content, client_message_id, run_id, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        mapping = {
            ("cat-alpha", "cid-private"): "private",
            ("cat-alpha", "cid-group"): "group:g1",
            ("cat-alpha", "cid-auto"): "auto:job1",
            ("cat-alpha", "cid-mail"): "mail",
            ("cat-alpha", "cid-conn"): "connector",
            ("cat-alpha", "feishu-ws-cat-alpha-old"): "private",
        }

        class _Scopes:
            def lookup(self, cat_id, client_message_id=None, run_id=None):
                return mapping.get((cat_id, client_message_id))

        selected = host._load_memory_maintenance_messages(conn, "cat-alpha", _Scopes(), limit=20)
        assert [row["content"] for row in selected] == ["private hi", "private answer"]
        conn.close()

    def test_endpoint_default_deterministic_ignores_injected_generator(self, monkeypatch, tmp_path):
        monkeypatch.delenv("CATS_MEMORY_TIDY_MODE", raising=False)
        client, conn, memory_mod, _tidy_mod, memory_root, files, view, builtin_id = self._install_endpoint(
            monkeypatch, tmp_path
        )
        baseline = files.read_bytes("MEMORY.md")
        gen = _F10Generator(_tidy_block([{"op": "add", "text": "unexpected tidy", "source_ref": "f10:unexpected"}]))
        monkeypatch.setattr(host, "_MEMORY_TIDY_GENERATOR", gen, raising=False)
        response = client.post(
            f"/api/cats/cat-alpha/automations/{builtin_id}/run", headers=_O2_HEADERS
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["mode"] == "memory_files"
        assert gen.contexts == []
        assert not (memory_root / ".memory" / "tidy_runs.jsonl").exists()
        assert files.read_bytes("MEMORY.md") != baseline
        assert any(r.get("action") == "add_fact" for r in files.history("MEMORY.md"))
        assert not any(r.get("action") == "tidy_up" for r in files.history("MEMORY.md"))
        conn.close()

    def test_endpoint_llm_mode_without_generator_falls_back_and_audits_failure(self, monkeypatch, tmp_path):
        monkeypatch.setenv("CATS_MEMORY_TIDY_MODE", "llm")
        client, conn, memory_mod, _tidy_mod, memory_root, files, view, builtin_id = self._install_endpoint(
            monkeypatch, tmp_path
        )
        baseline = files.read_bytes("MEMORY.md")
        monkeypatch.setattr(host, "_MEMORY_TIDY_GENERATOR", None, raising=False)
        response = client.post(
            f"/api/cats/cat-alpha/automations/{builtin_id}/run", headers=_O2_HEADERS
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["mode"] == "memory_files"
        assert files.read_bytes("MEMORY.md") != baseline
        actions = [r.get("action") for r in files.history("MEMORY.md")]
        assert "add_fact" in actions and "tidy_up" not in actions
        audit = [
            json.loads(line)
            for line in (memory_root / ".memory" / "tidy_runs.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        assert audit[-1]["event"] == "run" and audit[-1]["status"] == "failed"
        assert audit[-1]["error"]["stage"] == "config"
        assert audit[-1]["error"]["code"] == "missing_generator"
        assert "学到 1 条" in body["detail"]
        conn.close()

    def test_endpoint_llm_mode_with_injected_generator_applies_tidy_up(self, monkeypatch, tmp_path):
        monkeypatch.setenv("CATS_MEMORY_TIDY_MODE", "llm")
        client, conn, memory_mod, _tidy_mod, memory_root, files, view, builtin_id = self._install_endpoint(
            monkeypatch, tmp_path
        )
        ext_fact = next(f for f in view.facts if f.trust_level == "external_candidate")
        gen = _F10Generator(
            _tidy_block(
                [
                    {"op": "rewrite", "fact_id": ext_fact.fact_id, "text": "User is based in Wuhan, China"},
                    {"op": "add", "text": "F10 endpoint tidy add", "source_ref": "f10:endpoint"},
                ]
            )
        )
        monkeypatch.setattr(host, "_MEMORY_TIDY_GENERATOR", gen, raising=False)
        response = client.post(
            f"/api/cats/cat-alpha/automations/{builtin_id}/run", headers=_O2_HEADERS
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["mode"] == "tidy_up"
        assert body["summary_record"]["learned"] == 1
        assert body["summary_record"]["replaced"] == 1
        assert "整理记忆完成" in body["detail"]
        assert files.read_bytes("MEMORY.md").find(b"F10 endpoint tidy add") >= 0
        assert any(r.get("action") == "tidy_up" for r in files.history("MEMORY.md"))
        assert len(gen.contexts) == 1
        sent_contents = [m["content"] for m in gen.contexts[0]["messages"]]
        assert "F10 private question" in sent_contents and "F10 private answer" in sent_contents
        audit = [
            json.loads(line)
            for line in (memory_root / ".memory" / "tidy_runs.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        assert audit[-1]["status"] == "applied"
        assert audit[-1]["writes"][0]["path"] == "MEMORY.md"
        conn.close()

    # ------------------------------------------------------------------ #
    # HostProviderTransport.complete_text() thin text-only API
    # ------------------------------------------------------------------ #
    def test_complete_text_openai_with_tools_enabled_sends_no_tools(self, tmp_path):
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        client = _F10CaptureClient(
            _F10JsonResponse(
                200,
                {"choices": [{"message": {"role": "assistant", "content": "plain text answer"}}]},
            )
        )
        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: client,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
            tool_catalog_url="http://127.0.0.1:49999/internal/cats/tool-catalog",
        )
        assert transport._tool_rpc_configured() is True
        output = transport.complete_text(
            provider="deepseek", model="deepseek-chat", system="sys", user="hello", max_tokens=99
        )
        assert output == "plain text answer"
        assert client.closed is True
        assert len(client.calls) == 1
        call = client.calls[0]
        assert call["url"].endswith("/chat/completions")
        payload = call["json"]
        assert "tools" not in payload and "tool_choice" not in payload
        assert payload["stream"] is False
        assert payload["max_tokens"] == 99
        assert payload["messages"][0] == {"role": "system", "content": "sys"}
        assert payload["messages"][-1] == {"role": "user", "content": "hello"}
        assert "authorization" in {key.lower() for key in call["headers"]}

    def test_complete_text_anthropic_with_tools_enabled_sends_no_tools(self, tmp_path):
        provider_entry = _provider(
            id="claude",
            name="Claude",
            baseURL="https://api.anthropic.com",
            apiFormat="anthropic_messages",
            models=[{"id": "claude-sonnet", "name": "Claude Sonnet", "enabled": True}],
        )
        config_path = _write_config(tmp_path, {"providers": [provider_entry]})
        client = _F10CaptureClient(
            _F10JsonResponse(
                200,
                {"content": [{"type": "text", "text": "anthropic text answer"}], "stop_reason": "end_turn"},
            )
        )
        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: client,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
        )
        assert transport._tool_rpc_configured() is True
        output = transport.complete_text(
            provider="claude", model="claude-sonnet", system="sys", user="hello", max_tokens=77
        )
        assert output == "anthropic text answer"
        assert len(client.calls) == 1
        call = client.calls[0]
        assert call["url"].endswith("/v1/messages")
        payload = call["json"]
        assert "tools" not in payload and "tool_choice" not in payload
        assert payload["stream"] is False
        assert payload["max_tokens"] == 77
        assert call["headers"].get("anthropic-version") == "2023-06-01"

    @pytest.mark.parametrize(
        "api_format,patch,response_payload",
        [
            (
                "chat_completions",
                {"baseURL": "https://api.deepseek.com"},
                {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "ignored",
                                "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}],
                            },
                            "finish_reason": "tool_calls",
                        }
                    ]
                },
            ),
            (
                "anthropic_messages",
                {"baseURL": "https://api.anthropic.com"},
                {"content": [{"type": "tool_use", "id": "t1", "name": "read_file", "input": {}}], "stop_reason": "tool_use"},
            ),
        ],
    )
    def test_complete_text_fails_closed_on_returned_tool_calls(self, tmp_path, api_format, patch, response_payload):
        provider_entry = _provider(apiFormat=api_format, **patch)
        config_path = _write_config(tmp_path, {"providers": [provider_entry]})
        client = _F10CaptureClient(_F10JsonResponse(200, response_payload))
        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: client,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
        )
        with pytest.raises(host.HostProviderError, match="unexpected_tool_call"):
            transport.complete_text(provider="deepseek", model="deepseek-chat", user="hi")
        assert len(client.calls) == 1
        assert "tools" not in client.calls[0]["json"]
        assert "tool_choice" not in client.calls[0]["json"]
        assert client.closed is True


class TestF14Hardening:
    """F14 fixes from F13 review: P1-01, P2-01, P2-03, P2-05, P2-02/P3-02/P3-01."""

    def test_f14_p1_01_generator_context_minimized_but_upstream_gets_full_memory(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files = memory_mod.MemoryFiles(tmp_path / "memory", ensure=True)
        files.add_fact(
            "Owner verified fact: OWNER_CONFIDENTIAL_ID_778899",
            source_ref="owner:secret",
            actor="owner",
            actor_kind="owner",
            trust_level="owner",
            owner_confirmed=True,
        )
        files.add_fact(
            "VERIFIED_CONFIDENTIAL_ADDRESS_445566",
            source_ref="verified:secret",
            actor="owner",
            actor_kind="owner",
            trust_level="verified",
            owner_confirmed=True,
        )
        files.add_fact(
            "User works in Wuhan",
            source_ref="ext:1",
            actor="tidy-test",
            actor_kind="llm",
        )
        view = files.read_memory()
        ext_fact = next(f for f in view.facts if f.trust_level == "external_candidate")
        gen = _F10Generator(
            _tidy_block(
                [
                    {"op": "rewrite", "fact_id": ext_fact.fact_id, "text": "User is based in Wuhan, China"},
                    {
                        "op": "add",
                        "text": "F14 minimized add",
                        "source_ref": "f14:add",
                        "trust_level": "external_candidate",
                    },
                ]
            )
        )
        service = host.CatMemoryTidyService(tmp_path / "memory", generator=gen, llm_enabled=True)
        result = service.run(
            host.MemoryTidyRequest(
                cat_id="cat-alpha",
                messages=[
                    {"role": "user", "content": "Home note sk-super-secret-key-0123456789 organize", "created_at": "2026-12-20T01:00:00Z"},
                    {"role": "assistant", "content": "Bearer abcdef123456", "created_at": "2026-12-20T01:01:00Z"},
                ],
                # Even if a caller supplies the full text, it must not be sent.
                memory_text=view.text,
            )
        )
        assert result["ok"] is True and result["applied"] is True
        assert result["after_version"] == view.version + 1
        assert gen.contexts
        context = gen.contexts[0]
        serialized = json.dumps(context, ensure_ascii=False)
        assert "OWNER_CONFIDENTIAL_ID_778899" not in serialized
        assert "VERIFIED_CONFIDENTIAL_ADDRESS_445566" not in serialized
        assert "sk-super-secret-key-0123456789" not in serialized
        assert "Bearer abcdef123456" not in serialized
        assert "User works in Wuhan" in serialized
        assert context["memory_text_scope"] == "external_candidate_only"
        assert context["memory_version"] == view.version
        assert context["facts"] and all(
            fact["trust_level"] == "external_candidate" for fact in context["facts"]
        )
        assert "OWNER_CONFIDENTIAL_ID_778899" not in context["memory_text"]
        assert "VERIFIED_CONFIDENTIAL_ADDRESS_445566" not in context["memory_text"]

        # Upstream tidy_up still saw the full memory and applied against the
        # correct expected_version; owner/verified facts are untouched.
        after = files.read_memory()
        assert after.version == view.version + 1
        assert "OWNER_CONFIDENTIAL_ID_778899" in after.text
        assert "VERIFIED_CONFIDENTIAL_ADDRESS_445566" in after.text
        assert "User is based in Wuhan, China" in after.text
        assert "F14 minimized add" in after.text

    def test_f14_p2_01_large_audit_jsonl_is_valid_and_undo_still_works(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        memory_dir = tmp_path / "memory"
        files = memory_mod.MemoryFiles(memory_dir, ensure=True)
        files.add_fact("User works in Wuhan", source_ref="ext:1", actor="tidy-test", actor_kind="llm")
        baseline_bytes = files.read_bytes("MEMORY.md")

        big_writes = [
            {
                "path": "MEMORY.md" if i == 0 else f"memory/topic_{i:02d}.md",
                "version_before": 1,
                "version_after": 2,
                "row_id": f"memory/topic_{i:02d}.md@2",
                "action": "tidy_up",
                "before_sha256": ("a" * 63) + str(i % 10),
                "after_sha256": ("b" * 63) + str(i % 10),
            }
            for i in range(21)
        ]
        big_record = {
            "schema": 1,
            "event": "run",
            "run_id": "tidy_big_21_writes",
            "cat_id": "cat-alpha",
            "automation_id": "memory_maintenance",
            "trigger": "manual",
            "status": "applied",
            "mode": "tidy_up",
            "feature_flag": True,
            "started_at": "2026-12-20T01:00:00Z",
            "finished_at": "2026-12-20T01:00:01Z",
            "generator": {"kind": "FakeGenerator"},
            "before": {"MEMORY.md": 1},
            "ops_summary": {"remove": 0, "rewrite": 0, "file": 20, "add": 0},
            "limits": {},
            "writes": big_writes,
            "error": None,
        }
        host._append_memory_tidy_run(memory_dir, big_record)
        audit_path = memory_dir / ".memory" / "tidy_runs.jsonl"
        first_line = audit_path.read_text(encoding="utf-8").splitlines()[0]
        assert len(first_line) > 4000
        decoded_first = json.loads(first_line)
        assert len(decoded_first["writes"]) == 21
        records = host._read_memory_tidy_runs(memory_dir)
        assert len(records) == 1 and records[0]["run_id"] == "tidy_big_21_writes"

        gen = _F10Generator(
            _tidy_block([{"op": "add", "text": "F14 undoable add", "source_ref": "f14:undo"}])
        )
        service = host.CatMemoryTidyService(memory_dir, generator=gen, llm_enabled=True)
        history = service.list_history("cat-alpha")
        assert len(history) == 1 and history[0]["run_id"] == "tidy_big_21_writes"
        refused_big = service.undo_last(cat_id="cat-alpha")
        assert refused_big["ok"] is False
        assert refused_big["error"]["kind"] == "multi_file_undo_unsupported"

        applied = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert applied["ok"] is True and applied["applied"] is True
        assert sum(1 for row in service.list_history("cat-alpha") if row.get("event") == "run") == 2
        assert files.read_bytes("MEMORY.md") != baseline_bytes
        undone = service.undo_last(cat_id="cat-alpha")
        assert undone["ok"] is True and undone["status"] == "undone"
        assert undone["run_id"] == applied["run_id"]
        assert files.read_bytes("MEMORY.md") == baseline_bytes
        lines = audit_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 4
        parsed = [json.loads(line) for line in lines]
        assert [row["event"] for row in parsed] == ["run", "undo", "run", "undo"]
        assert len(parsed[0]["writes"]) == 21
        assert parsed[-1]["status"] == "undone"

    def test_f14_p2_03_memory_window_survives_250_newer_non_private_rows(self):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE cat_chat_messages (message_id TEXT PRIMARY KEY, cat_id TEXT, role TEXT, "
            "status TEXT, content TEXT, client_message_id TEXT, run_id TEXT, created_at TEXT)"
        )
        rows = []
        for i in range(250):
            if i % 3 == 0:
                cid, scope = f"client-group-{i}", "group:g1"
            elif i % 3 == 1:
                cid, scope = f"feishu-ws-cat-alpha-noise-{i}", "connector"
            else:
                cid, scope = f"client-auto-{i}", "auto:a1"
            rows.append(
                (
                    f"noise-{i:03d}",
                    "cat-alpha",
                    "user",
                    "committed",
                    f"noise {i} ({scope})",
                    cid,
                    f"run-noise-{i:03d}",
                    f"2026-12-20T02:{i // 60:02d}:{i % 60:02d}Z",
                )
            )
        rows.extend(
            [
                ("home-old-u", "cat-alpha", "user", "committed", "old home question", "client-home-old", "run-home-old", "2026-12-19T01:00:00Z"),
                ("home-old-a", "cat-alpha", "assistant", "completed", "old home answer", None, "run-home-old", "2026-12-19T01:01:00Z"),
            ]
        )
        conn.executemany(
            "INSERT INTO cat_chat_messages (message_id, cat_id, role, status, content, client_message_id, run_id, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        mapping = {}
        for i in range(250):
            if i % 3 == 0:
                mapping[("cat-alpha", f"client-group-{i}")] = "group:g1"
            elif i % 3 == 1:
                mapping[("cat-alpha", f"feishu-ws-cat-alpha-noise-{i}")] = "connector"
            else:
                mapping[("cat-alpha", f"client-auto-{i}")] = "auto:a1"

        class _Scopes:
            def lookup(self, cat_id, client_message_id=None, run_id=None):
                return mapping.get((cat_id, client_message_id))

        selected = host._load_memory_maintenance_messages(conn, "cat-alpha", _Scopes(), limit=5)
        assert [row["content"] for row in selected] == ["old home answer", "old home question"]
        conn.close()

    def test_f14_p2_05_orphan_assistant_fail_closed_and_normal_home_preserved(self, tmp_path, monkeypatch):
        from fastapi.testclient import TestClient

        wrapped, _app, conn, _data_dir = (
            TestB2P0SessionScopeAndWakeCredentials._install_chat_messages_app(
                SimpleNamespace(), monkeypatch, tmp_path
            )
        )
        scopes = wrapped._session_scopes
        try:
            scopes.remember("cat-alpha", "client-g1", "group:g1")
            conn.executemany(
                "INSERT INTO cat_chat_messages (message_id, cat_id, work_id, generation, role, "
                "client_message_id, run_id, status, content, checkpoint_seq, created_at, updated_at) "
                "VALUES (?, 'cat-alpha', 'work-1', 1, ?, ?, ?, ?, ?, 0, ?, ?)",
                [
                    ("m-f14-orphan-a", "assistant", None, "run-f14-orphan", "completed", "orphan connector answer", "2026-12-19T00:20:01Z", "2026-12-19T00:20:01Z"),
                    ("m-f14-nocid-u", "user", None, "run-f14-nocid", "committed", "home nocid question", "2026-12-19T00:21:01Z", "2026-12-19T00:21:01Z"),
                    ("m-f14-nocid-a", "assistant", None, "run-f14-nocid", "completed", "home nocid answer", "2026-12-19T00:21:02Z", "2026-12-19T00:21:02Z"),
                ],
            )
            orphan_scope = host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", None, "run-f14-orphan", role="assistant"
            )
            assert orphan_scope == host._UNATTRIBUTABLE_ASSISTANT_SCOPE
            for viewer in ("private", "mail", "auto:a1", "group:g1", "connector"):
                assert host._chat_scope_visible(orphan_scope, viewer) is False
            # Normal Home assistant with a sibling user row (even cid-less) is not harmed.
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", None, "run-f14-nocid", role="assistant"
            ) is None
            assert host._resolve_chat_row_scope(
                conn, scopes, "cat-alpha", None, "run-home", role="assistant"
            ) is None
            assert host._chat_scope_visible(None, "private") is True

            client = TestClient(wrapped, raise_server_exceptions=False)
            home = client.get(
                "/api/cats/cat-alpha/chat/messages?session_scope=private",
                headers={"Authorization": "Bearer test-token"},
            )
            assert home.status_code == 200, home.text
            home_ids = [m["message_id"] for m in home.json()["messages"]]
            assert home_ids == [
                "m-home-u",
                "m-home-a",
                "m-f14-nocid-u",
                "m-f14-nocid-a",
            ]
            assert "m-f14-orphan-a" not in home_ids

            for viewer in ("mail", "auto:a1", "group:g1", "connector"):
                response = client.get(
                    f"/api/cats/cat-alpha/chat/messages?session_scope={viewer}",
                    headers={"Authorization": "Bearer test-token"},
                )
                assert response.status_code == 200, response.text
                ids = [m["message_id"] for m in response.json()["messages"]]
                assert "m-f14-orphan-a" not in ids

            generations = client.get(
                "/api/cats/cat-alpha/chat/generations",
                headers={"Authorization": "Bearer test-token"},
            )
            assert generations.status_code == 200, generations.text
            gen1 = generations.json()["generations"][0]
            assert gen1["message_count"] == 4
            assert gen1["first_user_preview"] == "home private question"
            assert gen1["last_assistant_preview"] == "home nocid answer"
            assert "orphan connector answer" not in json.dumps(gen1, ensure_ascii=False)

            memory_rows = host._load_memory_maintenance_messages(conn, "cat-alpha", scopes, limit=20)
            memory_contents = [row["content"] for row in memory_rows]
            assert "orphan connector answer" not in memory_contents
            assert "home nocid answer" in memory_contents
            assert "home private answer" in memory_contents

            stats = host.count_legacy_connector_rows(conn, session_scopes=scopes)
            assert stats["total"] == 0
            assert stats["unattributable_assistant"] == 1
            assert stats["by_cat"]["cat-alpha"]["unattributable_assistant"] == 1
        finally:
            conn.close()

    def test_f14_p2_02_complete_text_timeout_and_daemon_generator_timeout(self, tmp_path, monkeypatch):
        import threading
        import time

        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        client = _F10CaptureClient(
            _F10JsonResponse(200, {"choices": [{"message": {"role": "assistant", "content": "ok"}}]})
        )
        transport = host.HostProviderTransport(
            config_path,
            client_factory=lambda: client,
            tool_rpc_url="http://127.0.0.1:49999/internal/cats/tool-rpc",
            tool_rpc_token="rpc-secret-token",
        )
        assert transport.complete_text(
            provider="deepseek", model="deepseek-chat", user="hi", timeout_s=2.5
        ) == "ok"
        assert client.calls[0]["timeout"] == 2.5
        # Default text timeout is 15s and is sent on the wire request.
        assert transport.complete_text(provider="deepseek", model="deepseek-chat", user="hi") == "ok"
        assert client.calls[1]["timeout"] == 15.0

        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        files = memory_mod.MemoryFiles(tmp_path / "memory", ensure=True)
        baseline = files.read_bytes("MEMORY.md")

        def sleepy(_context):
            time.sleep(0.25)
            return _tidy_block([{"op": "add", "text": "late", "source_ref": "f14:late"}])

        service = host.CatMemoryTidyService(
            tmp_path / "memory", generator=sleepy, llm_enabled=True, timeout_s=0.03
        )
        t0 = time.monotonic()
        result = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert time.monotonic() - t0 < 1.0
        assert result["ok"] is False and result["error"]["kind"] == "TimeoutError"
        assert files.read_bytes("MEMORY.md") == baseline
        worker_threads = [
            t for t in threading.enumerate() if t.name == "cats-memory-tidy-generator"
        ]
        assert all(t.daemon for t in worker_threads)

    def test_f14_p3_02_audit_failure_message_contains_no_raw_exception_text(self, tmp_path, monkeypatch):
        memory_mod, _tidy_mod = _load_real_f10_cats_modules(monkeypatch)
        memory_dir = tmp_path / "memory"
        files = memory_mod.MemoryFiles(memory_dir, ensure=True)
        baseline = files.read_bytes("MEMORY.md")
        secret_text = "OWNER_CONFIDENTIAL_ID_778899 sk-super-secret-key-0123456789"

        def exploding(_context):
            raise RuntimeError(f"model output echoed: {secret_text}")

        service = host.CatMemoryTidyService(memory_dir, generator=exploding, llm_enabled=True)
        result = service.run(host.MemoryTidyRequest(cat_id="cat-alpha", messages=[]))
        assert result["ok"] is False
        assert result["error"]["kind"] == "RuntimeError"
        assert secret_text not in json.dumps(result, ensure_ascii=False)
        audit_text = (memory_dir / ".memory" / "tidy_runs.jsonl").read_text(encoding="utf-8")
        assert secret_text not in audit_text
        assert "sk-super-secret-key-0123456789" not in audit_text
        assert "details omitted" in audit_text
        assert files.read_bytes("MEMORY.md") == baseline

    def test_f14_p3_01_stats_lookup_does_not_prune_ttl_scope_rows(self, tmp_path):
        db_path = tmp_path / "scope.db"
        store = host._SessionScopeStore(db_path=db_path, ttl_s=60)
        try:
            store.remember("cat-alpha", "feishu-ws-cat-alpha-old", "private")
            store._conn.execute(
                "UPDATE cats_session_scope SET expires_at = 1 WHERE cat_id = 'cat-alpha'"
            )
            store._conn.commit()
            conn = sqlite3.connect(":memory:")
            conn.execute(
                "CREATE TABLE cat_chat_messages (message_id TEXT PRIMARY KEY, cat_id TEXT, role TEXT, "
                "status TEXT, content TEXT, client_message_id TEXT, run_id TEXT, created_at TEXT)"
            )
            conn.execute(
                "INSERT INTO cat_chat_messages VALUES ('m1', 'cat-alpha', 'user', 'committed', 'x', "
                "'feishu-ws-cat-alpha-old', 'r1', '2026-12-20T01:00:00Z')"
            )
            stats = host.count_legacy_connector_rows(conn, session_scopes=store)
            assert stats["available"] is True
            assert stats["total"] == 1
            # Diagnostic stats must not delete expired scope rows.
            row_count = store._conn.execute(
                "SELECT COUNT(*) FROM cats_session_scope WHERE cat_id = 'cat-alpha'"
            ).fetchone()[0]
            assert row_count == 1
            conn.close()
        finally:
            store.close()


def _load_real_g1_tool_policy(monkeypatch):
    """Load real upstream ``cats.tool_policy`` with its real package siblings."""
    import types

    cats_root = Path(r"D:\workspace\nexuscode\cats") / "cats"
    assert (cats_root / "tool_policy.py").exists(), "real tool_policy.py required for G1"
    for mod_name in ("cats.tool_policy", "cats.exec_isolation", "cats.migrations"):
        monkeypatch.delitem(sys.modules, mod_name, raising=False)
    pkg = types.ModuleType("cats")
    pkg.__path__ = [str(cats_root)]
    monkeypatch.setitem(sys.modules, "cats", pkg)
    tp = importlib.import_module("cats.tool_policy")
    monkeypatch.setitem(sys.modules, "cats.tool_policy", tp)
    return tp


class _G1JsonResponse:
    def __init__(self, status_code=200, payload=None, invalid_json=False):
        self.status_code = status_code
        self._payload = payload
        self._invalid_json = invalid_json

    def json(self):
        if self._invalid_json:
            raise ValueError("invalid json")
        return self._payload


class _G1CatalogClient:
    def __init__(self, response=None, error=None):
        self.response = response
        self.error = error
        self.calls = []
        self.closed = 0

    def post(self, url, headers=None, json=None, timeout=None):  # noqa: A002
        self.calls.append({"url": url, "headers": dict(headers or {}), "json": json, "timeout": timeout})
        if self.error is not None:
            raise self.error
        return self.response

    def close(self):
        self.closed += 1


class _G1RecordingExecutorClient:
    def __init__(self, payloads, response):
        self.payloads = payloads
        self.response = response

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def stream(self, method, url, headers=None, json=None):
        self.payloads.append(json)
        return self.response

    def post(self, url, headers=None, json=None):
        return SimpleNamespace(status_code=200)


class TestG1ToolPolicyChannel:
    """T5 phase A: HostCatalog provider + frozen Run snapshot + workspace intersection."""

    _CATALOG_WIRE = {
        "catalog_version": "g1-v1",
        "mcp_servers": [
            {
                "name": "fs",
                "enabled": True,
                "tools": [
                    {"name": "read_file", "description": "Read file", "read_only": True},
                    {"name": "search", "description": "Search files", "read_only": True},
                    {"name": "write_file", "description": "Write file", "read_only": False},
                ],
            }
        ],
        "skills": [{"name": "review", "description": "Code review", "source": "builtin"}],
    }

    def _make_payload_db(self):
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE cats (cat_id TEXT PRIMARY KEY, display_name TEXT)")
        conn.execute("INSERT INTO cats VALUES ('cat-alpha', 'Alpha')")
        conn.execute(
            "CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT, tool_policy_snapshot_json TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_workspace_bindings (binding_id TEXT, cat_id TEXT, repo_path TEXT, "
            "workspace_policy_json TEXT, created_at TEXT)"
        )
        conn.execute(
            "CREATE TABLE cat_tool_policies (cat_id TEXT PRIMARY KEY, allowed_mcp_servers_json TEXT, "
            "allowed_mcp_tools_json TEXT, allowed_skills_json TEXT, policy_version INTEGER, updated_at TEXT)"
        )
        return conn

    def _insert_binding(self, conn, binding_id="ws-1", policy=None, repo_path="D:/ws/alpha"):
        conn.execute(
            "INSERT INTO cat_workspace_bindings (binding_id, cat_id, repo_path, workspace_policy_json, created_at) "
            "VALUES (?, 'cat-alpha', ?, ?, '2026-12-20T00:00:00Z')",
            (binding_id, repo_path, json.dumps(policy or {})),
        )

    def _make_executor(self, payloads, provider=None):
        resp = _FakeStreamResponse(
            status_code=200,
            lines=[
                json.dumps({"type": "delta", "delta": "ok"}),
                json.dumps({"type": "result", "status": "completed", "text": "ok"}),
            ],
        )
        return host._AgentHostChatExecutor(
            agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
            agent_run_token="tok-agent",
            client_factory=lambda: _G1RecordingExecutorClient(payloads, resp),
            tool_catalog_provider=provider,
        )

    @staticmethod
    def _run_ctx(conn, run_id="run-1", cat_id="cat-alpha"):
        return SimpleNamespace(
            run_id=run_id,
            cat_id=cat_id,
            generation=1,
            token=None,
            emit_delta=None,
            conn=conn,
        )

    @staticmethod
    def _turn():
        return SimpleNamespace(
            messages=[],
            system_prompt="You are a cat.",
            permission_mode="controlled",
            provider="deepseek",
            model="deepseek-chat",
            effort="medium",
        )

    def test_g1_payload_contains_only_snapshot_authorized_and_workspace_allowed_tools(self):
        conn = self._make_payload_db()
        snapshot = {
            "policy_version": 2,
            "host_catalog_version": "g1-v1",
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file", "fs:removed_tool"],
            "allowed_skills": ["review", "ghost_skill"],
            "frozen_at": "2026-12-20T00:00:00Z",
        }
        conn.execute(
            "INSERT INTO cat_runs VALUES ('run-1', 'cat-alpha', ?)",
            (json.dumps(snapshot),),
        )
        self._insert_binding(
            conn,
            policy={
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file", "fs:write_file"],
                "allowed_skills": ["review", "ghost_skill"],
            },
        )
        payloads = []
        executor = self._make_executor(payloads, provider=lambda: self._CATALOG_WIRE)
        assert executor(self._run_ctx(conn), self._turn()) == "ok"
        payload = payloads[0]
        assert payload["allowedMcpTools"] == [{"server": "fs", "tool": "read_file", "readOnly": True}]
        assert payload["allowedSkills"] == ["review"]
        dumped = json.dumps(payload, ensure_ascii=False)
        assert "fs:search" not in dumped and '"tool": "search"' not in dumped
        assert "write_file" not in dumped
        assert "removed_tool" not in dumped
        assert "ghost_skill" not in dumped
        assert "Bash" not in dumped and "shell" not in dumped
        conn.close()

    def test_g1_missing_corrupt_or_mismatched_snapshot_omits_auth_fields(self):
        # NULL + malformed + wrong cat_id + absent run all omit fields without raising.
        for raw, cat_id in (
            (None, "cat-alpha"),
            ("{not json", "cat-alpha"),
            ("[]", "cat-alpha"),
            (json.dumps({}), "cat-alpha"),
            (json.dumps(self._CATALOG_WIRE), "cat-other"),
        ):
            conn = self._make_payload_db()
            conn.execute("INSERT INTO cat_runs VALUES ('run-x', 'cat-alpha', ?)", (raw,))
            payloads = []
            executor = self._make_executor(payloads, provider=lambda: self._CATALOG_WIRE)
            assert executor(self._run_ctx(conn, run_id="run-x", cat_id=cat_id), self._turn()) == "ok"
            assert "allowedMcpTools" not in payloads[0]
            assert "allowedSkills" not in payloads[0]
            conn.close()

        # Missing snapshot column.
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE cat_runs (run_id TEXT PRIMARY KEY, cat_id TEXT)")
        conn.execute("INSERT INTO cat_runs VALUES ('run-old', 'cat-alpha')")
        payloads = []
        executor = self._make_executor(payloads, provider=lambda: self._CATALOG_WIRE)
        assert executor(self._run_ctx(conn, run_id="run-old"), self._turn()) == "ok"
        assert "allowedMcpTools" not in payloads[0] and "allowedSkills" not in payloads[0]
        conn.close()

        # conn=None.
        payloads = []
        executor = self._make_executor(payloads, provider=lambda: self._CATALOG_WIRE)
        assert executor(self._run_ctx(None, run_id="run-none"), self._turn()) == "ok"
        assert "allowedMcpTools" not in payloads[0] and "allowedSkills" not in payloads[0]

    def test_g1_run_payload_frozen_after_policy_changes_and_workspace_denied_new_run(self):
        conn = self._make_payload_db()
        snapshot = {
            "policy_version": 1,
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
            "frozen_at": "2026-12-20T00:00:00Z",
        }
        for run_id in ("run-freeze", "run-new"):
            conn.execute(
                "INSERT INTO cat_runs VALUES (?, 'cat-alpha', ?)",
                (run_id, json.dumps(snapshot)),
            )
        initial_ws = {
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
        }
        self._insert_binding(conn, policy=initial_ws)
        conn.execute(
            "INSERT INTO cat_tool_policies VALUES ('cat-alpha', '[\"fs\"]', '[\"fs:read_file\"]', "
            "'[\"review\"]', 1, '2026-12-20T00:00:00Z')"
        )
        payloads = []
        executor = self._make_executor(payloads, provider=lambda: self._CATALOG_WIRE)
        executor(self._run_ctx(conn, run_id="run-freeze"), self._turn())
        first = payloads[0]
        assert first["allowedMcpTools"] == [{"server": "fs", "tool": "read_file", "readOnly": True}]
        assert first["allowedSkills"] == ["review"]

        # Mutate both Cat policy and workspace policy after the frozen run started.
        conn.execute(
            "UPDATE cat_tool_policies SET allowed_mcp_tools_json = '[\"fs:search\"]', "
            "allowed_skills_json = '[]' WHERE cat_id = 'cat-alpha'"
        )
        conn.execute(
            "UPDATE cat_workspace_bindings SET workspace_policy_json = ? WHERE cat_id = 'cat-alpha'",
            (json.dumps({"allowed_mcp_servers": [], "allowed_mcp_tools": [], "allowed_skills": []}),),
        )
        executor(self._run_ctx(conn, run_id="run-freeze"), self._turn())
        assert payloads[1]["allowedMcpTools"] == first["allowedMcpTools"]
        assert payloads[1]["allowedSkills"] == first["allowedSkills"]

        # A new run sees the workspace revocation (cat policy live is not
        # consulted; Run snapshot stays the frozen ceiling and workspace shrinks it).
        executor(self._run_ctx(conn, run_id="run-new"), self._turn())
        assert payloads[2]["allowedMcpTools"] == []
        assert payloads[2]["allowedSkills"] == []
        conn.close()

    def test_g1_unavailable_catalog_defaults_readonly_false_and_catalog_failures(self):
        conn = self._make_payload_db()
        snapshot = {
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
        }
        conn.execute("INSERT INTO cat_runs VALUES ('run-nocat', 'cat-alpha', ?)", (json.dumps(snapshot),))
        self._insert_binding(
            conn,
            policy={
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review"],
            },
        )

        def _broken_provider():
            raise RuntimeError("catalog down")

        payloads = []
        executor = self._make_executor(payloads, provider=_broken_provider)
        executor(self._run_ctx(conn, run_id="run-nocat"), self._turn())
        assert payloads[0]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": False}
        ]
        # G6B P2-1: unavailable HostCatalog cannot prove skill membership ->
        # skills fail closed instead of keeping snapshot ∩ workspace.
        assert payloads[0]["allowedSkills"] == []
        conn.close()

    def test_g6b_catalog_recovery_allows_new_run_skills_while_failed_run_stays_closed(self):
        conn = self._make_payload_db()
        snapshot = {
            "policy_version": 1,
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
            "frozen_at": "2026-12-20T00:00:00Z",
        }
        for run_id in ("run-catalog-down", "run-catalog-up"):
            conn.execute(
                "INSERT INTO cat_runs VALUES (?, 'cat-alpha', ?)",
                (run_id, json.dumps(snapshot)),
            )
        self._insert_binding(
            conn,
            policy={
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review"],
            },
        )
        state = {"fail": True}
        provider_calls = {"count": 0}

        def _catalog_provider():
            provider_calls["count"] += 1
            if state["fail"]:
                raise RuntimeError("catalog temporarily down")
            return self._CATALOG_WIRE

        payloads = []
        executor = self._make_executor(payloads, provider=_catalog_provider)
        # First run starts while catalog is unavailable: skills fail closed and
        # MCP degrades to readOnly=false pending controlled approval.
        executor(self._run_ctx(conn, run_id="run-catalog-down"), self._turn())
        assert payloads[0]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": False}
        ]
        assert payloads[0]["allowedSkills"] == []

        # Catalog recovers, but the already-cached failed run stays closed and
        # does not widen on its next turn.
        state["fail"] = False
        executor(self._run_ctx(conn, run_id="run-catalog-down"), self._turn())
        assert payloads[1]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": False}
        ]
        assert payloads[1]["allowedSkills"] == []

        # A new run recomputes against the recovered catalog and gets review.
        executor(self._run_ctx(conn, run_id="run-catalog-up"), self._turn())
        assert payloads[2]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": True}
        ]
        assert payloads[2]["allowedSkills"] == ["review"]
        assert provider_calls["count"] == 2
        conn.close()

    def test_g1_host_catalog_provider_conversion_auth_version_and_cache(self, monkeypatch):
        tp = _load_real_g1_tool_policy(monkeypatch)
        raw_response = {
            "tools": [
                {
                    "name": "mcp__fs__read_file",
                    "server_name": "fs",
                    "tool_name": "read_file",
                    "description": "Read file",
                    "read_only": True,
                    "annotations": {"sensitive": "drop-me"},
                },
                {
                    "name": "mcp__fs__write_file",
                    "server_name": "fs",
                    "tool_name": "write_file",
                    "description": "Write file",
                    "read_only": False,
                },
            ],
            "skills": [{"name": "review", "description": "Code review"}],
            "authorization": "Bearer must-not-be-hashed",
            "api_key": "sk-secret-must-not-leak",
        }
        client = _G1CatalogClient(_G1JsonResponse(200, raw_response))
        provider = host._HostToolCatalogProvider(
            catalog_url="http://127.0.0.1:19999/internal/cats/tool-catalog",
            token="catalog-token",
            ttl_s=60,
            client_factory=lambda: client,
        )
        wire = provider()
        assert len(client.calls) == 1
        call = client.calls[0]
        assert call["url"] == "http://127.0.0.1:19999/internal/cats/tool-catalog"
        assert call["headers"]["authorization"] == "Bearer catalog-token"
        assert call["json"] == {}
        assert call["timeout"] == 5.0
        assert len(wire["catalog_version"]) == 16
        assert wire["mcp_servers"] == [
            {
                "name": "fs",
                "enabled": True,
                "tools": [
                    {"name": "read_file", "description": "Read file", "read_only": True},
                    {"name": "write_file", "description": "Write file", "read_only": False},
                ],
            }
        ]
        assert wire["skills"] == [{"name": "review", "description": "Code review", "source": ""}]
        assert "sk-secret-must-not-leak" not in json.dumps(wire)
        assert "drop-me" not in json.dumps(wire)
        # Cached within TTL -> no second HTTP call; still identical.
        assert provider() == wire
        assert len(client.calls) == 1
        normalized = tp.load_host_catalog(provider)
        assert normalized.catalog_version == wire["catalog_version"]
        assert normalized.server("fs").tool("read_file").read_only is True
        assert normalized.skill_names() == ("review",)

        # Sensitive/extra field changes do not alter catalog_version.
        same_shape = dict(raw_response)
        same_shape["authorization"] = "Bearer different"
        same_shape["api_key"] = "sk-other"
        provider_same = host._HostToolCatalogProvider(
            catalog_url="http://x/catalog", token="t", ttl_s=0,
            client_factory=lambda: _G1CatalogClient(_G1JsonResponse(200, same_shape)),
        )
        assert provider_same()["catalog_version"] == wire["catalog_version"]

        # Semantic change (read_only) changes catalog_version; ttl_s=0 refetches.
        changed = json.loads(json.dumps(raw_response))
        changed["tools"][0]["read_only"] = False
        client_changed = _G1CatalogClient(_G1JsonResponse(200, changed))
        provider_changed = host._HostToolCatalogProvider(
            catalog_url="http://x/catalog", token="t", ttl_s=0,
            client_factory=lambda: client_changed,
        )
        assert provider_changed()["catalog_version"] != wire["catalog_version"]
        provider_changed()
        assert len(client_changed.calls) == 2

    def test_g1_host_catalog_provider_failures_raise_503_error_not_fake_catalog(self, monkeypatch):
        tp = _load_real_g1_tool_policy(monkeypatch)
        cases = [
            ("http500", _G1CatalogClient(_G1JsonResponse(500, {})), None),
            ("timeout", _G1CatalogClient(error=TimeoutError("timed out")), None),
            ("invalid_json", _G1CatalogClient(_G1JsonResponse(200, invalid_json=True)), None),
            ("missing_tools", _G1CatalogClient(_G1JsonResponse(200, {"skills": []})), None),
            ("malformed_tool", _G1CatalogClient(_G1JsonResponse(200, {"tools": [{"tool_name": "x"}]})), None),
            ("empty_catalog", _G1CatalogClient(_G1JsonResponse(200, {"tools": [], "skills": []})), None),
            ("no_config", None, {"catalog_url": "", "token": ""}),
        ]
        for label, client, kw in cases:
            kwargs = kw if kw is not None else {
                "catalog_url": "http://127.0.0.1:19999/internal/cats/tool-catalog",
                "token": "tok",
                "ttl_s": 0,
                "client_factory": (lambda c=client: c),
            }
            provider = host._HostToolCatalogProvider(**kwargs)
            with pytest.raises(tp.ToolCatalogUnavailable):
                provider()
            with pytest.raises(tp.ToolCatalogUnavailable):
                tp.load_host_catalog(provider)
        deny_all = tp.build_run_policy_snapshot(
            None, tp.default_cat_policy("cat-alpha"), frozen_at="2026-12-20T00:00:00Z"
        )
        assert deny_all["allowed_mcp_tools"] == []
        assert deny_all["allowed_skills"] == []

    def test_g1_build_app_injects_same_provider_into_runtime_and_executor(self, tmp_path, monkeypatch):
        captured = {}

        class _FakeApp:
            def get(self, _path):
                return lambda fn: fn

        def _create_app(config, *, runtime):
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
        config_path = _write_config(tmp_path, {"providers": [_provider()]})
        monkeypatch.setenv("CATS_AGENT_HOST_MODE", "1")
        monkeypatch.setenv("CATS_AGENT_RUN_URL", "http://127.0.0.1:19999/internal/cats/agent-run")
        monkeypatch.setenv("CATS_AGENT_RUN_TOKEN", "tok-1")
        host.build_app(
            data_dir=tmp_path / "data",
            config_path=config_path,
            port=18900,
            cats_repo_path=tmp_path / "cats_repo",
            secrets_dir=tmp_path / "secrets",
        )
        runtime = captured["runtime"]
        assert isinstance(runtime.tool_catalog, host._HostToolCatalogProvider)
        assert runtime.chat_executor._tool_catalog_provider is runtime.tool_catalog

    def test_h1b_provider_workspace_body_cache_isolation_and_invalid_paths(self, monkeypatch):
        tp = _load_real_g1_tool_policy(monkeypatch)

        def _wire_for(ws):
            if ws == "D:/ws/A":
                skills = [{"name": "review", "description": "A review"}]
            elif ws == "D:/ws/B":
                skills = [{"name": "deploy", "description": "B deploy"}]
            else:
                skills = []
            return {
                "tools": [
                    {
                        "server_name": "fs",
                        "tool_name": "read_file",
                        "description": "Read file",
                        "read_only": True,
                    }
                ],
                "skills": skills,
            }

        class _Client:
            def __init__(self):
                self.calls = []

            def post(self, url, headers=None, json=None, timeout=None):  # noqa: A002
                self.calls.append(json)
                return _G1JsonResponse(200, _wire_for((json or {}).get("workspacePath")))

            def close(self):
                pass

        client = _Client()
        provider = host._HostToolCatalogProvider(
            catalog_url="http://127.0.0.1:19999/internal/cats/tool-catalog",
            token="tok",
            ttl_s=60,
            client_factory=lambda: client,
        )
        wire_a = provider.get_for_workspace("D:/ws/A")
        wire_b = provider.get_for_workspace("D:/ws/B")
        default_wire = provider()
        assert [call for call in client.calls] == [
            {"workspacePath": "D:/ws/A"},
            {"workspacePath": "D:/ws/B"},
            {},
        ]
        assert [s["name"] for s in wire_a["skills"]] == ["review"]
        assert [s["name"] for s in wire_b["skills"]] == ["deploy"]
        assert default_wire["skills"] == []
        assert wire_a["catalog_version"] != wire_b["catalog_version"]
        # Per-key cache: repeat A and default without new HTTP calls.
        assert provider.get_for_workspace("D:/ws/A") == wire_a
        assert provider.get_for_workspace("  D:/ws/A  ") == wire_a
        assert provider() == default_wire
        assert len(client.calls) == 3
        provider.clear_cache()
        assert provider.get_for_workspace("D:/ws/A") == wire_a
        assert len(client.calls) == 4

        # Empty/None behaves as default without extra requests; malformed
        # workspace paths fail closed and never fall back to another catalog.
        assert provider.get_for_workspace("") == default_wire
        assert provider.get_for_workspace("   ") == default_wire
        assert provider.get_for_workspace(None) == default_wire
        # clear_cache dropped the default entry too: ""/spaces refetched once, None hits cache.
        assert len(client.calls) == 5
        for bad in (
            123,
            "D:/ws/\x00bad",
            "D:/ws/bad\n",
            "D:/ws/bad\x85",
            "D:/ws/A\u2028x",
            "D:/ws/A\u2029x",
            " " * 4097,
            "x" * 4097,
        ):
            with pytest.raises(tp.ToolCatalogUnavailable):
                provider.get_for_workspace(bad)
        assert len(client.calls) == 5

    def test_h1b_executor_uses_cat_workspace_catalog_and_isolates_runs(self):
        conn = self._make_payload_db()
        conn.execute("INSERT INTO cats VALUES ('cat-beta', 'Beta')")
        conn.execute("INSERT INTO cats VALUES ('cat-gamma', 'Gamma')")
        snapshot = {
            "policy_version": 1,
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review", "deploy"],
            "frozen_at": "2026-12-20T00:00:00Z",
        }
        for run_id, cat_id in (
            ("run-ws-a", "cat-alpha"),
            ("run-ws-b", "cat-beta"),
            ("run-default-ws", "cat-gamma"),
        ):
            conn.execute(
                "INSERT INTO cat_runs VALUES (?, ?, ?)",
                (run_id, cat_id, json.dumps(snapshot)),
            )
        conn.execute(
            "INSERT INTO cat_workspace_bindings (binding_id, cat_id, repo_path, workspace_policy_json, created_at) "
            "VALUES ('ws-a', 'cat-alpha', 'D:/ws/A', ?, '2026-12-20T00:00:00Z')",
            (json.dumps({
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review", "deploy"],
            }),),
        )
        conn.execute(
            "INSERT INTO cat_workspace_bindings (binding_id, cat_id, repo_path, workspace_policy_json, created_at) "
            "VALUES ('ws-b', 'cat-beta', 'D:/ws/B', ?, '2026-12-20T00:00:00Z')",
            (json.dumps({
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review", "deploy"],
            }),),
        )

        def _wire(skills):
            return {
                "catalog_version": "h1b",
                "mcp_servers": [{
                    "name": "fs",
                    "enabled": True,
                    "tools": [{"name": "read_file", "description": "Read", "read_only": True}],
                }],
                "skills": [{"name": name, "description": name, "source": ""} for name in skills],
            }

        class _WorkspaceProvider:
            def __init__(self):
                self.calls = []

            def get_for_workspace(self, workspace_path):
                self.calls.append(("workspace", workspace_path))
                if workspace_path == "D:/ws/A":
                    return _wire(["review"])
                if workspace_path == "D:/ws/B":
                    return _wire(["deploy"])
                return _wire([])

            def __call__(self):
                self.calls.append(("default", None))
                return _wire([])

        provider = _WorkspaceProvider()
        payloads = []
        executor = self._make_executor(payloads, provider=provider)
        executor(self._run_ctx(conn, run_id="run-ws-a", cat_id="cat-alpha"), self._turn())
        executor(self._run_ctx(conn, run_id="run-ws-b", cat_id="cat-beta"), self._turn())
        executor(self._run_ctx(conn, run_id="run-default-ws", cat_id="cat-gamma"), self._turn())
        assert payloads[0]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": True}
        ]
        assert payloads[0]["allowedSkills"] == ["review"]
        assert payloads[1]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": True}
        ]
        assert payloads[1]["allowedSkills"] == ["deploy"]
        # Gamma has no workspace binding -> default {} catalog (no skills).
        assert payloads[2]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": True}
        ]
        assert payloads[2]["allowedSkills"] == []
        assert provider.calls == [
            ("workspace", "D:/ws/A"),
            ("workspace", "D:/ws/B"),
            ("default", None),
        ]
        conn.close()

    def test_h1b_executor_falls_back_to_legacy_get_catalog_fake(self):
        conn = self._make_payload_db()
        snapshot = {
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
        }
        conn.execute("INSERT INTO cat_runs VALUES ('run-legacy', 'cat-alpha', ?)", (json.dumps(snapshot),))
        self._insert_binding(
            conn,
            policy={
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review"],
            },
        )

        class _LegacyProvider:
            def __init__(self):
                self.calls = 0

            def get_catalog(self):
                self.calls += 1
                return self._wire

            _wire = {
                "catalog_version": "legacy",
                "mcp_servers": [{
                    "name": "fs",
                    "enabled": True,
                    "tools": [{"name": "read_file", "description": "Read", "read_only": True}],
                }],
                "skills": [{"name": "review", "description": "Review", "source": ""}],
            }

        provider = _LegacyProvider()
        payloads = []
        executor = self._make_executor(payloads, provider=provider)
        executor(self._run_ctx(conn, run_id="run-legacy"), self._turn())
        assert payloads[0]["allowedSkills"] == ["review"]
        assert payloads[0]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": True}
        ]
        assert provider.calls == 1
        conn.close()

    def test_h1d_executor_invalid_workspace_path_fails_closed(self, monkeypatch):
        _load_real_g1_tool_policy(monkeypatch)
        snapshot = {
            "policy_version": 1,
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
            "frozen_at": "2026-12-20T00:00:00Z",
        }
        policy = {
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
        }
        for bad_path in ("D:/ws/bad\n", "D:/ws/bad\x85", "D:/" + "x" * 5000):
            conn = self._make_payload_db()
            conn.execute(
                "INSERT INTO cat_runs VALUES ('run-bad-ws', 'cat-alpha', ?)",
                (json.dumps(snapshot),),
            )
            conn.execute(
                "INSERT INTO cat_workspace_bindings (binding_id, cat_id, repo_path, workspace_policy_json, created_at) "
                "VALUES ('ws-bad', 'cat-alpha', ?, ?, '2026-12-20T00:00:00Z')",
                (bad_path, json.dumps(policy)),
            )
            client = _G1CatalogClient(response=_G1JsonResponse(200, {
                "tools": [{"server_name": "fs", "tool_name": "read_file", "description": "Read", "read_only": True}],
                "skills": [{"name": "review", "description": "Review"}],
            }))
            provider = host._HostToolCatalogProvider(
                catalog_url="http://127.0.0.1:19999/internal/cats/tool-catalog",
                token="tok",
                ttl_s=60,
                client_factory=lambda: client,
            )
            payloads = []
            executor = self._make_executor(payloads, provider=provider)
            executor(self._run_ctx(conn, run_id="run-bad-ws"), self._turn())
            assert payloads[0]["allowedMcpTools"] == [
                {"server": "fs", "tool": "read_file", "readOnly": False}
            ]
            assert payloads[0]["allowedSkills"] == []
            assert client.calls == []
            conn.close()

    def test_h1d_executor_none_provider_with_workspace_fails_closed(self, monkeypatch):
        _load_real_g1_tool_policy(monkeypatch)
        conn = self._make_payload_db()
        snapshot = {
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
        }
        conn.execute(
            "INSERT INTO cat_runs VALUES ('run-none-provider', 'cat-alpha', ?)",
            (json.dumps(snapshot),),
        )
        self._insert_binding(
            conn,
            policy={
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review"],
            },
        )
        payloads = []
        executor = self._make_executor(payloads, provider=None)
        executor(self._run_ctx(conn, run_id="run-none-provider"), self._turn())
        assert payloads[0]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": False}
        ]
        assert payloads[0]["allowedSkills"] == []
        conn.close()

    def test_h1d_frozen_run_cache_ignores_second_workspace_path(self, monkeypatch):
        _load_real_g1_tool_policy(monkeypatch)

        def _wire(skill_name):
            return {
                "catalog_version": f"h1d-{skill_name}",
                "mcp_servers": [{
                    "name": "fs",
                    "enabled": True,
                    "tools": [{"name": "read_file", "description": "Read", "read_only": True}],
                }],
                "skills": [{"name": skill_name, "description": skill_name, "source": ""}],
            }

        class _Provider:
            def __init__(self):
                self.calls = []

            def get_for_workspace(self, workspace_path):
                self.calls.append(("workspace", workspace_path))
                if workspace_path == "D:/ws/A":
                    return _wire("review")
                if workspace_path == "D:/ws/B":
                    return _wire("deploy")
                return _wire("other")

        conn = self._make_payload_db()
        snapshot = {
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review", "deploy"],
        }
        conn.execute(
            "INSERT INTO cat_runs VALUES ('run-frozen', 'cat-alpha', ?)",
            (json.dumps(snapshot),),
        )
        self._insert_binding(
            conn,
            policy={
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review", "deploy"],
            },
        )
        provider = _Provider()
        executor = self._make_executor([], provider=provider)
        first = executor._resolve_payload_tool_policy(
            conn, "cat-alpha", "run-frozen", workspace_path="D:/ws/A"
        )
        second = executor._resolve_payload_tool_policy(
            conn, "cat-alpha", "run-frozen", workspace_path="D:/ws/B"
        )
        assert first == second == (
            [{"server": "fs", "tool": "read_file", "readOnly": True}],
            ["review"],
        )
        assert provider.calls == [("workspace", "D:/ws/A")]
        conn.close()

    def test_h1d_provider_ttl_expiry_isolation_and_cache_capacity(self, monkeypatch):
        _load_real_g1_tool_policy(monkeypatch)
        monkeypatch.setattr(host._HostToolCatalogProvider, "MAX_CACHE_KEYS", 2)

        def _wire_for(ws):
            skill = {"D:/ws/A": "review", "D:/ws/B": "deploy"}.get(ws or "")
            return {
                "tools": [{
                    "server_name": "fs",
                    "tool_name": "read_file",
                    "description": "Read file",
                    "read_only": True,
                }],
                "skills": [{"name": skill, "description": skill}] if skill else [],
            }

        class _Client:
            def __init__(self):
                self.calls = []

            def post(self, url, headers=None, json=None, timeout=None):  # noqa: A002
                self.calls.append(json)
                return _G1JsonResponse(200, _wire_for((json or {}).get("workspacePath")))

            def close(self):
                pass

        clock = [1000.0]
        monkeypatch.setattr(host.time, "monotonic", lambda: clock[0])
        client = _Client()
        provider = host._HostToolCatalogProvider(
            catalog_url="http://127.0.0.1:19999/internal/cats/tool-catalog",
            token="tok",
            ttl_s=10,
            client_factory=lambda: client,
        )
        wire_a = provider.get_for_workspace("D:/ws/A")
        wire_b = provider.get_for_workspace(" D:/ws/B ")
        assert client.calls == [
            {"workspacePath": "D:/ws/A"},
            {"workspacePath": "D:/ws/B"},
        ]
        assert [s["name"] for s in wire_a["skills"]] == ["review"]
        assert [s["name"] for s in wire_b["skills"]] == ["deploy"]
        assert provider.get_for_workspace("D:/ws/A") == wire_a
        assert len(client.calls) == 2
        assert len(provider._cache) == 2

        clock[0] = 1011.0
        assert provider.get_for_workspace(" D:/ws/A ") == wire_a
        assert len(client.calls) == 3
        assert client.calls[-1] == {"workspacePath": "D:/ws/A"}
        assert len(provider._cache) == 1  # expired B pruned during A refresh
        assert provider.get_for_workspace("D:/ws/B") == wire_b
        assert len(client.calls) == 4
        assert client.calls[-1] == {"workspacePath": "D:/ws/B"}
        assert len(provider._cache) == 2

        # Capacity 2: inserting C/D evicts the oldest entries (A/B).
        provider.get_for_workspace("D:/ws/C")
        provider.get_for_workspace("D:/ws/D")
        assert len(client.calls) == 6
        assert list(provider._cache.keys()) == [
            ("workspace", "D:/ws/C"),
            ("workspace", "D:/ws/D"),
        ]
        provider.get_for_workspace("D:/ws/A")
        assert len(client.calls) == 7

    def test_h1d_object_provider_is_validated_and_never_trusted(self, monkeypatch):
        tp = _load_real_g1_tool_policy(monkeypatch)

        class _ObjectProvider:
            def __init__(self, raw):
                self.raw = raw

            def get_for_workspace(self, workspace_path):
                return self.raw

        malformed = (
            SimpleNamespace(servers=123, skills=None),
            SimpleNamespace(servers=[SimpleNamespace(name="fs", enabled=True, tools=123)], skills=[]),
            SimpleNamespace(servers=[], skills=None),
            SimpleNamespace(
                servers=[SimpleNamespace(name="fs", enabled=True, tools=[])],
                skills=[SimpleNamespace(name="review", description=123, source="")],
            ),
            SimpleNamespace(
                servers=[SimpleNamespace(
                    name="fs",
                    enabled=True,
                    tools=[SimpleNamespace(name="read_file", description="Read", read_only="yes")],
                )],
                skills=[],
            ),
        )
        for raw in malformed:
            executor = self._make_executor([], provider=_ObjectProvider(raw))
            assert executor._resolve_payload_catalog("D:/ws/A") is None

        valid = SimpleNamespace(
            catalog_version="obj-v1",
            servers=(SimpleNamespace(
                name="fs",
                enabled=True,
                tools=(SimpleNamespace(name="read_file", description="Read", read_only=True),),
            ),),
            skills=(SimpleNamespace(name="review", description="Review", source=""),),
        )
        executor = self._make_executor([], provider=_ObjectProvider(valid))
        catalog = executor._resolve_payload_catalog("D:/ws/A")
        assert catalog is not None
        assert catalog.servers[0].tools[0].read_only is True
        assert [skill.name for skill in catalog.skills] == ["review"]

        upstream_catalog = tp.normalize_catalog({
            "catalog_version": "upstream-v1",
            "mcp_servers": [{
                "name": "fs",
                "enabled": True,
                "tools": [{"name": "read_file", "description": "Read", "read_only": True}],
            }],
            "skills": [{"name": "review", "description": "Review", "source": ""}],
        })
        upstream_executor = self._make_executor([], provider=_ObjectProvider(upstream_catalog))
        normalized_upstream = upstream_executor._resolve_payload_catalog("D:/ws/A")
        assert normalized_upstream is not None
        assert normalized_upstream.servers[0].tools[0].read_only is True
        assert [skill.name for skill in normalized_upstream.skills] == ["review"]

        # Malformed object through the full executor must fail closed, not 500.
        conn = self._make_payload_db()
        snapshot = {
            "allowed_mcp_servers": ["fs"],
            "allowed_mcp_tools": ["fs:read_file"],
            "allowed_skills": ["review"],
        }
        conn.execute(
            "INSERT INTO cat_runs VALUES ('run-obj-bad', 'cat-alpha', ?)",
            (json.dumps(snapshot),),
        )
        self._insert_binding(
            conn,
            policy={
                "allowed_mcp_servers": ["fs"],
                "allowed_mcp_tools": ["fs:read_file"],
                "allowed_skills": ["review"],
            },
        )
        payloads = []
        bad_executor = self._make_executor(
            payloads,
            provider=_ObjectProvider(SimpleNamespace(servers=123, skills=None)),
        )
        bad_executor(self._run_ctx(conn, run_id="run-obj-bad"), self._turn())
        assert payloads[0]["allowedMcpTools"] == [
            {"server": "fs", "tool": "read_file", "readOnly": False}
        ]
        assert payloads[0]["allowedSkills"] == []
        conn.close()


# --------------------------------------------------------------------------- #
# Batch J2E / F06: shared TS <-> Python Feishu whitelist/config fixtures.
# --------------------------------------------------------------------------- #
_FEISHU_POLICY_FIXTURES_PATH = (
    Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "feishuPolicyCases.json"
)


def _feishu_policy_fixtures():
    return json.loads(_FEISHU_POLICY_FIXTURES_PATH.read_text(encoding="utf-8"))


def _generated_members(spec):
    return [
        {"kind": spec["kind"], "id": f"{spec['idPrefix']}{i}"}
        for i in range(int(spec["count"]))
    ]


def test_f06_feishu_region_appid_and_allow_members_shared_fixtures():
    fixtures = _feishu_policy_fixtures()
    for case in fixtures["regions"]:
        assert host._normalize_feishu_region(case["input"]) == case["expect"], case["name"]
    for case in fixtures["appIds"]:
        assert host._is_valid_feishu_app_id(case["input"]) is case["valid"], case["name"]
    for case in fixtures["allowMembers"]:
        members, _repaired, error = host._canonicalize_allow_members(
            case["input"], repair_invalid=False
        )
        assert (members is not None) is case["strictOk"], case["name"]
        assert members == case["strictMembers"], case["name"]
        assert (error is None) is case["strictOk"], case["name"]

        runtime_members, runtime_repaired, runtime_error = host._canonicalize_allow_members(
            case["input"], repair_invalid=True
        )
        assert (runtime_members is not None) is case["runtimeOk"], case["name"]
        assert runtime_members == case["runtimeMembers"], case["name"]
        assert runtime_repaired is case["runtimeRepaired"], case["name"]
        assert (runtime_error is None) is case["runtimeOk"], case["name"]

    limit = fixtures["limitMembers"]
    at_limit = _generated_members(
        {
            "kind": limit["kind"],
            "idPrefix": limit["idPrefix"],
            "count": limit["atLimitCount"],
        }
    )
    at_members, _repaired, at_error = host._canonicalize_allow_members(
        at_limit, repair_invalid=True
    )
    assert at_error is None and at_members is not None
    assert len(at_members) == limit["atLimitCount"]

    over_limit = _generated_members(
        {
            "kind": limit["kind"],
            "idPrefix": limit["idPrefix"],
            "count": limit["overLimitCount"],
        }
    )
    for repair in (False, True):
        over_members, _over_repaired, over_error = host._canonicalize_allow_members(
            over_limit, repair_invalid=repair
        )
        assert over_members is None
        assert over_error is not None and "200" in over_error


def test_f06_feishu_whitelist_and_mentions_shared_fixtures():
    fixtures = _feishu_policy_fixtures()
    for case in fixtures["whitelist"]:
        config = dict(case["config"])
        generated = config.pop("allow_members_generated", None)
        if generated:
            config["allow_members"] = _generated_members(generated)
        assert host._feishu_whitelist_allows(config, case["sender"], case["chat"]) is case["allowed"], case["name"]

    for case in fixtures["mentions"]:
        assert host._feishu_normalize_mentions(case["input"]) == case["expect"], case["name"]

    limit = fixtures["mentionsLimit"]
    raw = [
        {"key": f"@_user_{i}", "name": f"User {i}", "id": {"open_id": f"ou_{i}"}}
        for i in range(int(limit["rawCount"]))
    ]
    normalized = host._feishu_normalize_mentions(raw)
    assert len(normalized) == limit["expectedCount"]
    assert normalized[0]["open_id"] == "ou_0"
    assert normalized[-1]["open_id"] == "ou_49"

    bounds = fixtures["mentionsBounds"]
    bounded = host._feishu_normalize_mentions(
        [
            {
                "key": " " + "k" * (bounds["keyLimit"] + 20) + " ",
                "name": " " + "n" * (bounds["nameLimit"] + 20) + " ",
                "id": {"open_id": " " + "o" * (bounds["openIdLimit"] + 20) + " "},
            }
        ]
    )[0]
    assert len(bounded["key"]) == bounds["keyLimit"]
    assert len(bounded["name"]) == bounds["nameLimit"]
    assert len(bounded["open_id"]) == bounds["openIdLimit"]


def test_f06_feishu_connector_save_canonicalizes_and_rejects_bad_allow_members(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
    client = TestClient(wrapped, raise_server_exceptions=False)
    try:
        created = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_type": "feishu",
                "config": {
                    "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                    "verification_token": "verify-secret",
                    "region": "  LaRk  ",
                    "owner_open_id": "  ou_owner  ",
                    "allow_members": [
                        {"kind": " Person ", "id": " ou_guest ", "name": " Guest "},
                        {"kind": "person", "id": "ou_guest", "name": "Duplicate"},
                        {"kind": "GROUP", "id": " oc_team ", "name": " Team "},
                    ],
                },
            },
        )
        assert created.status_code == 200, created.text
        config = created.json()["connector"]["config"]
        assert config["region"] == "lark"
        assert config["owner_open_id"] == "ou_owner"
        assert config["allow_members"] == [
            {"kind": "person", "id": "ou_guest", "name": "Guest"},
            {"kind": "group", "id": "oc_team", "name": "Team"},
        ]

        blank_region = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_type": "feishu",
                "config": {
                    "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                    "verification_token": "verify-secret-2",
                    "region": "   ",
                },
            },
        )
        assert blank_region.status_code == 200, blank_region.text
        assert blank_region.json()["connector"]["config"]["region"] == "feishu"

        for label, bad_members in (
            (
                "mixed-invalid",
                [{"kind": "person", "id": "ou_guest"}, {"kind": "robot", "id": "x"}],
            ),
            ("non-array", {"kind": "person", "id": "ou_guest"}),
            (
                "over-limit",
                [{"kind": "person", "id": f"ou_limit_{i}"} for i in range(201)],
            ),
        ):
            rejected = client.post(
                "/api/cats/cat-alpha/connectors",
                headers=_O2_HEADERS,
                json={
                    "connector_type": "feishu",
                    "config": {
                        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890",
                        "verification_token": "verify-secret",
                        "allow_members": bad_members,
                    },
                },
            )
            assert rejected.status_code == 400, f"{label}: {rejected.text}"
            assert rejected.json()["error"]["code"] == "invalid_connector_config", label
    finally:
        conn.close()


def test_f06_feishu_legacy_dirty_config_consistent_on_ws_and_http_routes(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    wrapped, _app, conn, _calls, _data = _install_o2_app(monkeypatch, tmp_path)
    client = TestClient(wrapped, raise_server_exceptions=False)
    internal_headers = {**_O2_HEADERS, "X-Cats-Internal-Feishu-Ws": "1"}
    ws_url = "/api/cats/cat-alpha/connectors/feishu/ws-event"
    http_url = "/api/cats/cat-alpha/connectors/feishu/events"

    def set_stored_allow_members(connector_id, value):
        row = conn.execute(
            "SELECT external_id FROM items WHERE item_uid = ?", (connector_id,)
        ).fetchone()
        meta = json.loads(row["external_id"])
        meta["config"]["allow_members"] = value
        conn.execute(
            "UPDATE items SET external_id = ? WHERE item_uid = ?",
            (json.dumps(meta, ensure_ascii=False), connector_id),
        )
        conn.commit()

    def ws_event(connector_id, message_id, sender):
        return client.post(
            ws_url,
            headers=internal_headers,
            json={
                "connector_id": connector_id,
                "event_id": f"evt-{message_id}",
                "message_id": message_id,
                "sender_open_id": sender,
                "chat_id": "oc_chat_1",
                "content": "hello",
            },
        )

    def http_event(event_id, sender):
        return client.post(
            http_url,
            json={
                "schema": "2.0",
                "header": {
                    "event_id": event_id,
                    "event_type": "im.message.receive_v1",
                    "token": "verify-secret",
                },
                "event": {
                    "sender": {"sender_id": {"open_id": sender}},
                    "message": {"chat_id": "oc_chat_1", "content": "hello"},
                },
            },
        )

    try:
        created = client.post(
            "/api/cats/cat-alpha/connectors",
            headers=_O2_HEADERS,
            json={
                "connector_type": "feishu",
                "config": {
                    "app_id": "cli_0123456789abcdef",
                    "app_secret": "secret-value-9876",
                    "verification_token": "verify-secret",
                    "owner_open_id": "ou_owner",
                    "allow_members": [{"kind": "person", "id": "ou_guest"}],
                    "bot_open_id": "ou_bot",
                    "region": "feishu",
                },
            },
        )
        assert created.status_code == 200, created.text
        connector_id = created.json()["connector"]["connector_id"]

        # Legacy mixed dirty list: both WS and HTTP admit the repaired valid member.
        set_stored_allow_members(
            connector_id,
            [{"kind": "person", "id": "ou_guest"}, {"kind": "robot", "id": "x"}],
        )
        listed = client.get("/api/cats/feishu-ws/configs", headers=internal_headers)
        assert listed.status_code == 200, listed.text
        assert listed.json()["count"] == 1
        assert listed.json()["connectors"][0]["allow_members"] == [
            {"kind": "person", "id": "ou_guest"}
        ]
        assert ws_event(connector_id, "msg-f06-guest", "ou_guest").json()["status"] == "queued"
        assert ws_event(connector_id, "msg-f06-owner", "ou_owner").json()["status"] == "queued"
        assert ws_event(connector_id, "msg-f06-deny", "ou_stranger").status_code == 403
        assert http_event("evt-f06-guest", "ou_guest").json()["status"] == "queued"
        assert http_event("evt-f06-stranger", "ou_stranger").status_code == 403

        # The next unrelated save persists the canonicalized whitelist (migration).
        migrated = client.patch(
            f"/api/cats/cat-alpha/connectors/{connector_id}",
            headers=_O2_HEADERS,
            json={"label": "Migrated Feishu"},
        )
        assert migrated.status_code == 200, migrated.text
        assert migrated.json()["connector"]["config"]["allow_members"] == [
            {"kind": "person", "id": "ou_guest"}
        ]

        # Un-cleanable non-array: WS connector is not started and HTTP fails closed.
        set_stored_allow_members(connector_id, {"kind": "person", "id": "ou_guest"})
        listed_bad = client.get("/api/cats/feishu-ws/configs", headers=internal_headers)
        assert listed_bad.status_code == 200
        assert listed_bad.json()["count"] == 0
        denied_ws = ws_event(connector_id, "msg-f06-bad-shape", "ou_guest")
        assert denied_ws.status_code == 403
        assert denied_ws.json()["error"]["code"] == "sender_not_whitelisted"
        denied_http = http_event("evt-f06-bad-shape", "ou_guest")
        assert denied_http.status_code == 403
        assert denied_http.json()["error"]["code"] == "sender_not_whitelisted"

        # Un-cleanable >200 valid entries: same fail-closed outcome on both entry points.
        set_stored_allow_members(
            connector_id,
            [{"kind": "person", "id": f"ou_limit_{i}"} for i in range(201)],
        )
        listed_over = client.get("/api/cats/feishu-ws/configs", headers=internal_headers)
        assert listed_over.status_code == 200
        assert listed_over.json()["count"] == 0
        assert ws_event(connector_id, "msg-f06-over", "ou_limit_0").status_code == 403
        assert http_event("evt-f06-over", "ou_limit_0").status_code == 403
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# Batch J2K / F05: cats_host text redaction delegates to canonical + fixtures.
# --------------------------------------------------------------------------- #
_SECRET_REDACTION_FIXTURES_PATH = (
    Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "secretRedactionCases.json"
)


def _secret_redaction_fixtures():
    return json.loads(_SECRET_REDACTION_FIXTURES_PATH.read_text(encoding="utf-8"))


def test_f05_cats_host_redact_matches_shared_secret_fixtures():
    for case in _secret_redaction_fixtures():
        output = host._redact(case["input"])
        for secret in case["mustRedact"]:
            assert secret not in output, f"{case['id']}: leaked {secret!r} in {output!r}"
        for kept in case["mustKeep"]:
            assert kept in output, f"{case['id']}: lost {kept!r} in {output!r}"
        if case["mustRedact"]:
            assert "[redacted]" in output, f"{case['id']}: missing cats_host placeholder"
        else:
            assert output == case["input"], f"{case['id']}: ordinary text changed"
        assert host._redact(output) == output, f"{case['id']}: _redact not idempotent"


def test_f05_cats_host_old_pattern_coverage_and_authorization_shape():
    # Existing TestRedact samples remain covered.
    assert "sk-super-secret" not in host._redact(
        "upstream said sk-super-secret-key-0123456789 nope"
    )
    assert host._redact("x-api-key: topsecretvalue") == "x-api-key: [redacted]"
    assert host._redact("provider HTTP 500: upstream unavailable") == (
        "provider HTTP 500: upstream unavailable"
    )
    assert host._redact("") == ""
    assert host._redact(None) == ""  # type: ignore[arg-type]

    # Old cats_host consumed the Authorization scheme; keep that shape while
    # standalone Bearer retains the canonical "Bearer " prefix.
    assert host._redact("Authorization: Bearer abcdefgh12345678") == (
        "Authorization: [redacted]"
    )
    assert host._redact("Bearer abcdefgh12345678") == "Bearer [redacted]"

    for sample, leaked in (
        ("x-cats-csrf: csrf-secret-1", "csrf-secret-1"),
        ("x-csrf-token: csrf-secret-2", "csrf-secret-2"),
        ("x_csrf_token: csrf-secret-3", "csrf-secret-3"),
        ("verification_token: verify-secret-4", "verify-secret-4"),
        ("id_token_value: id-secret-5", "id-secret-5"),
        ("app_secret_key=app-secret-6", "app-secret-6"),
        ("clientSecretKey=client-secret-7", "client-secret-7"),
        ("signing_key=sign-secret-8", "sign-secret-8"),
        ("encryptionKey=encrypt-secret-9", "encrypt-secret-9"),
        ("privateKeyPem=pem-secret-10", "pem-secret-10"),
        ("secretKeyValue=secret-secret-11", "secret-secret-11"),
        ("api_key_header=api-header-12", "api-header-12"),
        ("webhook_url=https://hooks.example.com/secret-13", "secret-13"),
        ("Set-Cookie: sid=cookie-secret-14", "cookie-secret-14"),
        ("x_api_key: api-underscore-15", "api-underscore-15"),
        ("xapikey=api-compact-16", "api-compact-16"),
    ):
        redacted = host._redact(sample)
        assert leaked not in redacted, f"{sample!r} leaked {leaked!r}: {redacted!r}"
        assert "[redacted]" in redacted


def test_f05_cats_host_redact_text_literals_and_canonical_patterns():
    # Explicit literal secrets remain the primary contract: filter empty/non-str,
    # longest first, fixed <redacted> placeholder (not [redacted]).
    out = host._redact_text(
        "token alpha and alphabet and beta",
        "alpha",
        "alphabet",
        "",
        None,
        123,
    )
    assert out == "token <redacted> and <redacted> and beta"
    assert "[redacted]" not in out
    assert host._redact_text("", "alpha") == ""
    assert host._redact_text(None, "alpha") == ""  # type: ignore[arg-type]

    # J2K decision: _redact_text now also runs canonical pattern rules with the
    # same <redacted> placeholder, closing leaks when callers forget a secret.
    patterned = host._redact_text(
        "Authorization: Bearer abcdefgh12345678 sk-1234567890abcdef",
        "literal-not-present",
    )
    assert patterned == "Authorization: <redacted> <redacted>"
    assert host._redact_text(patterned, "literal-not-present") == patterned

    # Duplicate literal values and overlapping prefixes stay deterministic.
    assert host._redact_text("a secret-value b secret-value", "secret-value", "secret-value") == (
        "a <redacted> b <redacted>"
    )

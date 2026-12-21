"""F09: Cats sidecar context_window parsing parity with Native Science TS."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
HOST_PATH = REPO_ROOT / "sidecar" / "cats_host.py"
FIXTURE_PATH = REPO_ROOT / "tests" / "fixtures" / "contextWindowCases.json"


def _load_host():
    spec = importlib.util.spec_from_file_location("cats_host_context_window_under_test", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def _write_config(tmp_path: Path, payload) -> Path:
    path = tmp_path / "agent-config.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_fixture_set_covers_required_shapes():
    ids = [entry["id"] for entry in FIXTURE["cases"]]
    assert len(ids) >= 15
    assert len(set(ids)) == len(ids)


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["id"])
def test_context_window_parity_with_ts_fixture(case):
    model = case["input"]["model"]
    provider_config = case["input"]["providerConfig"]

    assert host._parse_context_window_tag(model.get("tags")) == case["expectedTagParse"]
    assert host._context_window(model, provider_config) == case["expectedContextWindow"]


def test_build_model_catalog_uses_parsed_tags_and_priority(tmp_path):
    payload = {
        "contextWindowTokens": 96000,
        "providers": [
            {
                "id": "deepseek",
                "name": "DeepSeek",
                "enabled": True,
                "baseURL": "https://api.deepseek.com",
                "apiKey": "sk-test",
                "apiFormat": "chat_completions",
                "models": [
                    {"id": "model-8k", "name": "Model 8K", "enabled": True, "tags": ["8K"]},
                    {"id": "model-200k", "name": "Model 200K", "enabled": True, "tags": ["200K"]},
                    {
                        "id": "model-explicit",
                        "name": "Model Explicit",
                        "enabled": True,
                        "contextWindowTokens": 64000,
                        "tags": ["1M"],
                    },
                    {"id": "model-1m", "name": "Model 1M", "enabled": True, "tags": [" 1m "]},
                    {"id": "model-1.5m", "name": "Model 1.5M", "enabled": True, "tags": ["1.5M"]},
                    {"id": "model-invalid", "name": "Model Invalid", "enabled": True, "tags": ["Fast", "999X"]},
                    {"id": "model-no-tags", "name": "Model No Tags", "enabled": True},
                ],
            }
        ],
    }
    catalog = host.build_model_catalog(_write_config(tmp_path, payload))
    by_id = {item["model"]: item for item in catalog["models"]}

    assert by_id["model-8k"]["context_window"] == 8000
    assert by_id["model-200k"]["context_window"] == 200000
    assert by_id["model-explicit"]["context_window"] == 64000
    assert by_id["model-1m"]["context_window"] == 1000000
    assert by_id["model-1.5m"]["context_window"] == 1500000
    assert by_id["model-invalid"]["context_window"] == 96000
    assert by_id["model-no-tags"]["context_window"] == 96000
    assert all(isinstance(item["context_window"], int) for item in by_id.values())


def test_build_model_catalog_defaults_to_128000_without_provider_level_window(tmp_path):
    payload = {
        "providers": [
            {
                "id": "deepseek",
                "name": "DeepSeek",
                "enabled": True,
                "baseURL": "https://api.deepseek.com",
                "apiKey": "sk-test",
                "apiFormat": "chat_completions",
                "models": [
                    {"id": "model-default", "name": "Default", "enabled": True, "tags": ["High"]},
                    {"id": "model-8k", "name": "8K", "enabled": True, "tags": ["8K"]},
                    {"id": "model-200k", "name": "200K", "enabled": True, "tags": ["200K"]},
                ],
            }
        ]
    }
    catalog = host.build_model_catalog(_write_config(tmp_path, payload))
    by_id = {item["model"]: item for item in catalog["models"]}
    assert by_id["model-default"]["context_window"] == 128000
    assert by_id["model-8k"]["context_window"] == 8000
    assert by_id["model-200k"]["context_window"] == 200000
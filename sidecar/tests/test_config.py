from __future__ import annotations

import json

import pytest

from nexus_browser_service.config import DEFAULT_MODEL, ModelConfigError, load_model_config


def test_default_model_is_v4_pro_even_if_config_says_flash(tmp_path) -> None:
    config = tmp_path / "agent-config.json"
    config.write_text(
        json.dumps(
            {
                "apiKey": "secret-key-value",
                "baseURL": "https://api.deepseek.com/v1",
                "model": "deepseek-flash",
                "temperature": 0.3,
            }
        ),
        encoding="utf-8",
    )

    loaded = load_model_config(config)
    assert loaded.model == DEFAULT_MODEL == "deepseek-v4-pro"
    assert loaded.base_url == "https://api.deepseek.com/v1"
    assert "secret-key-value" not in repr(loaded)


def test_model_override(tmp_path) -> None:
    config = tmp_path / "agent-config.json"
    config.write_text(json.dumps({"apiKey": "k-123456", "baseURL": "https://x/v1"}), encoding="utf-8")
    assert load_model_config(config, model_override="deepseek-flash").model == "deepseek-flash"


def test_missing_key_is_a_typed_error(tmp_path) -> None:
    config = tmp_path / "agent-config.json"
    config.write_text(json.dumps({"baseURL": "https://x/v1"}), encoding="utf-8")
    with pytest.raises(ModelConfigError) as error:
        load_model_config(config)
    assert error.value.code == "MODEL_CONFIG_MISSING"

"""Model configuration loading. The API key never leaves this module's repr."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_MODEL = "deepseek-v4-pro"


class ModelConfigError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class ModelConfig:
    model: str
    base_url: str
    api_key: str = field(repr=False)
    temperature: float = 0.2


def config_path() -> Path:
    appdata = os.environ.get("APPDATA")
    if appdata:
        return Path(appdata) / "nexus-agent" / "agent-config.json"
    return Path.home() / ".nexus-agent" / "agent-config.json"


def load_model_config(path: Path | None = None, model_override: str | None = None) -> ModelConfig:
    """Load provider config.

    The model defaults to ``deepseek-v4-pro`` regardless of the desktop app's
    currently selected model: Phase A showed ``deepseek-flash`` rejects
    browser-use's tool_choice in thinking mode. Callers may override explicitly.
    """

    config_file = path or config_path()
    if not config_file.exists():
        raise ModelConfigError("MODEL_CONFIG_MISSING", f"model config not found: {config_file}")

    try:
        raw = json.loads(config_file.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ModelConfigError("MODEL_CONFIG_INVALID", f"model config is not valid JSON: {error}") from error

    if not isinstance(raw, dict):
        raise ModelConfigError("MODEL_CONFIG_INVALID", "model config must be a JSON object")

    api_key = str(raw.get("apiKey") or "").strip()
    if not api_key:
        raise ModelConfigError("MODEL_CONFIG_MISSING", "model config has no apiKey")

    base_url = str(raw.get("baseURL") or "https://api.deepseek.com/v1").strip()
    model = (model_override or DEFAULT_MODEL).strip() or DEFAULT_MODEL

    try:
        temperature = float(raw.get("temperature", 0.2))
    except (TypeError, ValueError):
        temperature = 0.2

    return ModelConfig(
        model=model,
        base_url=base_url,
        api_key=api_key,
        temperature=temperature,
    )

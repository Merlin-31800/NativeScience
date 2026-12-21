"""JSON-RPC 2.0 constants, errors, and version helpers."""

from __future__ import annotations

import importlib.metadata
from enum import IntEnum
from typing import Any

JSONRPC_VERSION = "2.0"
PROTOCOL_VERSION = 1


class ErrorCode(IntEnum):
    PARSE_ERROR = -32700
    INVALID_REQUEST = -32600
    METHOD_NOT_FOUND = -32601
    INVALID_PARAMS = -32602
    INTERNAL_ERROR = -32603

    PROTOCOL_VERSION_MISMATCH = 1001
    BROWSER_USE_VERSION_MISMATCH = 1002
    NOT_INITIALIZED = 1003
    RUN_ALREADY_ACTIVE = 1004
    CDP_URL_REQUIRED = 1005
    MODEL_CONFIG_MISSING = 1006
    RUN_NOT_FOUND = 1007
    CANCEL_TIMEOUT = 1008


class RpcError(Exception):
    def __init__(self, code: ErrorCode, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


def ok_response(request_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": JSONRPC_VERSION, "id": request_id, "result": result}


def error_response(request_id: Any, code: ErrorCode, message: str, data: Any = None) -> dict[str, Any]:
    error: dict[str, Any] = {"code": int(code), "message": message}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": JSONRPC_VERSION, "id": request_id, "error": error}


def notification(method: str, params: Any) -> dict[str, Any]:
    return {"jsonrpc": JSONRPC_VERSION, "method": method, "params": params}


def browser_use_version() -> str:
    try:
        return importlib.metadata.version("browser-use")
    except importlib.metadata.PackageNotFoundError:
        return "unknown"

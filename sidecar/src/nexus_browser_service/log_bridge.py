"""Bridge browser-use logging into sidecar events, with redaction."""

from __future__ import annotations

import logging
from collections.abc import Callable

from .redaction import redact

EventSink = Callable[[str, str], None]


class RedactingHandler(logging.Handler):
    """Forward one log record as (level, redacted message)."""

    def __init__(self, sink: EventSink, secrets: tuple[str, ...] = ()) -> None:
        super().__init__(level=logging.INFO)
        self._sink = sink
        self._secrets = secrets

    def emit(self, record: logging.LogRecord) -> None:
        try:
            message = record.getMessage()
        except Exception:  # noqa: BLE001 - a broken record must not kill the run
            message = str(record.msg)
        self._sink(record.levelname.lower(), redact(message, self._secrets))


class LogBridge:
    """Attach/detach a redacting handler on the browser-use logger."""

    def __init__(self, logger_name: str = "browser_use") -> None:
        self._logger = logging.getLogger(logger_name)
        self._handler: RedactingHandler | None = None

    def attach(self, sink: EventSink, secrets: tuple[str, ...] = ()) -> None:
        self.detach()
        self._handler = RedactingHandler(sink, secrets)
        self._logger.addHandler(self._handler)
        self._logger.setLevel(logging.INFO)

    def detach(self) -> None:
        if self._handler is not None:
            self._logger.removeHandler(self._handler)
            self._handler = None

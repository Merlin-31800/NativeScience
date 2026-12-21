from __future__ import annotations

from nexus_browser_service.contracts import BrowserResult, EvidenceItem
from nexus_browser_service.runner import to_result


class FakeHistory:
    def __init__(self, structured=None, final: str = "answer", done: bool = True) -> None:
        self.structured_output = structured
        self._final = final
        self._done = done

    def final_result(self) -> str:
        return self._final

    def is_done(self) -> bool:
        return self._done


def test_plain_result_is_partial_not_completed() -> None:
    result = to_result(FakeHistory())
    assert result.status == "partial"
    assert result.summary == "answer"
    assert result.unverified == ["structured result not produced"]


def test_structured_completed_with_evidence_is_kept() -> None:
    structured = BrowserResult(
        status="completed",
        summary="ok",
        evidence=[EvidenceItem(url="https://example.com/")],
    )
    result = to_result(FakeHistory(structured=structured))
    assert result is structured
    assert result.status == "completed"


def test_structured_completed_without_evidence_falls_back_to_partial() -> None:
    result = to_result(FakeHistory(structured={"status": "completed", "summary": "no evidence"}))
    assert result.status == "partial"
    assert result.unverified == ["structured result not produced"]


def test_not_done_becomes_failed() -> None:
    result = to_result(FakeHistory(done=False))
    assert result.status == "failed"

from __future__ import annotations

import pytest
from pydantic import ValidationError

from nexus_browser_service.contracts import (
    ActionPlan,
    BrowserResult,
    EvidenceItem,
    PlannedAction,
)


def test_completed_requires_evidence() -> None:
    with pytest.raises(ValidationError, match="completed requires at least one evidence item"):
        BrowserResult(status="completed", summary="no evidence")


def test_completed_with_evidence_is_accepted() -> None:
    result = BrowserResult(
        status="completed",
        summary="ok",
        evidence=[EvidenceItem(url="https://example.com/")],
    )
    assert result.status == "completed"
    assert result.evidence[0].url == "https://example.com/"


def test_partial_without_evidence_is_allowed() -> None:
    result = BrowserResult(status="partial", summary="partial", unverified=["not verified"])
    assert result.evidence == []
    assert result.unverified == ["not verified"]


def test_action_plan_roundtrip() -> None:
    plan = ActionPlan(
        steps=[
            PlannedAction(
                action="type",
                target={"role": "textbox", "name": "email"},
                value="user@example.com",
            )
        ],
        submit=PlannedAction(action="submit", target={"role": "button", "name": "提交"}),
        expected_effect="创建账号",
    )
    restored = ActionPlan.model_validate(plan.model_dump(mode="json"))
    assert restored.steps[0].action == "type"
    assert restored.submit is not None
    assert restored.submit.action == "submit"

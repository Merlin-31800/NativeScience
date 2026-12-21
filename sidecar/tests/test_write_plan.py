from __future__ import annotations

from nexus_browser_service.contracts import ActionPlan, PlannedAction
from nexus_browser_service.runner import to_write_result


class FakeHistory:
    def __init__(self, structured=None, final: str = "answer") -> None:
        self.structured_output = structured
        self._final = final

    def final_result(self) -> str:
        return self._final


def test_write_plan_is_data_only_not_completed() -> None:
    plan = ActionPlan(
        steps=[
            PlannedAction(
                action="type",
                target={"selector": "#email"},
                value="user@example.com",
                description="fill email",
            )
        ],
        submit=PlannedAction(action="submit", target={"selector": "#submit"}),
        expected_effect="account created",
    )
    result = to_write_result(FakeHistory(structured=plan))
    assert result.status == "partial"
    assert result.data["submit"]["action"] == "submit"
    assert result.unverified == ["plan not executed"]


def test_write_without_plan_fails() -> None:
    result = to_write_result(FakeHistory())
    assert result.status == "failed"
    assert result.unverified == ["action plan not produced"]

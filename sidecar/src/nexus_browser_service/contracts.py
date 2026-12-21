"""Pydantic contracts shared by the sidecar and Nexus."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

BrowserStatus = Literal["completed", "partial", "blocked", "failed", "cancelled"]
ActionKind = Literal["click", "type", "select", "scroll", "submit", "upload"]


class EvidenceItem(BaseModel):
    """One verifiable fact backing a result."""

    url: str = Field(min_length=1)
    quote: str | None = None
    screenshot_ref: str | None = None


class BrowserResult(BaseModel):
    """Terminal result of one browser task.

    A task may only be ``completed`` when it carries at least one evidence item;
    callers must not turn a model's self-report into success without evidence.
    """

    status: BrowserStatus
    summary: str = ""
    data: dict[str, Any] | list[Any] | None = None
    evidence: list[EvidenceItem] = Field(default_factory=list)
    unverified: list[str] = Field(default_factory=list)
    blocked_reason: str | None = None

    @model_validator(mode="after")
    def _completed_requires_evidence(self) -> "BrowserResult":
        if self.status == "completed" and not self.evidence:
            raise ValueError("status=completed requires at least one evidence item")
        return self


class PlannedAction(BaseModel):
    """One action in a write-mode plan; Nexus executes it after approval."""

    action: ActionKind
    target: dict[str, Any] = Field(default_factory=dict)
    value: str | None = None
    description: str = ""


class ActionPlan(BaseModel):
    """Write-mode plan produced by browser-use, executed by Nexus."""

    steps: list[PlannedAction] = Field(default_factory=list)
    submit: PlannedAction | None = None
    expected_effect: str = ""
    warnings: list[str] = Field(default_factory=list)

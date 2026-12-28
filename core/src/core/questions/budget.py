"""Shared model-specific request budget checks."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

from starlette.concurrency import run_in_threadpool

from core.jobs.runner import PaidCallOutcomeUnknown
from core.providers.errors import ProviderCancelled, ProviderFailure
from core.providers.protocol import JSONSchema
from core.providers.service import ProviderService

BUDGET_SCHEMA_VERSION = 1
BUDGET_CALL_TYPES = frozenset(
    {"generation", "support_check", "summary", "format_repair", "citation_retry"}
)


class QuestionBudgetError(LookupError):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        report: BudgetReport | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.report = report


@dataclass(frozen=True, slots=True)
class BudgetReport:
    schema_version: int
    call_type: str
    model: str
    input_tokens: int
    output_allowance_tokens: int
    safety_margin_tokens: int
    model_limit_tokens: int
    total_tokens: int
    fits: bool
    error_code: str | None = None
    model_output_limit_tokens: int | None = None

    def payload(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "call_type": self.call_type,
            "model": self.model,
            "input_tokens": self.input_tokens,
            "output_allowance_tokens": self.output_allowance_tokens,
            "safety_margin_tokens": self.safety_margin_tokens,
            "model_limit_tokens": self.model_limit_tokens,
            "model_output_limit_tokens": self.model_output_limit_tokens,
            "total_tokens": self.total_tokens,
            "fits": self.fits,
            "error_code": self.error_code,
        }

    def require_fit(self) -> BudgetReport:
        if not self.fits:
            raise QuestionBudgetError(
                "budget_exceeded",
                "The complete model request does not fit the selected model.",
                report=self,
            )
        return self


class RequestBudget:
    """Check a complete model request against its selected model's limits."""

    def __init__(self, providers: ProviderService) -> None:
        self._providers = providers

    async def check(
        self,
        call_type: str,
        *,
        instructions: str,
        input_text: str,
        schema: JSONSchema | None = None,
        model: str | None = None,
        output_allowance_tokens: int | None = None,
        safety_margin_tokens: int | None = None,
    ) -> BudgetReport:
        if call_type not in BUDGET_CALL_TYPES:
            raise ValueError("unsupported model call type")
        if model is not None and (not isinstance(model, str) or not model.strip()):
            raise ValueError("Model must not be empty.")
        default_model, default_output, default_margin = self._providers.call_budget_defaults(
            call_type
        )
        selected_model = default_model if model is None else model.strip()
        output = default_output if output_allowance_tokens is None else output_allowance_tokens
        margin = default_margin if safety_margin_tokens is None else safety_margin_tokens
        if isinstance(output, bool) or not isinstance(output, int) or output < 1:
            raise ValueError("Output token allowance must be a positive integer.")
        if isinstance(margin, bool) or not isinstance(margin, int) or margin < 0:
            raise ValueError("Safety margin must be a non-negative integer.")
        limits = self._providers.model_token_limits(selected_model)
        if limits is None or limits.input_token_limit is None:
            # A provider that has not been configured may not have a model catalog yet.
            await run_in_threadpool(self._providers.require_call_configuration)
            raise QuestionBudgetError(
                "model_limit_unknown",
                "The selected model's context limit is unavailable. Rediscover provider models.",
            )
        try:
            input_tokens = await self._providers.count_input_tokens(
                instructions=instructions,
                input_text=input_text,
                schema=schema,
                model=selected_model,
            )
        except asyncio.CancelledError:
            raise
        except ProviderCancelled:
            raise asyncio.CancelledError from None
        except (ProviderFailure, PaidCallOutcomeUnknown) as error:
            raise QuestionBudgetError(
                "token_count_failed",
                "The provider could not count tokens for this request.",
            ) from error
        total = input_tokens + output + margin
        fits = total <= limits.input_token_limit and (
            limits.output_token_limit is None or output <= limits.output_token_limit
        )
        return BudgetReport(
            schema_version=BUDGET_SCHEMA_VERSION,
            call_type=call_type,
            model=selected_model,
            input_tokens=input_tokens,
            output_allowance_tokens=output,
            safety_margin_tokens=margin,
            model_limit_tokens=limits.input_token_limit,
            model_output_limit_tokens=limits.output_token_limit,
            total_tokens=total,
            fits=fits,
            error_code=None if fits else "budget_exceeded",
        )

    async def require_fit(
        self,
        call_type: str,
        *,
        instructions: str,
        input_text: str,
        schema: JSONSchema | None = None,
        model: str | None = None,
        output_allowance_tokens: int | None = None,
        safety_margin_tokens: int | None = None,
    ) -> BudgetReport:
        report = await self.check(
            call_type,
            instructions=instructions,
            input_text=input_text,
            schema=schema,
            model=model,
            output_allowance_tokens=output_allowance_tokens,
            safety_margin_tokens=safety_margin_tokens,
        )
        return report.require_fit()

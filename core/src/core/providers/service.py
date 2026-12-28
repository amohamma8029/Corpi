"""Authorized provider service: settings, credentials, calls, and usage."""

from __future__ import annotations

import asyncio
import sqlite3
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from typing import Any

import anyio
from anyio.lowlevel import RunVar

from core.jobs.runner import PaidCallOutcomeUnknown
from core.persistence.models import (
    JSONValue,
    ModelCallUsage,
    ProviderSettings,
    new_id,
    utc_timestamp,
)
from core.persistence.store import PersistenceStore
from core.providers.credentials import CredentialStore
from core.providers.errors import (
    ProviderCancelled,
    ProviderCleanupCancelled,
    ProviderFailure,
)
from core.providers.gemini import GeminiClient
from core.providers.protocol import JSONSchema, ProviderCallResult, ProviderModelInfo

PROVIDER_ID = "google-gemini"
PROVIDER_LABEL = "Google Gemini"
SETTINGS_FORMAT_VERSION = 1

DEFAULT_GENERATION_MODEL = "gemini-3.8-flash"
DEFAULT_CHECKER_MODEL = "gemini-3.5-flash-lite"
FALLBACK_MODELS = (
    "gemini-3.8-flash",
    "gemini-4-hydrogen",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
)
GENERATION_MODELS = FALLBACK_MODELS
CHECKER_MODELS = FALLBACK_MODELS

DEFAULT_OUTPUT_TOKENS = 1024
DEFAULT_SAFETY_MARGIN = 512
SETTINGS_TEST_OUTPUT_TOKENS = 256
DEFAULT_POLICIES: dict[str, JSONValue] = {
    "generation": {
        "timeout_seconds": 180,
        "attempts": 2,
        "total_timeout_seconds": 390,
    },
    "support_check": {
        "timeout_seconds": 90,
        "attempts": 2,
        "total_timeout_seconds": 210,
    },
    "summary": {
        "timeout_seconds": 90,
        "attempts": 2,
        "total_timeout_seconds": 210,
    },
    "format_repair": {
        "timeout_seconds": 90,
        "attempts": 1,
        "total_timeout_seconds": 90,
    },
    "citation_retry": {
        "timeout_seconds": 180,
        "attempts": 1,
        "total_timeout_seconds": 180,
    },
    "settings_test": {
        "timeout_seconds": 30,
        "attempts": 1,
        "total_timeout_seconds": 30,
    },
}
CALL_TYPES = frozenset(DEFAULT_POLICIES)
_usage_write_limiter = RunVar[anyio.CapacityLimiter | None](
    "provider_usage_write_limiter", default=None
)


async def _write_usage[Result](operation: Callable[[], Result]) -> Result:
    """Keep receipt writes independent of ordinary API work and question controls."""
    limiter = _usage_write_limiter.get()
    if limiter is None:
        limiter = anyio.CapacityLimiter(2)
        _usage_write_limiter.set(limiter)
    return await anyio.to_thread.run_sync(operation, limiter=limiter)


@dataclass(frozen=True, slots=True)
class ProviderSettingsUpdate:
    generation_model: str
    checker_model: str
    free_tier_acknowledged: bool
    output_token_allowance: int = DEFAULT_OUTPUT_TOKENS
    safety_margin_tokens: int = DEFAULT_SAFETY_MARGIN


def _safe_provider_request_id(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 512 or not cleaned.isprintable():
        return None
    return cleaned


class ProviderService:
    """The only component that reads a provider credential."""

    def __init__(
        self,
        store: PersistenceStore,
        credentials: CredentialStore,
        *,
        client_factory: Callable[[str], GeminiClient] = GeminiClient,
    ) -> None:
        self._store = store
        self._credentials = credentials
        self._client_factory = client_factory
        # A previous process may have stopped after recording a call but before
        # finalizing it. It is never safe to replay those calls automatically.
        self._store.recover_pending_model_calls()

    def usage(self, limit: int = 20) -> tuple[ModelCallUsage, ...]:
        return self._store.list_model_call_usage(limit)

    async def available_models(self) -> dict[str, Any]:
        settings = self._load_or_default()
        fallback = {
            "generation_models": list(self._catalog(settings)),
            "checker_models": list(self._catalog(settings)),
            "discovered": False,
            "warning": None,
        }
        api_key = self._credential()
        if api_key is None:
            return fallback
        client = self._client_factory(api_key)
        try:
            discovered = await client.list_model_metadata(
                timeout_seconds=30,
                attempts=1,
                deadline_seconds=30,
            )
        except (ProviderFailure, PaidCallOutcomeUnknown) as error:
            fallback["warning"] = str(error)
            return fallback
        if not discovered:
            fallback["warning"] = "The provider returned no text-generation models."
            return fallback
        self._store.replace_provider_model_catalog_info(PROVIDER_ID, discovered)
        catalog = list(self._catalog(settings))
        return {
            "generation_models": catalog,
            "checker_models": catalog,
            "discovered": True,
            "warning": None,
        }

    def state(self) -> dict[str, Any]:
        settings = self._load_or_default()
        catalog = list(self._catalog(settings))
        return {
            "provider_id": settings.provider_id,
            "provider_label": PROVIDER_LABEL,
            "generation_model": settings.generation_model,
            "checker_model": settings.checker_model,
            "free_tier_acknowledged": settings.free_tier_acknowledged,
            "output_token_allowance": settings.output_token_allowance,
            "safety_margin_tokens": settings.safety_margin_tokens,
            "call_policies": settings.call_policies,
            "credential_configured": self._credential() is not None,
            "generation_models": catalog,
            "checker_models": catalog,
        }

    def save(
        self,
        update: ProviderSettingsUpdate,
        *,
        api_key: str | None = None,
    ) -> dict[str, Any]:
        if not update.free_tier_acknowledged:
            raise ProviderFailure(
                "free_tier_acknowledgement_required",
                "Confirm the provider's free-tier data-use notice before saving settings.",
                status=400,
            )
        existing = self._store.load_provider_settings(PROVIDER_ID)
        current = existing if existing is not None else self._load_or_default()
        catalog = self._catalog(current)
        if update.generation_model not in catalog:
            raise ProviderFailure(
                "unsupported_model",
                "Choose a supported generation model.",
                status=400,
            )
        if update.checker_model not in catalog:
            raise ProviderFailure(
                "unsupported_model",
                "Choose a supported claim-checker model.",
                status=400,
            )
        if not 1 <= update.output_token_allowance <= 1_000_000:
            raise ProviderFailure(
                "invalid_setting",
                "Output token allowance is outside the supported range.",
                status=400,
            )
        if not 0 <= update.safety_margin_tokens <= 1_000_000:
            raise ProviderFailure(
                "invalid_setting",
                "Safety margin is outside the supported range.",
                status=400,
            )
        timestamp = utc_timestamp()
        if api_key is not None:
            cleaned = api_key.strip()
            if not cleaned or len(cleaned) > 4096:
                raise ProviderFailure(
                    "invalid_credential",
                    "Enter a valid API key.",
                    status=400,
                )
            self._credentials.set(PROVIDER_ID, cleaned)
        settings = ProviderSettings(
            provider_id=PROVIDER_ID,
            settings_format_version=SETTINGS_FORMAT_VERSION,
            generation_model=update.generation_model,
            checker_model=update.checker_model,
            free_tier_acknowledged=True,
            output_token_allowance=update.output_token_allowance,
            safety_margin_tokens=update.safety_margin_tokens,
            call_policies=(
                existing.call_policies if existing is not None else dict(DEFAULT_POLICIES)
            ),
            created_at=timestamp if existing is None else existing.created_at,
            updated_at=timestamp,
        )
        self._store.save_provider_settings(settings)
        return self.state()

    def clear_credential(self) -> dict[str, Any]:
        self._credentials.delete(PROVIDER_ID)
        return self.state()

    async def test_connection(self) -> dict[str, Any]:
        result = await self.complete(
            "settings_test",
            instructions="Return a short confirmation that the provider is reachable.",
            input_text="Reply with exactly OK.",
            max_output_tokens=SETTINGS_TEST_OUTPUT_TOKENS,
        )
        return {
            "ok": True,
            "provider_id": PROVIDER_ID,
            "model": self._model_for("settings_test"),
            "request_id": result.local_request_id,
            "provider_request_id": result.provider_request_id,
            "input_tokens": result.input_tokens,
            "output_tokens": result.output_tokens,
            "total_tokens": result.total_tokens,
        }

    async def complete(
        self,
        call_type: str,
        *,
        instructions: str,
        input_text: str,
        schema: JSONSchema | None = None,
        model: str | None = None,
        max_output_tokens: int | None = None,
        parent_request_id: str | None = None,
        admit: Callable[[sqlite3.Connection], bool] | None = None,
        recheck_admission: bool = False,
        retry_admit: Callable[[sqlite3.Connection], bool] | None = None,
        should_stop: Callable[[], bool] | None = None,
    ) -> ProviderCallResult:
        if call_type not in CALL_TYPES:
            raise ValueError("unsupported model call type")
        if recheck_admission and admit is None:
            raise ValueError("admission rechecks require an admission guard")
        if retry_admit is not None and (not recheck_admission or admit is None):
            raise ValueError("retry admission requires an admission guard and rechecks")
        if model is not None and (not isinstance(model, str) or not model.strip()):
            raise ValueError("model must not be empty")
        settings = self._load_or_default()
        if not settings.free_tier_acknowledged:
            raise ProviderFailure(
                "free_tier_acknowledgement_required",
                "Confirm the provider's free-tier data-use notice before using it.",
                status=409,
            )
        api_key = self._credential()
        if api_key is None:
            raise ProviderFailure(
                "credential_missing",
                "Configure a provider API key first.",
                status=409,
            )
        if parent_request_id is not None:
            parent_request_id = parent_request_id.strip()
            if not parent_request_id or len(parent_request_id) > 200:
                raise ValueError("parent request id is invalid")
        model = self._model_for(call_type) if model is None else model.strip()
        timeout_seconds, attempts, deadline_seconds = self._policy(settings, call_type)
        output_limit = (
            self._default_output(call_type, settings)
            if max_output_tokens is None
            else max_output_tokens
        )
        request_id = new_id()
        usage_id = new_id()
        started_at = utc_timestamp()
        usage = ModelCallUsage(
            id=usage_id,
            request_id=request_id,
            provider_request_id=None,
            parent_request_id=parent_request_id,
            call_type=call_type,
            provider_id=PROVIDER_ID,
            model=model,
            input_tokens=None,
            output_tokens=None,
            thought_tokens=None,
            cached_tokens=None,
            total_tokens=None,
            outcome="pending",
            error_code=None,
            started_at=started_at,
            finished_at=None,
            created_at=started_at,
        )
        before_retry: Callable[[], Awaitable[None]] | None = None
        if admit is None:
            self._store.record_model_call_usage(usage)
        else:
            await self._record_admitted_call(usage, admit)
            if recheck_admission:
                retry_guard = admit if retry_admit is None else retry_admit

                async def check_retry_admission() -> None:
                    if should_stop is not None and should_stop():
                        raise ProviderCancelled(possibly_processed=False)
                    admitted = await _write_usage(partial(self._store.check_admission, retry_guard))
                    if should_stop is not None and should_stop():
                        raise ProviderCancelled(possibly_processed=False)
                    if not admitted:
                        raise ProviderFailure(
                            "question_call_not_admitted",
                            "The question no longer owns this provider call.",
                            status=409,
                        )

                before_retry = check_retry_admission
            else:
                # The first-generation guard covers one send. Transport retries need
                # their own durable recheck and a known-unprocessed prior outcome.
                attempts = 1
        try:
            if should_stop is not None and should_stop():
                raise ProviderCancelled(possibly_processed=False)
            client = self._client_factory(api_key)
            result = await client.generate(
                model=model,
                instructions=instructions,
                input_text=input_text,
                schema=schema,
                max_output_tokens=output_limit,
                timeout_seconds=timeout_seconds,
                attempts=attempts,
                deadline_seconds=deadline_seconds,
                request_id=request_id,
                before_retry=before_retry,
            )
        except ProviderCleanupCancelled as stopped:
            if stopped.result is not None:
                await self._finalize_usage(
                    usage_id,
                    outcome="completed",
                    error_code=None,
                    details=stopped.result,
                )
            elif stopped.failure is not None:
                failure = stopped.failure
                if isinstance(failure, ProviderCancelled):
                    await self._finalize_usage(
                        usage_id,
                        outcome="unknown" if failure.possibly_processed else "cancelled",
                        error_code=failure.code,
                    )
                else:
                    await self._finalize_usage(
                        usage_id,
                        outcome="failed",
                        error_code=failure.code,
                        details=failure,
                    )
            elif stopped.paid_outcome_unknown:
                await self._finalize_usage(
                    usage_id,
                    outcome="unknown",
                    error_code="paid_outcome_unknown",
                )
            else:
                await self._finalize_usage(
                    usage_id,
                    outcome="unknown",
                    error_code=(
                        "cancelled_outcome_unknown" if stopped.possibly_processed else "cancelled"
                    ),
                )
            raise asyncio.CancelledError from None
        except ProviderCancelled as error:
            await self._finalize_usage(
                usage_id,
                outcome="unknown" if error.possibly_processed else "cancelled",
                error_code=error.code,
            )
            raise asyncio.CancelledError from None
        except PaidCallOutcomeUnknown:
            await self._finalize_usage(
                usage_id,
                outcome="unknown",
                error_code="paid_outcome_unknown",
            )
            raise
        except ProviderFailure as error:
            await self._finalize_usage(
                usage_id,
                outcome="failed",
                error_code=error.code,
                details=error,
            )
            raise
        except asyncio.CancelledError:
            await self._finalize_usage(
                usage_id,
                outcome="unknown",
                error_code="call_cancelled",
            )
            raise
        except Exception:
            await self._finalize_usage(
                usage_id,
                outcome="unknown",
                error_code="call_interrupted",
            )
            raise
        await self._finalize_usage(
            usage_id,
            outcome="completed",
            error_code=None,
            details=result,
        )
        return result

    async def _record_admitted_call(
        self, usage: ModelCallUsage, admit: Callable[[sqlite3.Connection], bool]
    ) -> None:
        recorded = False

        async def record() -> None:
            nonlocal recorded
            with anyio.CancelScope(shield=True):
                receipt = await _write_usage(
                    partial(self._store.record_model_call_usage, usage, admit=admit)
                )
                recorded = receipt is not None

        try:
            # Join the write on raw task cancellation as well as AnyIO Stop.
            async with anyio.create_task_group() as group:
                group.start_soon(record)
            await anyio.lowlevel.checkpoint_if_cancelled()
        except asyncio.CancelledError:
            if recorded:
                await self._finalize_usage(usage.id, outcome="cancelled", error_code="cancelled")
            raise
        if not recorded:
            raise ProviderFailure(
                "question_call_not_admitted",
                "The question no longer owns this provider call.",
                status=409,
            )

    def model_token_limits(self, model: str) -> ProviderModelInfo | None:
        for info in self._store.list_provider_model_catalog_info(PROVIDER_ID):
            if info.model_id == model:
                return info
        return None

    def call_budget_defaults(self, call_type: str) -> tuple[str, int, int]:
        if call_type not in CALL_TYPES:
            raise ValueError("unsupported model call type")
        settings = self._load_or_default()
        return (
            self._model_for(call_type),
            self._default_output(call_type, settings),
            settings.safety_margin_tokens,
        )

    async def count_input_tokens(
        self,
        *,
        instructions: str,
        input_text: str,
        schema: JSONSchema | None = None,
        model: str | None = None,
    ) -> int:
        settings = self._load_or_default()
        if not settings.free_tier_acknowledged:
            raise ProviderFailure(
                "free_tier_acknowledgement_required",
                "Confirm the provider's free-tier data-use notice before using it.",
                status=409,
            )
        api_key = self._credential()
        if api_key is None:
            raise ProviderFailure(
                "credential_missing",
                "Configure a provider API key first.",
                status=409,
            )
        timeout_seconds, _, deadline_seconds = self._policy(settings, "settings_test")
        client = self._client_factory(api_key)
        try:
            return await client.count_tokens(
                model=model or settings.generation_model,
                instructions=instructions,
                input_text=input_text,
                schema=schema,
                timeout_seconds=timeout_seconds,
                attempts=1,
                deadline_seconds=deadline_seconds,
            )
        except ProviderCancelled:
            raise asyncio.CancelledError from None

    def _load_or_default(self) -> ProviderSettings:
        settings = self._store.load_provider_settings(PROVIDER_ID)
        if settings is not None:
            return settings
        timestamp = utc_timestamp()
        return ProviderSettings(
            provider_id=PROVIDER_ID,
            settings_format_version=SETTINGS_FORMAT_VERSION,
            generation_model=DEFAULT_GENERATION_MODEL,
            checker_model=DEFAULT_CHECKER_MODEL,
            free_tier_acknowledged=False,
            output_token_allowance=DEFAULT_OUTPUT_TOKENS,
            safety_margin_tokens=DEFAULT_SAFETY_MARGIN,
            call_policies=dict(DEFAULT_POLICIES),
            created_at=timestamp,
            updated_at=timestamp,
        )

    def _catalog(self, settings: ProviderSettings) -> tuple[str, ...]:
        discovered = self._store.list_provider_model_catalog(PROVIDER_ID)
        return tuple(
            sorted(
                set(FALLBACK_MODELS)
                | set(discovered)
                | {settings.generation_model, settings.checker_model}
            )
        )

    def _credential(self) -> str | None:
        return self._credentials.get(PROVIDER_ID)

    def _model_for(self, call_type: str) -> str:
        settings = self._load_or_default()
        if call_type in {"support_check", "summary"}:
            return settings.checker_model
        return settings.generation_model

    def _default_output(self, call_type: str, settings: ProviderSettings) -> int:
        if call_type in {"support_check", "summary"}:
            return min(512, settings.output_token_allowance)
        if call_type == "settings_test":
            return min(SETTINGS_TEST_OUTPUT_TOKENS, settings.output_token_allowance)
        return settings.output_token_allowance

    @staticmethod
    def _policy(settings: ProviderSettings, call_type: str) -> tuple[float, int, float]:
        raw = settings.call_policies.get(call_type)
        if isinstance(raw, dict):
            policy = raw
        else:
            fallback = DEFAULT_POLICIES[call_type]
            policy = fallback if isinstance(fallback, dict) else {}
        timeout = policy.get("timeout_seconds", 90)
        attempts = policy.get("attempts", 1)
        if not isinstance(timeout, (int, float)) or timeout <= 0:
            timeout = 90
        if not isinstance(attempts, int) or attempts < 1:
            attempts = 1
        total = policy.get("total_timeout_seconds")
        if not isinstance(total, (int, float)) or total <= 0:
            total = timeout * attempts
        return float(timeout), min(attempts, 3), float(total)

    async def _finalize_usage(
        self,
        usage_id: str,
        *,
        outcome: str,
        error_code: str | None,
        details: ProviderCallResult | ProviderFailure | None = None,
    ) -> None:
        settle = partial(
            self._store.finalize_model_call_usage,
            usage_id,
            outcome=outcome,
            error_code=error_code,
            provider_request_id=(
                None if details is None else _safe_provider_request_id(details.provider_request_id)
            ),
            input_tokens=None if details is None else details.input_tokens,
            output_tokens=None if details is None else details.output_tokens,
            thought_tokens=None if details is None else details.thought_tokens,
            cached_tokens=None if details is None else details.cached_tokens,
            total_tokens=None if details is None else details.total_tokens,
            finished_at=utc_timestamp(),
        )

        async def finalize() -> None:
            with anyio.CancelScope(shield=True):
                await _write_usage(settle)

        # Usage belongs to the call even after the question has stopped.
        async with anyio.create_task_group() as group:
            group.start_soon(finalize)

"""Bounded interactive execution, separate from the PDF import runner."""

import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from functools import partial

import anyio
from anyio.lowlevel import RunVar
from starlette.concurrency import run_in_threadpool

from core.jobs.runner import PaidCallOutcomeUnknown
from core.providers.errors import ProviderFailure
from core.providers.protocol import JSONSchema, ProviderCallResult
from core.providers.service import ProviderService
from core.questions.answers import CheckedAnswer
from core.questions.budget import QuestionBudgetError
from core.questions.check_failures import CitationCheckFailure
from core.questions.citations import SavedPassageRef
from core.questions.conversations import (
    ConversationStore,
    QuestionAttempt,
    QuestionHistory,
    QuestionSubmission,
)
from core.questions.history import FollowUpContext
from core.questions.selection import ReadyQuestionPdf
from core.search.query import SearchFailure

logger = logging.getLogger(__name__)
_control_limiter = RunVar[anyio.CapacityLimiter | None]("question_control_limiter", default=None)
_PUBLIC_PROVIDER_FAILURES = frozenset(
    {
        "context_length_exceeded",
        "credential_missing",
        "credential_store_unavailable",
        "free_tier_acknowledgement_required",
        "invalid_credentials",
        "provider_rejected",
        "provider_timeout",
        "provider_unavailable",
        "quota_exhausted",
        "rate_limited",
    }
)
_PUBLIC_BUDGET_FAILURES = frozenset(
    {"budget_exceeded", "model_limit_unknown", "token_count_failed"}
)


def _failure_reason(error: Exception) -> str:
    # A task group wraps a single worker failure. Don't pick a cause from
    # multiple failures or expose arbitrary codes, messages or report data.
    while isinstance(error, ExceptionGroup) and len(error.exceptions) == 1:
        error = error.exceptions[0]
    provider_error = error.__cause__ if isinstance(error, QuestionBudgetError) else error
    if (
        isinstance(provider_error, ProviderFailure)
        and provider_error.code in _PUBLIC_PROVIDER_FAILURES
    ):
        return provider_error.code
    if isinstance(error, QuestionBudgetError) and error.code in _PUBLIC_BUDGET_FAILURES:
        return error.code
    if isinstance(error, PaidCallOutcomeUnknown):
        return "paid_outcome_unknown"
    if isinstance(error, SearchFailure):
        if error.code == "model_not_installed":
            return "model_not_installed"
        if error.code == "search_busy":
            return "question_busy"
    return "question_processing_failed"


async def run_question_control[Result, **Params](
    operation: Callable[Params, Result], *args: Params.args, **kwargs: Params.kwargs
) -> Result:
    """Reserve thread capacity for short attempt operations, even during slow PDF reads."""
    limiter = _control_limiter.get()
    if limiter is None:
        limiter = anyio.CapacityLimiter(2)
        _control_limiter.set(limiter)
    return await anyio.to_thread.run_sync(partial(operation, *args, **kwargs), limiter=limiter)


@dataclass(frozen=True, slots=True)
class RunningQuestion:
    attempt: QuestionAttempt
    notebook_id: str
    text: str
    selection: tuple[ReadyQuestionPdf, ...]
    _store: ConversationStore

    async def begin_generation(
        self,
        passages: Sequence[SavedPassageRef],
        history_answer_ids: Sequence[str] = (),
        *,
        history_context_id: str | None = None,
    ) -> bool:
        return await run_in_threadpool(
            self._store.begin_generation,
            self.notebook_id,
            self.attempt.conversation_id,
            self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
            passages=passages,
            history_answer_ids=history_answer_ids,
            history_context_id=history_context_id,
        )

    async def begin_checking(self) -> bool:
        return await run_in_threadpool(
            self._store.begin_checking,
            self.notebook_id,
            self.attempt.conversation_id,
            self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
        )

    async def generate_with_provider(
        self,
        provider: ProviderService,
        *,
        instructions: str,
        input_text: str,
        passages: Sequence[SavedPassageRef],
        history_answer_ids: Sequence[str] = (),
        history_context_id: str | None = None,
        schema: JSONSchema | None = None,
        model: str | None = None,
        max_output_tokens: int | None = None,
        should_stop: Callable[[], bool] = lambda: False,
    ) -> ProviderCallResult:
        """Admit the exact packed inputs and the pending receipt together before sending."""
        admit = partial(
            self._store.admit_generation,
            notebook_id=self.notebook_id,
            conversation_id=self.attempt.conversation_id,
            attempt_id=self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
            passages=passages,
            history_answer_ids=history_answer_ids,
            history_context_id=history_context_id,
        )
        retry_admit = partial(
            self._store.admit_generation_retry,
            notebook_id=self.notebook_id,
            conversation_id=self.attempt.conversation_id,
            attempt_id=self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
        )
        return await provider.complete(
            "generation",
            instructions=instructions,
            input_text=input_text,
            schema=schema,
            model=model,
            max_output_tokens=max_output_tokens,
            parent_request_id=self.attempt.id,
            admit=admit,
            recheck_admission=True,
            retry_admit=retry_admit,
            should_stop=should_stop,
        )

    async def repair_format_with_provider(
        self,
        provider: ProviderService,
        *,
        instructions: str,
        input_text: str,
        schema: JSONSchema,
        model: str,
        max_output_tokens: int,
        should_stop: Callable[[], bool] = lambda: False,
    ) -> ProviderCallResult:
        admit = partial(
            self._store.admit_format_repair,
            notebook_id=self.notebook_id,
            conversation_id=self.attempt.conversation_id,
            attempt_id=self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
        )
        return await provider.complete(
            "format_repair",
            instructions=instructions,
            input_text=input_text,
            schema=schema,
            model=model,
            max_output_tokens=max_output_tokens,
            parent_request_id=self.attempt.id,
            admit=admit,
            recheck_admission=True,
            should_stop=should_stop,
        )

    async def check_support_with_provider(
        self,
        provider: ProviderService,
        *,
        instructions: str,
        input_text: str,
        schema: JSONSchema,
        model: str,
        max_output_tokens: int,
        should_stop: Callable[[], bool] = lambda: False,
    ) -> ProviderCallResult:
        admit = partial(
            self._store.admit_support_check,
            notebook_id=self.notebook_id,
            conversation_id=self.attempt.conversation_id,
            attempt_id=self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
        )
        return await provider.complete(
            "support_check",
            instructions=instructions,
            input_text=input_text,
            schema=schema,
            model=model,
            max_output_tokens=max_output_tokens,
            parent_request_id=self.attempt.id,
            admit=admit,
            recheck_admission=True,
            should_stop=should_stop,
        )

    async def retry_citation_with_provider(
        self,
        provider: ProviderService,
        *,
        instructions: str,
        input_text: str,
        schema: JSONSchema,
        model: str,
        max_output_tokens: int,
        should_stop: Callable[[], bool] = lambda: False,
    ) -> ProviderCallResult:
        admit = partial(
            self._store.admit_citation_retry,
            notebook_id=self.notebook_id,
            conversation_id=self.attempt.conversation_id,
            attempt_id=self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
        )
        return await provider.complete(
            "citation_retry",
            instructions=instructions,
            input_text=input_text,
            schema=schema,
            model=model,
            max_output_tokens=max_output_tokens,
            parent_request_id=self.attempt.id,
            admit=admit,
            recheck_admission=True,
            should_stop=should_stop,
        )

    async def load_history(self) -> QuestionHistory:
        return await run_in_threadpool(
            self._store.load_question_history,
            self.notebook_id,
            self.attempt.conversation_id,
            self.attempt.id,
        )

    async def save_context(
        self,
        *,
        through_ordinal: int,
        schema_version: int,
        payload_json: str,
        history_answer_ids: Sequence[str],
        reused_context_id: str | None = None,
    ) -> FollowUpContext | None:
        return await run_in_threadpool(
            self._store.save_question_context,
            self.notebook_id,
            self.attempt.conversation_id,
            self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
            through_ordinal=through_ordinal,
            schema_version=schema_version,
            payload_json=payload_json,
            history_answer_ids=history_answer_ids,
            reused_context_id=reused_context_id,
        )

    async def record_citation_check_failure(self, failure: CitationCheckFailure) -> bool:
        return await run_in_threadpool(
            self._store.record_citation_check_failure,
            self.notebook_id,
            self.attempt.conversation_id,
            self.attempt.id,
            owner_instance_id=self.attempt.owner_instance_id,
            failure=failure,
        )


# A worker must reap any child work before returning or leaving cancellation.
QuestionWorker = Callable[[RunningQuestion], Awaitable[CheckedAnswer | None]]


class QuestionExecution:
    def __init__(
        self,
        store: ConversationStore,
        owner_instance_id: str,
        worker: QuestionWorker,
        *,
        capacity: int = 2,
    ) -> None:
        if capacity < 1:
            raise ValueError("Interactive question capacity must be positive.")
        self.store = store
        self.owner_instance_id = owner_instance_id
        self._worker = worker
        self._capacity = capacity
        self._running: dict[str, anyio.CancelScope] = {}

    async def recover(self) -> None:
        await run_in_threadpool(self.store.interrupt_abandoned_attempts, self.owner_instance_id)

    async def status(self, notebook_id: str, attempt: QuestionAttempt) -> QuestionAttempt:
        return await run_question_control(
            self.store.load_attempt_status, notebook_id, attempt.conversation_id, attempt.id
        )

    async def stop(
        self, notebook_id: str, conversation_id: str, attempt_id: str
    ) -> QuestionAttempt:
        stopped = await run_question_control(
            self.store.stop_attempt, notebook_id, conversation_id, attempt_id
        )
        if stopped.status == "stopped":
            scope = self._running.get(attempt_id)
            if scope is not None:
                scope.cancel()
        return stopped

    async def disconnect(self, notebook_id: str, submission: QuestionSubmission) -> None:
        if submission.created:
            attempt = submission.attempt
            await run_question_control(
                self.store.interrupt_attempt,
                notebook_id,
                attempt.conversation_id,
                attempt.id,
                owner_instance_id=self.owner_instance_id,
            )

    async def run(self, notebook_id: str, submission: QuestionSubmission) -> QuestionAttempt:
        attempt = submission.attempt
        if not submission.created:
            return await self.status(notebook_id, attempt)
        if len(self._running) >= self._capacity:
            return await self._failed(notebook_id, attempt, "question_busy")

        with anyio.CancelScope() as scope:
            self._running[attempt.id] = scope
            try:
                await self._run_owned(notebook_id, attempt, submission.text, scope)
            finally:
                del self._running[attempt.id]
        return await self.status(notebook_id, attempt)

    async def _run_owned(
        self, notebook_id: str, attempt: QuestionAttempt, text: str, scope: anyio.CancelScope
    ) -> None:
        arguments = (notebook_id, attempt.conversation_id)
        started = await run_in_threadpool(
            self.store.begin_attempt,
            *arguments,
            attempt.id,
            owner_instance_id=self.owner_instance_id,
        )
        if not started:
            return
        saved, selection = await run_in_threadpool(self.store.load_attempt, *arguments, attempt.id)
        if saved.status != "running":
            return
        reason_code = "question_processing_failed"
        try:
            answer: CheckedAnswer | None = None
            async with anyio.create_task_group() as group:
                group.start_soon(self._watch_invalidation, notebook_id, attempt, scope)
                answer = await self._worker(
                    RunningQuestion(saved, notebook_id, text, selection, self.store)
                )
                group.cancel_scope.cancel()
            if answer is not None and answer.attempt_id == attempt.id:
                completed = await run_in_threadpool(
                    self.store.complete_checked_answer,
                    *arguments,
                    owner_instance_id=self.owner_instance_id,
                    answer=answer,
                )
                if completed is not None:
                    return
        except Exception as error:
            # Provider errors or model payloads are not safe to copy into logs.
            reason_code = _failure_reason(error)
            logger.warning("Interactive question could not finish (%s)", reason_code)
        await self._failed(notebook_id, attempt, reason_code)

    async def _failed(
        self, notebook_id: str, attempt: QuestionAttempt, reason_code: str
    ) -> QuestionAttempt:
        return await run_in_threadpool(
            self.store.fail_attempt,
            notebook_id,
            attempt.conversation_id,
            attempt.id,
            owner_instance_id=self.owner_instance_id,
            reason_code=reason_code,
        )

    async def _watch_invalidation(
        self, notebook_id: str, attempt: QuestionAttempt, scope: anyio.CancelScope
    ) -> None:
        # Source mutations may commit on an import or maintenance thread.
        while True:
            await anyio.sleep(0.25)
            if (await self.status(notebook_id, attempt)).status != "running":
                scope.cancel()
                return

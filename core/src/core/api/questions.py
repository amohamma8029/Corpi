"""Authenticated notebook conversations, saved answers, and notes."""

from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from typing import Any

import anyio
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.types import Receive, Scope, Send

from core.ingest.service import PdfImportError, PdfIngestService
from core.persistence.errors import ConflictingWriteError, DatabaseBusyError
from core.questions.answers import Note, OpenNote, SavedAnswer
from core.questions.citations import SavedPassageUnavailable, SavedPdfPassage
from core.questions.conversations import (
    Conversation,
    ConversationStore,
    ConversationUnavailable,
    ConversationView,
    QuestionAttempt,
    QuestionSubmission,
)
from core.questions.execution import QuestionExecution, run_question_control
from core.questions.selection import QuestionSelectionError, SelectedPdf

router = APIRouter(prefix="/notebooks/{notebook_id}", tags=["questions"])
_CONVERSATION = "/conversations/{conversation_id}"
_ANSWER = _CONVERSATION + "/answers/{answer_id}"
_ATTEMPT = _CONVERSATION + "/questions/{attempt_id}"
_QUESTION_STREAM: dict[int | str, dict[str, Any]] = {
    200: {"content": {"application/x-ndjson": {"schema": {"type": "string"}}}}
}


class ConversationCreate(BaseModel):
    title: str = Field(min_length=1, max_length=200)


class PickerUpdate(BaseModel):
    expected_revision: int = Field(ge=0)
    source_ids: list[str]


class QuestionRetry(BaseModel):
    submission_id: str
    picker_revision: int = Field(ge=0)
    selected: list[SelectedPdf]


class QuestionSubmit(QuestionRetry):
    text: str = Field(min_length=1, max_length=8192)


class AttemptStatus(BaseModel):
    id: str
    conversation_id: str
    question_message_id: str
    status: str
    reason_code: str | None
    generation_started: bool
    checking_started: bool
    retry_of_attempt_id: str | None
    may_have_prior_charge: bool
    retry_may_repeat_charge: bool = Field(
        description="Whether to warn before Ask again about a possible earlier provider charge."
    )
    updated_at: str


def _status(attempt: QuestionAttempt) -> AttemptStatus:
    return AttemptStatus.model_validate(attempt, from_attributes=True)


class QuestionStream(StreamingResponse):
    """Keep execution tied to its submitting connection, including on ASGI 2.4+."""

    def __init__(
        self,
        execution: QuestionExecution,
        notebook_id: str,
        submission: QuestionSubmission,
    ) -> None:
        self.execution = execution
        self.notebook_id = notebook_id
        self.submission = submission
        super().__init__(
            self._events(),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-store"},
        )

    async def _events(self) -> AsyncIterator[str]:
        yield _status(self.submission.attempt).model_dump_json() + "\n"
        if self.submission.created:
            attempt = await self.execution.run(self.notebook_id, self.submission)
            yield _status(attempt).model_dump_json() + "\n"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async with anyio.create_task_group() as group:

            async def stream() -> None:
                try:
                    await self.stream_response(send)
                except OSError:
                    # ASGI 2.4+ may report a closed connection through send.
                    pass
                finally:
                    group.cancel_scope.cancel()

            group.start_soon(stream)
            try:
                await self.listen_for_disconnect(receive)
            finally:
                # Fence new stages before the task group waits for the worker to exit.
                with anyio.CancelScope(shield=True):
                    await self.execution.disconnect(self.notebook_id, self.submission)
                group.cancel_scope.cancel()


def _questions(request: Request) -> ConversationStore:
    store = getattr(request.app.state, "questions", None)
    if store is None:
        raise HTTPException(503, "Question storage is not available.")
    return store


@contextmanager
def _question_errors() -> Iterator[None]:
    try:
        yield
    except (ConversationUnavailable, SavedPassageUnavailable) as error:
        raise HTTPException(404, str(error)) from None
    except QuestionSelectionError as error:
        raise HTTPException(409, {"code": error.code, "source_id": error.source_id}) from None
    except ConflictingWriteError as error:
        raise HTTPException(409, str(error)) from None
    except DatabaseBusyError:
        raise HTTPException(503, "Question storage is busy. Try again.") from None
    except ValueError as error:
        raise HTTPException(400, str(error)) from None


@router.post("/conversations", status_code=201)
def create_conversation(
    notebook_id: str, payload: ConversationCreate, request: Request
) -> Conversation:
    with _question_errors():
        return _questions(request).create_conversation(notebook_id, payload.title)


@router.get("/conversations")
def list_conversations(notebook_id: str, request: Request) -> tuple[Conversation, ...]:
    with _question_errors():
        return _questions(request).list_conversations(notebook_id)


@router.get("/questions/ready-pdfs")
def ready_question_pdfs(notebook_id: str, request: Request) -> tuple[SelectedPdf, ...]:
    with _question_errors():
        return _questions(request).ready_question_pdfs(notebook_id)


@router.get(_CONVERSATION)
def open_conversation(notebook_id: str, conversation_id: str, request: Request) -> ConversationView:
    with _question_errors():
        return _questions(request).open_conversation(notebook_id, conversation_id)


@router.put(_CONVERSATION + "/picker")
def save_picker(
    notebook_id: str, conversation_id: str, payload: PickerUpdate, request: Request
) -> Conversation:
    with _question_errors():
        return _questions(request).update_picker(
            notebook_id,
            conversation_id,
            expected_revision=payload.expected_revision,
            source_ids=payload.source_ids,
        )


@router.post(
    _CONVERSATION + "/questions",
    response_class=Response,
    responses=_QUESTION_STREAM,
)
async def submit_question(
    notebook_id: str, conversation_id: str, payload: QuestionSubmit, request: Request
) -> Response:
    return await _submit(notebook_id, conversation_id, payload, request, text=payload.text)


@router.post(_ATTEMPT + "/ask-again", response_class=Response, responses=_QUESTION_STREAM)
async def ask_again(
    notebook_id: str,
    conversation_id: str,
    attempt_id: str,
    payload: QuestionRetry,
    request: Request,
) -> Response:
    return await _submit(
        notebook_id, conversation_id, payload, request, retry_of_attempt_id=attempt_id
    )


async def _submit(
    notebook_id: str,
    conversation_id: str,
    payload: QuestionRetry,
    request: Request,
    *,
    text: str | None = None,
    retry_of_attempt_id: str | None = None,
) -> Response:
    execution: QuestionExecution | None = getattr(request.app.state, "question_execution", None)
    if execution is None:
        raise HTTPException(503, "Question processing is not available.")
    with _question_errors():
        submission: QuestionSubmission | None = None
        acceptance_error: Exception | None = None

        async def accept() -> None:
            nonlocal submission, acceptance_error
            # Join the write even when the ASGI server cancels the request task directly.
            with anyio.CancelScope(shield=True):
                try:
                    submission = await run_in_threadpool(
                        execution.store.submit_question,
                        notebook_id,
                        conversation_id,
                        submission_id=payload.submission_id,
                        owner_instance_id=execution.owner_instance_id,
                        text=text,
                        picker_revision=payload.picker_revision,
                        selected=payload.selected,
                        retry_of_attempt_id=retry_of_attempt_id,
                    )
                except Exception as error:
                    acceptance_error = error

        try:
            async with anyio.create_task_group() as group:
                group.start_soon(accept)
        except anyio.get_cancelled_exc_class():
            if submission is not None:
                with anyio.CancelScope(shield=True):
                    await execution.disconnect(notebook_id, submission)
            raise
        if acceptance_error is not None:
            raise acceptance_error
        if submission is None:
            raise HTTPException(503, "Question submission was interrupted.")
        return QuestionStream(execution, notebook_id, submission)


@router.get(_ATTEMPT)
def question_status(
    notebook_id: str, conversation_id: str, attempt_id: str, request: Request
) -> AttemptStatus:
    with _question_errors():
        attempt = _questions(request).load_attempt_status(notebook_id, conversation_id, attempt_id)
        return _status(attempt)


@router.post(_ATTEMPT + "/stop")
async def stop_question(
    notebook_id: str, conversation_id: str, attempt_id: str, request: Request
) -> AttemptStatus:
    with _question_errors():
        execution: QuestionExecution | None = getattr(request.app.state, "question_execution", None)
        if execution is None:
            attempt = await run_question_control(
                _questions(request).stop_attempt, notebook_id, conversation_id, attempt_id
            )
        else:
            attempt = await execution.stop(notebook_id, conversation_id, attempt_id)
        return _status(attempt)


@router.get(_ANSWER)
def open_answer(
    notebook_id: str, conversation_id: str, answer_id: str, request: Request
) -> SavedAnswer:
    with _question_errors():
        return _questions(request).open_answer(notebook_id, conversation_id, answer_id)


@router.post(_ANSWER + "/note")
def save_note(notebook_id: str, conversation_id: str, answer_id: str, request: Request) -> Note:
    with _question_errors():
        return _questions(request).save_note(notebook_id, conversation_id, answer_id)


@router.get("/notes")
def list_notes(notebook_id: str, request: Request) -> tuple[Note, ...]:
    with _question_errors():
        return _questions(request).list_notes(notebook_id)


@router.get("/notes/{note_id}")
def open_note(notebook_id: str, note_id: str, request: Request) -> OpenNote:
    with _question_errors():
        return _questions(request).open_note(notebook_id, note_id)


@router.get(_ANSWER + "/citations/{ordinal}")
def open_answer_citation(
    notebook_id: str, conversation_id: str, answer_id: str, ordinal: int, request: Request
) -> SavedPdfPassage:
    with _question_errors():
        return _questions(request).open_answer_citation(
            notebook_id, conversation_id, answer_id, ordinal
        )


@router.get(
    _ANSWER + "/citations/{ordinal}/pdf",
    response_class=Response,
    responses={
        200: {"content": {"application/pdf": {"schema": {"type": "string", "format": "binary"}}}}
    },
)
def open_answer_citation_pdf(
    notebook_id: str, conversation_id: str, answer_id: str, ordinal: int, request: Request
) -> Response:
    questions = _questions(request)
    ingest = getattr(request.app.state, "pdf_ingest", None)
    if not isinstance(ingest, PdfIngestService):
        raise HTTPException(503, "Saved PDFs are not available.")
    with _question_errors():
        citation = questions.open_answer_citation(notebook_id, conversation_id, answer_id, ordinal)
        try:
            content, _ = ingest.read_verified_import(citation.import_id)
        except PdfImportError as error:
            raise HTTPException(error.status, error.detail) from None
        # A source can be trashed while we are reading the file under its lock.
        # Recheck the owning answer and exact citation before sending the bytes.
        if (
            questions.open_answer_citation(notebook_id, conversation_id, answer_id, ordinal)
            != citation
        ):
            raise SavedPassageUnavailable()
        return Response(
            content,
            media_type="application/pdf",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

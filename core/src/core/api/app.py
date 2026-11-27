from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from typing import Protocol

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from core.api.auth import AuthMiddleware
from core.api.extraction import router as extraction_router
from core.api.identity import APP_VERSION
from core.api.jobs import router as jobs_router
from core.api.models import router as models_router
from core.api.notebooks import router as notebooks_router
from core.api.pdfs import router as pdfs_router
from core.api.providers import router as providers_router
from core.api.questions import router as questions_router
from core.api.routes import router
from core.api.search import router as search_router
from core.persistence.store import PersistenceStore
from core.providers.service import ProviderService
from core.questions.conversations import ConversationStore
from core.questions.execution import QuestionExecution
from core.search.query import QueryService


class LifecycleService(Protocol):
    async def start(self) -> None: ...

    async def stop(self) -> None: ...


DEFAULT_ALLOWED_ORIGINS: tuple[str, ...] = (
    # macOS and Linux webviews use the tauri scheme; Windows uses http(s).
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
)


def create_app(
    token: str,
    allowed_origins: Iterable[str] | None = None,
    *,
    store: PersistenceStore | None = None,
    pdf_ingest: LifecycleService | None = None,
    runner: LifecycleService | None = None,
    sweeper: LifecycleService | None = None,
    model_setup: LifecycleService | None = None,
    notebook_models: object | None = None,
    provider_service: ProviderService | None = None,
    search_queries: QueryService | None = None,
    questions: ConversationStore | None = None,
    question_execution: QuestionExecution | None = None,
) -> FastAPI:
    """Build the core FastAPI app.

    `token` is the per-launch bearer credential. `allowed_origins` defaults to the
    Tauri 2 webview origins plus the Vite dev server; the server entry point can
    override it via CORPI_CORE_ALLOWED_ORIGINS. Notebook, job, and PDF routes are
    always mounted and report 503 when their services are unavailable. Startup
    reconciles PDF acquisitions before starting the runner and sweeper.
    """

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        services = (pdf_ingest, model_setup, runner, sweeper)
        started: list[LifecycleService] = []
        try:
            if question_execution is not None:
                await question_execution.recover()
            for service in services:
                if service is None:
                    continue
                started.append(service)
                await service.start()
            yield
        finally:
            for service in reversed(started):
                await service.stop()

    origins = (
        frozenset(allowed_origins)
        if allowed_origins is not None
        else frozenset(DEFAULT_ALLOWED_ORIGINS)
    )
    app = FastAPI(
        title="Corpi Core",
        version=APP_VERSION,
        openapi_url=None,
        docs_url=None,
        redoc_url=None,
        lifespan=lifespan,
    )

    @app.exception_handler(RequestValidationError)
    async def safe_validation_error(
        _request: Request,
        error: RequestValidationError,
    ) -> JSONResponse:
        # Pydantic's default error details include submitted input and context,
        # which can echo a provider key from a rejected settings request.
        return JSONResponse(
            status_code=422,
            content={
                "detail": [
                    {
                        "loc": list(item["loc"]),
                        "msg": item["msg"],
                        "type": item["type"],
                    }
                    for item in error.errors()
                ]
            },
        )

    app.state.store = store
    app.state.pdf_ingest = pdf_ingest
    app.state.runner = runner
    app.state.model_setup = model_setup
    app.state.notebook_models = notebook_models
    app.state.provider_service = provider_service
    app.state.questions = question_execution.store if question_execution is not None else questions
    app.state.question_execution = question_execution
    app.state.search_queries = search_queries or (
        QueryService(store, store.database.config.data_dir / "models") if store else None
    )
    app.add_middleware(AuthMiddleware, token=token, allowed_origins=origins)
    app.include_router(router)
    # Mounted unconditionally so the API contract (and its generated types)
    # include the job routes; handlers answer 503 when no store is configured.
    app.include_router(jobs_router)
    app.include_router(notebooks_router)
    app.include_router(pdfs_router)
    app.include_router(extraction_router)
    app.include_router(models_router)
    app.include_router(providers_router)
    app.include_router(search_router)
    app.include_router(questions_router)
    return app

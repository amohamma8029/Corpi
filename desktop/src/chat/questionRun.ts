import { CoreApiError, type CoreConnection } from "../api/client";
import {
  askAgain, getQuestionStatus, stopQuestion, submitQuestion,
  type AttemptStatus, type ConversationAddress, type QuestionRetry,
} from "../api/questions";

type QuestionOutcome = { attempt: AttemptStatus } | { error: string; uncertain: boolean };

export function isPendingQuestion(status: string | null) {
  return status === "accepted" || status === "running";
}

export function questionProblem(code: string | null, status?: number): string {
  switch (code) {
    case "credential_missing": return "Add a provider API key in Settings, then try again.";
    case "invalid_credentials": return "The provider rejected the API key. Replace it in Settings, then try again.";
    case "credential_store_unavailable": return "Corpi couldn’t access the saved API key. Check your system’s credential store and Provider settings.";
    case "free_tier_acknowledgement_required": return "Review the provider’s data-use notice in Settings.";
    case "quota_exhausted": return "The provider’s quota is exhausted. Check your provider account or try again later.";
    case "rate_limited": return "The provider is limiting requests. Wait a moment before trying again.";
    case "budget_exceeded":
    case "context_length_exceeded": return "The request is too long for this model. Ask a shorter question, attach fewer PDFs, or change models in Settings.";
    case "model_limit_unknown": return "Corpi couldn’t find this model’s limits. Refresh available models in Settings or choose another model.";
    case "token_count_failed": return "The provider couldn’t check the request size. Test your connection in Settings before trying again.";
    case "provider_rejected": return "The provider rejected the request. Check the selected models in Settings before trying again.";
    case "provider_timeout": return "The provider took too long to respond. Wait a moment before trying again.";
    case "provider_unavailable": return "The provider is temporarily unavailable. Try again later.";
    case "paid_outcome_unknown": return "Corpi couldn’t confirm the provider’s result or charge. No checked reply was saved.";
    case "model_not_installed": return "The notebook’s search model isn’t installed. Check the notebook’s model in Library before trying again.";
    case "no_sources_selected": return "Attach a ready PDF before sending.";
    case "no_ready_sources": return "No PDFs are ready for questions yet.";
    case "selected_source_unavailable": return "A selected PDF is no longer ready. Check the attached PDFs.";
    case "selected_version_changed":
    case "source_changed": return "A selected PDF changed. Check the attached PDFs before asking again.";
    case "question_busy": return "Corpi is busy processing questions. Try again when one finishes.";
    case "user_stopped": return "Reply stopped.";
    case "core_restarted": return "The core restarted before saving a checked reply.";
    case "client_disconnected": return "The connection ended before a checked reply was saved.";
    default:
      if (status === 409) return "The saved conversation or PDF choices changed. Check them before trying again.";
      if (status === 429) return "The provider is limiting requests. Wait a moment before trying again.";
      if (status === 503) return "Question processing isn’t available right now. Your draft is still here.";
      return "Corpi couldn’t finish this question. No checked reply was saved. Try again or check Provider settings.";
  }
}

export class QuestionRun {
  readonly controller = new AbortController();
  attempt?: AttemptStatus;
  stopRequested = false;
  stopping = false;
  needsStatus = false;
  private checking = false;
  private ended = false;

  constructor(
    private connection: CoreConnection,
    private address: ConversationAddress,
    private retryId: string | undefined,
    private changed: () => void,
    private finished: (result: QuestionOutcome) => void,
  ) {}

  async start(payload: QuestionRetry, text: string) {
    const receive = (event: AttemptStatus) => {
      if (this.ended || this.controller.signal.aborted || event.conversation_id !== this.address.conversationId
        || event.retry_of_attempt_id !== (this.retryId ?? null)
        || (this.attempt && !this.matches(event))) return;
      this.receive(event);
      if (this.stopRequested && !this.stopping && !this.ended) void this.stop();
    };
    try {
      if (this.retryId) await askAgain(this.connection, this.address, this.retryId, payload, receive, this.controller.signal);
      else await submitQuestion(this.connection, this.address, { ...payload, text }, receive, this.controller.signal);
    } catch (cause) {
      if (this.ended || this.controller.signal.aborted) return;
      // A rejection from these routes is sent before a stream exists. Other
      // errors can mean core committed the question but its first event was lost.
      if (!this.attempt && cause instanceof CoreApiError && (
        (cause.status >= 400 && cause.status < 500)
        || (cause.status === 503 && ["Question processing is not available.", "Question storage is busy. Try again."].includes(cause.message))
      )) {
        this.finish({ error: questionProblem(cause.code ?? null, cause.status), uncertain: false });
        return;
      }
    }
    if (this.ended || this.controller.signal.aborted) return;
    if (this.attempt) await this.reconcile();
    else this.finish({
      error: "Couldn’t confirm whether Corpi accepted this question. Review saved Chat before sending it again.",
      uncertain: true,
    });
  }

  async reconcile() {
    if (!this.attempt || this.checking || this.ended || this.controller.signal.aborted) return;
    this.checking = true;
    try {
      const attempt = await getQuestionStatus(this.connection, this.address, this.attempt.id, this.controller.signal);
      if (!this.ended && !this.controller.signal.aborted && this.matches(attempt)) this.receive(attempt);
    } catch {
      // Keep the exact attempt available for a status check or Stop.
    } finally {
      this.checking = false;
      if (!this.ended && !this.controller.signal.aborted) {
        this.needsStatus = true;
        this.changed();
      }
    }
  }

  async stop() {
    if (this.stopping || this.ended || this.controller.signal.aborted) return;
    this.stopRequested = true;
    this.changed();
    if (!this.attempt) return;
    this.stopping = true;
    try {
      const attempt = await stopQuestion(this.connection, this.address, this.attempt.id);
      if (!this.ended && !this.controller.signal.aborted && this.matches(attempt)) this.receive(attempt);
    } catch {
      // Stop can win even when its response is lost; ask core for the outcome.
    } finally {
      this.stopRequested = false;
      this.stopping = false;
    }
    if (!this.ended) await this.reconcile();
  }

  private matches(event: AttemptStatus) {
    return event.conversation_id === this.address.conversationId
      && event.id === this.attempt?.id && event.question_message_id === this.attempt.question_message_id;
  }

  private receive(event: AttemptStatus) {
    if (isPendingQuestion(event.status)) {
      this.attempt = event;
      this.changed();
    } else if (["completed", "stopped", "interrupted", "failed"].includes(event.status)) {
      this.attempt = event;
      this.finish({ attempt: event });
    }
  }

  private finish(result: QuestionOutcome) {
    this.ended = true;
    this.controller.abort(); // Core already recorded a terminal state, or the submission stream ended.
    this.finished(result);
  }
}

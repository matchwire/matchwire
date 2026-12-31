import { APICallError, NoObjectGeneratedError, RetryError } from "ai";

/**
 * The shared failure vocabulary for LLM seams that answer with an outcome instead of throwing.
 *
 * The distinction that earns this module its own file is `provider_rejected` vs `model_error`. A provider
 * call that the SDK marks non-retryable (an HTTP 4xx: a schema whose compiled grammar is too large, a
 * revoked key, an exhausted credit balance) never improves on retry — it is a DEFECT in what we shipped,
 * and it fails every call in every environment until someone changes code or configuration. A 429/529/5xx
 * or a dropped socket is weather. Folding both into one reason is what let a save-path outage hide behind
 * "please try again in a moment" copy: the failure was total, permanent, and silent.
 *
 * The provider's own verdict is the classifier — `APICallError.isRetryable`, the same signal the import
 * lane's `toImportFailure` follows — so this never hard-codes a status-code table.
 */
export type LlmFailureReason =
  /** The call exceeded the seam's deadline (abort/timeout). Transient. */
  | "timeout"
  /** The model answered, but not with something the contract accepts. A prompt/model-quality band. */
  | "invalid_model_output"
  /** The provider refused the REQUEST and a retry cannot help — a shipped defect. Alert on this. */
  | "provider_rejected"
  /** Any other provider-side failure (overload, rate limit, network). Transient. */
  | "model_error";

const TIMEOUT_CAUSE_WALK_BUDGET = 10;

/**
 * Timeouts surface as an `AbortError`/`TimeoutError` anywhere in the cause chain (the AI SDK wraps the
 * abort, and retries surface as an aggregate), so walk causes and aggregate `errors` with a bounded budget.
 */
export function isTimeoutError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (
    let inspected = 0;
    inspected < TIMEOUT_CAUSE_WALK_BUDGET && pending.length > 0;
    inspected++
  ) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    const name = "name" in current && typeof current.name === "string" ? current.name : "";
    if (name === "AbortError" || name === "TimeoutError") return true;
    if ("cause" in current) pending.push(current.cause);
    if ("errors" in current && Array.isArray(current.errors)) pending.push(...current.errors);
  }
  return false;
}

/**
 * The attempt a failure is read by: a failure the SDK wrapped after retrying — whether it used up its
 * retries or met an attempt no retry helps — is read by its last attempt, everything else as it is.
 */
function attemptOf(error: unknown): unknown {
  return RetryError.isInstance(error) ? error.lastError : error;
}

function isProviderRejected(error: unknown) {
  const attempt = attemptOf(error);
  return APICallError.isInstance(attempt) && !attempt.isRetryable;
}

/** Classify one thrown LLM-call failure into the shared reason vocabulary. */
export function llmFailureReason(error: unknown): LlmFailureReason {
  // Timeout first: an aborted call can also surface as an APICallError.
  if (isTimeoutError(error)) return "timeout";
  if (NoObjectGeneratedError.isInstance(error)) return "invalid_model_output";
  if (isProviderRejected(error)) return "provider_rejected";
  return "model_error";
}

/** The HTTP status a provider answered with, when the failure carries one that can be read. */
function providerStatus(failure: APICallError): number | undefined {
  const status: unknown = failure.statusCode;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

/**
 * What a provider answered to a failed call, as one word of a closed vocabulary — the three shapes the
 * embedding lane's failure cause shares with a model call.
 */
export type ProviderFailureWord =
  | `provider_${number}`
  | "provider_unreachable"
  | "degraded_response";

/**
 * Name what the provider answered to a failed model call, or `undefined` when the failure is not the
 * provider's answer.
 *
 * - `provider_<status>` — the provider answered with that HTTP status.
 * - `provider_unreachable` — the call to the provider failed without an HTTP status.
 * - `degraded_response` — a success status whose body the SDK could not read as the model's answer.
 *
 * A failure the SDK wrapped after retrying is read by its last attempt. A timeout, a failure
 * that is not the SDK's API-call error and a status that is not an HTTP status have no word: the error's
 * type already says what they are. Only the status is read — never the message, the body or a header — so
 * nothing the provider wrote can enter the word. Total: it runs on a value a `catch` handed over.
 */
export function providerFailureWord(error: unknown): ProviderFailureWord | undefined {
  try {
    if (isTimeoutError(error)) return undefined;
    const failure = attemptOf(error);
    if (!APICallError.isInstance(failure)) return undefined;
    if (failure.statusCode === undefined) return "provider_unreachable";
    const status = providerStatus(failure);
    if (status === undefined) return undefined;
    return status >= 200 && status < 300 ? "degraded_response" : `provider_${status}`;
  } catch {
    return undefined;
  }
}

/**
 * What a job log shows for a request the provider refused: the provider's own wording for a 400, the bare
 * status for anything else.
 *
 * A 400 is the provider's answer about the BODY that was sent, and its wording is the only place the reason
 * lives (a schema whose compiled grammar it will not accept). Every other refusal is about the caller — the
 * key, its permissions, the model's name — and a provider's wording for those can quote part of the key, so
 * the log names `provider_<status>` and nothing the provider wrote. A refusal without a readable HTTP status
 * is `provider_rejected`. Total: it runs on a value a `catch` handed over.
 */
export function providerRejectionDetail(error: unknown): string {
  try {
    if (!APICallError.isInstance(error)) return "provider_rejected";
    const status = providerStatus(error);
    if (status === undefined) return "provider_rejected";
    return status === 400 ? error.message : `provider_${status}`;
  } catch {
    return "provider_rejected";
  }
}

/**
 * Whether a reason means "someone must change something" rather than "wait and it clears".
 *
 * Non-transient failures are engineering alerts, transient ones belong to the gen-ai trace in Langfuse and
 * must never become Sentry noise (ADR-0020, ADR-0086). `modelFor`'s wrapper reports this band for every
 * model call (ADR-0168); a caller holding the reason may also report it under its seam's name.
 */
export function isNonTransientLlmFailure(reason: LlmFailureReason): boolean {
  return reason === "provider_rejected";
}

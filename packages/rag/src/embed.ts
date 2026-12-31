import { openai } from "@ai-sdk/openai";
import { EMBEDDING_DIMENSIONS, type EmbedTextsOptions } from "@matchwire/db";
import { APICallError, embedMany, RetryError } from "ai";

/**
 * The effective embedding model id (env-resolved). Exported so the live
 * golden ledger records exactly what {@link embedTexts} calls, never a
 * re-derived copy of the default.
 */
export const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL ?? "text-embedding-3-large";

/**
 * Whether this deployment has an embedding provider at all — the ONE home of
 * that judgement. Today it reads `OPENAI_API_KEY`; an empty string
 * counts as unset because `docker/.env.example` ships `OPENAI_API_KEY=` and
 * compose's `env_file` hands the empty string through, which the AI SDK
 * would otherwise send as `Authorization: Bearer ` and learn about from a
 * 401. When the self-hosted TEI wiring is ruled on (ADR-0024), this function
 * is the only place that widens.
 */
export function embeddingConfigured(
  env: { OPENAI_API_KEY?: string | undefined } = process.env,
): boolean {
  const key = env.OPENAI_API_KEY;
  return key !== undefined && key !== "";
}

/**
 * Thrown by {@link embedTexts} BEFORE any network send when
 * {@link embeddingConfigured} is false. Callers that degrade (the occupation
 * search choke's `queryVector`, the search lanes' `try/catch`) swallow or
 * wrap it like any other embedder failure; the nightly occupation tidy
 * catches exactly this type so a keyless deployment's night ends `ok`.
 */
export class EmbeddingUnavailableError extends Error {
  constructor() {
    super("OPENAI_API_KEY is not set — embeddings are unavailable on this deployment");
    this.name = "EmbeddingUnavailableError";
  }
}

/** The one line a process's log carries for a search whose query could not be embedded. */
export const QUERY_EMBEDDING_FAILED_LOG = "query_embedding_failed";

/**
 * Embed texts to 1536-dim vectors via the AI SDK. Needs `OPENAI_API_KEY`
 * at call time; override the model with `EMBEDDING_MODEL`. An empty input
 * needs no key and returns `[]`; a non-empty input on a keyless deployment
 * rejects with {@link EmbeddingUnavailableError} without leaving the process.
 * `options.abortSignal` ends the request when it fires, and the SDK sends no
 * further attempt; the call then rejects with the signal's reason. A search hands one in so its wait has a limit
 * (`QUERY_EMBEDDING_TIMEOUT_MS`), and the background callers hand none.
 * A call that was handed a signal and rejects writes one line to the log of
 * its process, `query_embedding_failed { cause }`, whose cause is the word of
 * {@link embeddingFailureCause} and which holds nothing else of the failure.
 * A call without a signal writes no line: the queue behind the background
 * embedding records its own cause.
 */
export async function embedTexts(
  texts: string[],
  options: EmbedTextsOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const { abortSignal } = options;
  try {
    if (!embeddingConfigured()) throw new EmbeddingUnavailableError();
    const { embeddings } = await embedMany({
      model: openai.textEmbeddingModel(EMBEDDING_MODEL),
      values: texts,
      providerOptions: { openai: { dimensions: EMBEDDING_DIMENSIONS } },
      abortSignal,
    });
    return embeddings;
  } catch (error) {
    // A signal that fires while the SDK pauses before a retry ends the call
    // with the SDK's own abort error; the caller gets the signal's reason
    // (a `TimeoutError` for a time limit) wherever the signal caught the call.
    const failure: unknown = abortSignal?.aborted ? abortSignal.reason : error;
    if (abortSignal !== undefined) {
      try {
        console.warn(QUERY_EMBEDDING_FAILED_LOG, { cause: embeddingFailureCause(failure) });
      } catch {
        // A log that cannot be written leaves the failure the caller's.
      }
    }
    throw failure;
  }
}

/**
 * Thrown by a caller of the embedding seam when the embedder ANSWERED but the
 * answer cannot be used: a different vector count than the texts sent, or a
 * vector of another width than the column.
 */
export class DegradedEmbeddingResponseError extends Error {
  override name = "DegradedEmbeddingResponseError";
}

/** The provider error codes an embedding failure's cause word may carry. */
const NAMED_PROVIDER_CODES = [
  "invalid_api_key",
  "insufficient_quota",
  "rate_limit_exceeded",
  "model_not_found",
] as const;
type NamedProviderCode = (typeof NAMED_PROVIDER_CODES)[number];

/**
 * Why an embedding call failed, as one word from a closed vocabulary. The
 * word is the ONLY part of a failure that reaches a log line or Graphile's
 * `last_error`: the SDK's error carries the text that was sent (a resume, a
 * posting), the request URL and the provider's own wording, which can quote
 * part of the key. It is also the only part that reaches an error-monitoring
 * event in words: the event keeps the SDK's errors chained beneath the
 * wrapper by type and stack, their text removed (ADR-0020).
 */
export type EmbeddingFailureCause =
  | "key_missing"
  | "provider_unreachable"
  | "timeout"
  | "degraded_response"
  | "unknown"
  | `provider_${number}`
  | `provider_${number}_${NamedProviderCode}`;

/** Every word {@link embeddingFailureCause} can return, as one pattern. */
export const EMBEDDING_FAILURE_CAUSE_PATTERN =
  /^(?:key_missing|provider_unreachable|timeout|degraded_response|unknown|provider_[1345]\d\d(?:_(?:invalid_api_key|insufficient_quota|rate_limit_exceeded|model_not_found))?)$/;

/**
 * Name the cause of an embedding failure.
 *
 * - `key_missing` — {@link EmbeddingUnavailableError}: nothing was sent.
 * - `provider_<status>` — the provider answered with that HTTP status. One of
 *   the four codes in `NAMED_PROVIDER_CODES` follows it when the provider's
 *   error body names it (`provider_401_invalid_api_key`); any other code the
 *   provider chooses is dropped, so the provider never writes into the word.
 * - `provider_unreachable` — the call to the provider failed without an HTTP
 *   status (the connection could not be made).
 * - `timeout` — the caller's time limit passed before the provider answered
 *   (an error named `TimeoutError`, what `AbortSignal.timeout` aborts with).
 * - `degraded_response` — the embedder answered and the answer cannot be
 *   used: {@link DegradedEmbeddingResponseError}, or a success status whose
 *   body the SDK could not read as an embeddings response.
 * - `unknown` — anything else, a value that cannot be read at all included.
 *
 * A failure the SDK wrapped after using up its retries is read by its last
 * attempt. Total: it runs inside the constructors of the typed errors, on a
 * value some `catch` handed over, so it never throws.
 */
export function embeddingFailureCause(error: unknown): EmbeddingFailureCause {
  try {
    const failure = RetryError.isInstance(error) ? error.lastError : error;
    if (failure instanceof EmbeddingUnavailableError) return "key_missing";
    if (failure instanceof DegradedEmbeddingResponseError) return "degraded_response";
    if (isTimeoutError(failure)) return "timeout";
    if (!APICallError.isInstance(failure)) return "unknown";
    const status: unknown = failure.statusCode;
    if (status === undefined) return "provider_unreachable";
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
      return "unknown";
    }
    if (status >= 200 && status < 300) return "degraded_response";
    const code = namedProviderCode(failure.data);
    return code === undefined ? `provider_${status}` : `provider_${status}_${code}`;
  } catch {
    return "unknown";
  }
}

/** Whether the value is the error a passed `AbortSignal.timeout` aborts a request with. */
function isTimeoutError(failure: unknown): boolean {
  return (
    typeof failure === "object" &&
    failure !== null &&
    "name" in failure &&
    failure.name === "TimeoutError"
  );
}

/** The provider's error code (`{ error: { code } }`) when it is one of the named four. */
function namedProviderCode(data: unknown): NamedProviderCode | undefined {
  if (typeof data !== "object" || data === null || !("error" in data)) return undefined;
  const body = data.error;
  if (typeof body !== "object" || body === null || !("code" in body)) return undefined;
  const code = body.code;
  return NAMED_PROVIDER_CODES.find((named) => named === code);
}

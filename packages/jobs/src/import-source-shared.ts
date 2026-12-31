import { providerFailureWord } from "@matchwire/agent";
import { errorLogMessage, type LlmSpendLane } from "@matchwire/db";
import type { ImportSourceErrorCode } from "@matchwire/schema";
import { StorageError } from "@matchwire/storage";
import {
  assertFetchableUrl,
  GuardedFetchError,
  guardedFetch,
  readBodyCapped,
  UrlGuardError,
} from "@matchwire/vc";
import { APICallError, RetryError } from "ai";
import mammoth from "mammoth";
import { type Token, Tokenizer, TokenizerMode } from "parse5";
import { extractText } from "unpdf";
import { z } from "zod";

/**
 * Kind-agnostic import-source machinery shared by the candidate tray worker
 * (`profile_import:process_source`) and the employer tray worker
 * (`org_import:process_source`): the guarded one-shot URL fetch, the
 * HTML→text extraction, the document text extraction (PDF / Word /
 * plain text), the fenced-JSON answer
 * parse, and the transient/permanent failure classification.
 *
 * The candidate worker re-exports some of these names for its tests.
 */

/**
 * The ledger lane of every model call an import makes (ADR-0199): the lane
 * belongs to the CALLER, and the caller is the import on both trays — the
 * structuring, its one length re-run, and the candidate tray's
 * self-introduction draft.
 */
export const IMPORT_STRUCTURING_LANE: LlmSpendLane = "import_structuring";

/** Politeness floor for fetching a one-shot, owner-provided URL. */
export const IMPORT_FETCH_USER_AGENT = "matchwire-import/1";
const IMPORT_FETCH_TIMEOUT_MS = 30_000;
export const IMPORT_FETCH_MAX_REDIRECTS = 3;
const IMPORT_FETCH_MAX_BYTES = 2 * 1024 * 1024;
/** Cap on the text handed to the extraction model. */
export const IMPORT_EXTRACT_TEXT_MAX = 60_000;

/**
 * The strengthened instruction the ONE over-ceiling re-extraction appends to
 * the system prompt (ADR-0153) — shared by both trays' workers so the two
 * retries speak the identical sentence.
 */
export const EXTRACT_LENGTH_RETRY_SYSTEM = [
  "The previous answer exceeded the stated character ceilings. Re-extract and",
  "keep every field within its ceiling — shorten or summarize long free text;",
  "never cut a sentence mid-way.",
].join(" ");

/** A classified processing failure: the closed code + whether a retry could help. */
export class ImportFailure extends Error {
  readonly code: ImportSourceErrorCode;
  readonly transient: boolean;
  constructor(code: ImportSourceErrorCode, transient: boolean, message: string) {
    super(`import source: ${message}`);
    this.code = code;
    this.transient = transient;
  }
}

/** An SDK error type's name, when it is nothing but the SDK's prefix and letters or digits. */
const SDK_ERROR_NAME = /^AI_[A-Za-z0-9]+$/;
/** A validation issue's kind, as the validation library spells its closed vocabulary. */
const VALIDATION_ISSUE_KIND = /^[a-z_]+$/;

/** A runtime error code (`ENOTFOUND`, `UND_ERR_SOCKET`), capitals, digits and `_` alone. */
const RUNTIME_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Why a fetch threw, in a closed word: the runtime's error code as the error
 * or its cause carries it, or `timeout` for a timeout that has none. The messages — the error's and its
 * cause's, where the runtime writes the host and the port — are never read.
 */
export function fetchFailureWord(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const cause: unknown = error.cause;
  const codes = [
    Reflect.get(error, "code"),
    cause !== null && typeof cause === "object" ? Reflect.get(cause, "code") : undefined,
  ];
  const code = codes.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && RUNTIME_ERROR_CODE.test(candidate),
  );
  if (code !== undefined) return code;
  return error.name === "TimeoutError" ? "timeout" : undefined;
}

/** `<sentence> (<word>)`, or the sentence alone when the failure has no word. */
export function withWord(sentence: string, word: string | undefined): string {
  return word === undefined ? sentence : `${sentence} (${word})`;
}

/**
 * A stored file that could not be read back: retryable `storage_unavailable`,
 * named by the storage package's own closed word when the error is its own,
 * and by nothing when the read seam handed over anything else.
 */
export function storedFileUnavailable(error: unknown): ImportFailure {
  return new ImportFailure(
    "storage_unavailable",
    true,
    withWord("stored file unavailable", error instanceof StorageError ? error.word : undefined),
  );
}

/** A fetch that threw, named by the lane (`URL`, a connector) and the closed word. */
export function fetchThrew(lane: string, error: unknown): ImportFailure {
  return new ImportFailure(
    "fetch_failed",
    true,
    withWord(`${lane} fetch failed`, fetchFailureWord(error)),
  );
}

/**
 * Classify what an import threw. The sentence it builds is what the worker's
 * `Failed task …` line, the queue row's `last_error` and the error report
 * carry, so it names a failed model call by closed words alone: the provider's
 * answer as `providerFailureWord` reads it, the SDK error's type name, or the
 * kinds of a validation failure. The SDK's own message — which holds the
 * provider's wording — and the model's answer never enter it. A failed fetch
 * and an unreadable stored file arrive here already named the same way, by
 * {@link fetchThrew} and {@link storedFileUnavailable}; what none of these
 * recognises keeps its own message.
 */
export function toImportFailure(error: unknown): ImportFailure {
  if (error instanceof ImportFailure) return error;
  // Any provider refusal (429/529 overload, an exhausted credit balance, a
  // bad key) persists as `extraction_unavailable` — to the user these are all
  // "the service could not read it right now", never an internal detail. The
  // worker-side retry still follows the provider's own verdict on the attempt
  // the word was read from — the last one, when the SDK used up its own
  // retries and wrapped them: a call marked non-retryable never improves on
  // retry, so it skips the backoff schedule.
  const word = providerFailureWord(error);
  if (word !== undefined) {
    const attempt = RetryError.isInstance(error) ? error.lastError : error;
    return new ImportFailure(
      "extraction_unavailable",
      APICallError.isInstance(attempt) && attempt.isRetryable,
      `extraction unavailable (${word})`,
    );
  }
  if (error instanceof Error && typeof error.name === "string" && error.name.startsWith("AI_")) {
    const message = SDK_ERROR_NAME.test(error.name)
      ? `model call failed (${error.name})`
      : "model call failed";
    return APICallError.isInstance(error)
      ? new ImportFailure("extraction_unavailable", error.isRetryable, message)
      : new ImportFailure("extraction_failed", true, message);
  }
  // A model answer the contract refuses: the validation message lists the
  // keys the model wrote, so only the kinds of its issues are named.
  if (error instanceof z.ZodError) {
    const kinds = [...new Set(error.issues.map((issue) => String(issue.code)))]
      .filter((kind) => VALIDATION_ISSUE_KIND.test(kind))
      .sort();
    const message = "model answer does not fit the contract";
    return new ImportFailure(
      "extraction_failed",
      true,
      kinds.length > 0 ? `${message} (${kinds.join(", ")})` : message,
    );
  }
  // Anything unclassified (a database statement that failed, a defect) is
  // worth retrying; the final attempt converts it in the caller. A failed
  // statement is copied as its statement, never its parameters (ADR-0247).
  return new ImportFailure(
    "extraction_failed",
    true,
    error instanceof Error ? errorLogMessage(error) : "unknown processing error",
  );
}

/**
 * The minimal fetch surface the URL path needs. `guardedFetch` fits it and is
 * the default; tests inject a fake. `redirect: "manual"` stays in the call so
 * a stand-in shaped like the platform `fetch` still hands redirects back.
 */
export type ImportFetchFn = (
  url: string,
  init: {
    headers: Record<string, string>;
    redirect: "manual";
    signal: AbortSignal;
  },
) => Promise<Pick<Response, "status" | "headers" | "body">>;

/** Elements whose content is code, and how the tokenizer reads up to their end tag. */
const CODE_ELEMENTS: ReadonlyMap<string, Tokenizer["state"]> = new Map([
  ["script", TokenizerMode.SCRIPT_DATA],
  ["style", TokenizerMode.RAWTEXT],
]);

/** The character references that are decoded; any other stays as it is written. */
const CHARACTER_REFERENCES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
};

/**
 * The text of a fetched HTML document: every tag, comment, script and style
 * becomes a space, and whitespace is collapsed. parse5's tokenizer reads the
 * markup (ADR-0190). It passes over the document once and builds no tree, so
 * the time follows the document's length whatever its markup looks like.
 */
export function extractTextFromHtml(html: string): string {
  const runs: string[] = [];
  let runStart = 0;
  let runEnd = 0;
  let codeElement: string | undefined;
  const endRun = () => {
    if (runEnd > runStart) runs.push(html.slice(runStart, runEnd));
  };
  // The text is cut from the source, not taken from the token: the token has
  // every character reference decoded already.
  const onText = ({ location }: Token.CharacterToken) => {
    if (codeElement !== undefined || location === null) return;
    if (location.startOffset !== runEnd) {
      endRun();
      runStart = location.startOffset;
    }
    runEnd = location.endOffset;
  };
  const tokenizer = new Tokenizer(
    { sourceCodeLocationInfo: true },
    {
      onStartTag({ tagName }) {
        const state = CODE_ELEMENTS.get(tagName);
        if (state === undefined) return;
        codeElement = tagName;
        tokenizer.state = state;
      },
      onEndTag({ tagName }) {
        if (tagName === codeElement) codeElement = undefined;
      },
      onCharacter: onText,
      onNullCharacter: onText,
      onWhitespaceCharacter: onText,
      onComment() {},
      onDoctype() {},
      onEof() {},
    },
  );
  tokenizer.write(html, true);
  endRun();
  return (
    runs
      .join(" ")
      // One pass, so the text a reference decodes to is never decoded again.
      .replace(
        /&(nbsp|amp|lt|gt|quot|apos|#39);/gi,
        (reference, name: string) => CHARACTER_REFERENCES[name.toLowerCase()] ?? reference,
      )
      .replace(/\s+/g, " ")
      .trim()
  );
}

export function extractableText(html: string) {
  const text = extractTextFromHtml(html);
  if (text === "") {
    throw new ImportFailure("no_extractable_content", false, "page has no extractable text");
  }
  return text;
}

/** The exact validator the fragment schemas apply to `url` fields (`z.url()`
 * demands an absolute URL), so repair and boundary can never disagree. */
const absoluteUrl = z.url();

/** A scheme-less web address as résumés print them ("github.com/name",
 * "www.example.co.jp"): dotted host labels, then an optional port/path/query.
 * Deliberately narrow — anything with whitespace, an @ before the host, or no
 * dot stays unmatched and is treated as unrepairable. */
const SCHEMELESS_URL_PATTERN =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}(?::\d+)?(?:[/?#]\S*)?$/u;

/** Trimmed absolute URL, `https://`-prefixed when the text omitted the
 * scheme, or undefined when no repair yields a valid absolute URL. The
 * scheme-less test runs FIRST: "example.com:8080/x" would otherwise parse
 * as an absolute URL whose scheme is "example.com" (dots are legal in URL
 * schemes) instead of the host:port web address it plainly is. */
function repairUrlValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (SCHEMELESS_URL_PATTERN.test(trimmed)) {
    const prefixed = `https://${trimmed}`;
    if (absoluteUrl.safeParse(prefixed).success) return prefixed;
  }
  return absoluteUrl.safeParse(trimmed).success ? trimmed : undefined;
}

/** Sentinel a walk step returns to have its parent drop it entirely. */
const REMOVE = Symbol("remove");

/**
 * What to do with a `url` field no repair can make an absolute URL:
 * - `strip-url` drops just the field — every candidate-fragment url slot is
 *   optional, so the entry survives without its link.
 * - `strip-entry` drops the whole containing array element (and the array's
 *   key when that empties it) — the company-face `links[].url` is required
 *   and `links` is `min(1)`, so a link without a URL cannot stand.
 */
export type UrlRepairMode = "strip-url" | "strip-entry";

function walkUrlFields(value: unknown, mode: UrlRepairMode): unknown {
  if (Array.isArray(value)) {
    const kept = value.map((item) => walkUrlFields(item, mode)).filter((item) => item !== REMOVE);
    return kept.length === 0 && value.length > 0 ? REMOVE : kept;
  }
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (key !== "url") {
      const walked = walkUrlFields(field, mode);
      if (walked !== REMOVE) out[key] = walked;
      continue;
    }
    const repaired = repairUrlValue(field);
    if (repaired !== undefined) {
      out[key] = repaired;
    } else if (mode === "strip-entry") {
      return REMOVE;
    }
  }
  return out;
}

/**
 * Repair the `url` fields of a parsed model answer BEFORE the strict boundary
 * parse: models echo résumé-header addresses verbatim ("github.com/name"),
 * which `z.url()` rejects — without repair one such field fails the whole
 * fragment into `extraction_failed`. Valid absolute URLs pass through
 * (trimmed); scheme-less web addresses gain `https://`; anything else is
 * unrepairable and handled per {@link UrlRepairMode}. The prompt also asks
 * for absolute URLs, but a prompt is a request, not a guarantee — this is
 * the enforcement.
 */
export function normalizeUrlFields(value: unknown, mode: UrlRepairMode): unknown {
  const walked = walkUrlFields(value, mode);
  return walked === REMOVE ? undefined : walked;
}

/** Pull the first JSON object out of a model answer (tolerates stray fences). */
export function extractJsonObject(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object in the model answer");
  return trimmed.slice(start, end + 1);
}

/**
 * Read a model answer as JSON. An answer that cannot be read fails as a
 * retryable `extraction_failed` whose sentence quotes none of it — the
 * runtime's own parse error prints the characters around the fault.
 */
export function parseModelAnswerJson(raw: string): unknown {
  try {
    return JSON.parse(extractJsonObject(raw));
  } catch {
    throw new ImportFailure("extraction_failed", true, "model answer is not JSON");
  }
}

/** Transient HTTP statuses (everything 5xx plus these) — the retryable band. */
export function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

const TEXTUAL_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "text/plain"];

function isRedirectStatus(response: Awaited<ReturnType<ImportFetchFn>>) {
  return response.status >= 300 && response.status < 400;
}

function isNotSuccessfulResponse(response: Awaited<ReturnType<ImportFetchFn>>) {
  return response.status < 200 || response.status >= 300;
}

function isRefusedStatus(status: number) {
  return status === 401 || status === 403;
}

function redirectTarget(response: Awaited<ReturnType<ImportFetchFn>>, hop: number, url: URL) {
  const location = response.headers.get("location");
  if (location === null || hop === IMPORT_FETCH_MAX_REDIRECTS) {
    throw new ImportFailure("fetch_failed", false, "redirect without target or too many hops");
  }
  try {
    return new URL(location, url);
  } catch {
    // Retried like any unclassified failure, in a sentence that quotes none of
    // the header: the runtime's parse error is about the site's own text.
    throw new ImportFailure("extraction_failed", true, "redirect target is not a URL");
  }
}

function classifyResponseStatus(response: Awaited<ReturnType<ImportFetchFn>>) {
  if (isRefusedStatus(response.status)) {
    // The site refuses automated access (an auth wall or bot defense) —
    // re-running the same URL never passes, so this leaves the retryable
    // `fetch_failed` bucket. Other 4xx keep their honest meanings
    // (404/410 = gone, 451 = blocked for everyone), so they stay below.
    throw new ImportFailure(
      "fetch_refused",
      false,
      `URL answered ${response.status}: the site refuses automated fetching`,
    );
  }
  if (isNotSuccessfulResponse(response)) {
    throw new ImportFailure(
      "fetch_failed",
      isTransientStatus(response.status),
      `URL answered ${response.status}`,
    );
  }
}

function refusedByGuard(error: unknown, hop: number): ImportFailure {
  if (hop > 0) {
    return new ImportFailure("unfetchable_url", false, "redirect target refused by the guard");
  }
  return new ImportFailure(
    "unfetchable_url",
    false,
    error instanceof UrlGuardError
      ? `URL refused by the SSRF guard (${error.reason})`
      : "URL refused",
  );
}

/**
 * What a thrown fetch becomes. An address rule refusing what the name
 * resolved to is the same permanent refusal as the written form, and its
 * sentence never names the address. An encoded body never decodes on a
 * retry, so it is permanent too. The fetch's own deadline is `timeout` in
 * whatever shape the runtime threw it.
 */
function fetchFailure(error: unknown, hop: number, deadline: AbortSignal): ImportFailure {
  if (error instanceof UrlGuardError) return refusedByGuard(error, hop);
  if (error instanceof GuardedFetchError) {
    return new ImportFailure(
      "fetch_failed",
      error.reason !== "encoded_body",
      `URL fetch failed (${error.reason})`,
    );
  }
  if (deadline.aborted)
    return new ImportFailure("fetch_failed", true, "URL fetch failed (timeout)");
  return fetchThrew("URL", error);
}

/**
 * One hop's deadline, on a timer a test clock can move. Releasing it also
 * aborts the hop, which closes a connection whose answer was left unread (a
 * redirect, a refusal).
 */
function hopDeadline(): { signal: AbortSignal; release(): void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("import fetch timed out", "TimeoutError")),
    IMPORT_FETCH_TIMEOUT_MS,
  );
  return {
    signal: controller.signal,
    release: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

/**
 * Guarded one-shot fetch: manual redirects with a re-guard per hop, size cap,
 * text-only. Each hop's written form passes {@link assertFetchableUrl} here;
 * the default fetch, `guardedFetch`, then resolves that hop's name, puts every
 * address through the same rules and connects to a checked address.
 */
export async function fetchUrlText(
  rawUrl: string,
  fetchImpl: ImportFetchFn = guardedFetch,
): Promise<string> {
  let url: URL;
  try {
    url = assertFetchableUrl(rawUrl);
  } catch (error) {
    throw refusedByGuard(error, 0);
  }

  for (let hop = 0; hop <= IMPORT_FETCH_MAX_REDIRECTS; hop += 1) {
    const deadline = hopDeadline();
    try {
      const next = await fetchHop(url, hop, fetchImpl, deadline.signal);
      if (typeof next === "string") return next;
      url = next;
    } finally {
      deadline.release();
    }
  }
  throw new ImportFailure("fetch_failed", false, "redirect loop exhausted");
}

/** One hop: the next hop's checked URL, or the body of a final answer. */
async function fetchHop(
  url: URL,
  hop: number,
  fetchImpl: ImportFetchFn,
  signal: AbortSignal,
): Promise<URL | string> {
  let response: Awaited<ReturnType<ImportFetchFn>>;
  try {
    response = await fetchImpl(url.href, {
      headers: {
        "user-agent": IMPORT_FETCH_USER_AGENT,
        accept: "text/html, application/xhtml+xml, text/plain;q=0.9",
        "accept-encoding": "identity",
      },
      redirect: "manual",
      signal,
    });
  } catch (error) {
    throw fetchFailure(error, hop, signal);
  }

  if (isRedirectStatus(response)) {
    const next = redirectTarget(response, hop, url);
    try {
      return assertFetchableUrl(next.href);
    } catch (error) {
      throw refusedByGuard(error, hop + 1);
    }
  }

  classifyResponseStatus(response);

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!TEXTUAL_CONTENT_TYPES.some((allowed) => contentType.startsWith(allowed))) {
    throw new ImportFailure(
      "unsupported_content_type",
      false,
      `content-type ${contentType || "unknown"} is not a text document`,
    );
  }
  let body: Uint8Array | null;
  try {
    body = await readBodyCapped(response, IMPORT_FETCH_MAX_BYTES);
  } catch (error) {
    // The answer began and its body did not arrive whole: retried, and
    // settled as `extraction_failed` once the attempts run out.
    throw new ImportFailure(
      "extraction_failed",
      true,
      withWord("URL body read failed", signal.aborted ? "timeout" : fetchFailureWord(error)),
    );
  }
  if (body === null) {
    throw new ImportFailure("content_too_large", false, "body over the size cap");
  }
  return new TextDecoder().decode(body);
}

/** Lowercased extension of a stored key / display name, "" when it has none. */
function documentExtension(ref: string): string {
  const basename = ref.split(/[/\\]/).pop() ?? "";
  const dot = basename.lastIndexOf(".");
  return dot === -1 ? "" : basename.slice(dot).toLowerCase();
}

/**
 * Read a stored document back by key and extract its text, dispatching on the
 * key's extension: `.pdf` via unpdf, `.docx` via mammoth, `.txt`/`.md` decoded
 * as UTF-8. A read-back failure is transient (the store hiccuped); a parse
 * failure — corrupt, encrypted, or mislabeled bytes — is permanent (the same
 * bytes never improve); empty text (an image-only scan, a blank file) is a
 * permanent extraction failure — never a silent empty draft. Note: pdf.js
 * (under unpdf) may detach the input buffer — safe because bytes are read
 * fresh from storage per attempt and never reused.
 */
export async function extractStoredDocumentText(
  ref: string,
  readFileBytes: (key: string) => Promise<Uint8Array>,
): Promise<string> {
  let bytes: Uint8Array;
  try {
    bytes = await readFileBytes(ref);
  } catch (error) {
    throw storedFileUnavailable(error);
  }
  return extractDocumentBytesText(bytes, documentExtension(ref), ref);
}

/**
 * The bytes→text half of {@link extractStoredDocumentText}, dispatching on an
 * EXPLICIT extension so callers whose bytes arrive from elsewhere (a
 * connector download, whose ref is an opaque provider id) reuse the same
 * parsers and the same permanent/transient classification.
 */
export function extractDocumentBytesText(
  bytes: Uint8Array,
  extension: string,
  describedAs: string,
): Promise<string> {
  return parseDocumentBytes(bytes, extension.toLowerCase(), describedAs);
}

async function parseDocumentBytes(
  bytes: Uint8Array,
  extension: string,
  describedAs: string,
): Promise<string> {
  let text: string;
  try {
    if (extension === ".pdf") {
      ({ text } = await extractText(bytes, { mergePages: true }));
    } else if (extension === ".docx") {
      ({ value: text } = await mammoth.extractRawText({ buffer: Buffer.from(bytes) }));
    } else if (extension === ".txt" || extension === ".md") {
      text = new TextDecoder("utf-8").decode(bytes);
    } else {
      // The registration gate refuses these; reaching here means a row was
      // forged or the vocabulary drifted — permanent either way.
      throw new ImportFailure(
        "unsupported_kind",
        false,
        `stored document ${describedAs} has no supported extension`,
      );
    }
  } catch (error) {
    if (error instanceof ImportFailure) throw error;
    // Corrupt, encrypted, or mislabeled bytes: the same bytes never improve.
    throw new ImportFailure(
      "no_extractable_content",
      false,
      error instanceof Error ? error.message : "document could not be parsed",
    );
  }
  if (text.trim() === "") {
    throw new ImportFailure("no_extractable_content", false, "document has no extractable text");
  }
  return text;
}

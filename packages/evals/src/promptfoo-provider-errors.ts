/**
 * Renames the provider's own wording in a Promptfoo results JSON before the
 * file lands where the workflow uploads it (ADR-0019): a call the provider
 * refused is one fixed sentence carrying one word from a closed vocabulary.
 *
 * Promptfoo marks the two places such a sentence enters the results — a row
 * whose `failureReason` is ERROR, and a grading component whose
 * `metadata.graderError` is true — and then copies it into fields of its own
 * choosing. So the sentences are collected at the marks and renamed wherever
 * they appear, in any string value at any depth.
 *
 * The same two marks also carry failures that are not a provider's: a timeout,
 * an exception from this repository's own prompt or assert code, a grader
 * reply Promptfoo could not parse. Those are what the report is for and stay
 * as they are; a marked sentence is a provider's only in the shape Promptfoo's
 * Anthropic provider gives one.
 */

/** Promptfoo's `ResultFailureReason.ERROR`. */
const FAILURE_REASON_ERROR = 2;

/** The tail Promptfoo appends to a provider's wording: the HTTP status and the provider's error type. */
const STATUS_TAIL = /, status (\d{3}), type \S+$/;

/** How Promptfoo's Anthropic provider opens the sentence it builds from a failed call. */
const PROVIDER_PREFIX = /^API (?:call )?error:/;

export const PROVIDER_ERROR_WORD = /^provider_(?:[1-5]\d\d|error)$/;

export interface RenamedResults {
  /** The input itself when nothing was collected, otherwise a rewritten copy. */
  results: unknown;
  /** Marked rows and grading components per word (`{ provider_401: 159 }`). */
  counts: Record<string, number>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wordFor(sentence: string): string {
  const status = Number(STATUS_TAIL.exec(sentence.trimEnd())?.[1]);
  return status >= 100 && status <= 599 ? `provider_${status}` : "provider_error";
}

export function providerFailureSentence(word: string): string {
  return `provider call failed (${word})`;
}

/** The provider sentences one object is marked as carrying. */
function markedSentences(node: Record<string, unknown>): string[] {
  const marked: unknown[] = [];
  if (node.failureReason === FAILURE_REASON_ERROR) {
    marked.push(node.error);
    if (isRecord(node.response)) marked.push(node.response.error);
  }
  if (isRecord(node.metadata) && node.metadata.graderError === true) marked.push(node.reason);
  return marked.filter(
    (value): value is string =>
      typeof value === "string" &&
      (PROVIDER_PREFIX.test(value) || STATUS_TAIL.test(value.trimEnd())),
  );
}

function collect(
  node: unknown,
  sentences: Map<string, string>,
  counts: Record<string, number>,
): void {
  if (Array.isArray(node)) {
    for (const item of node) collect(item, sentences, counts);
    return;
  }
  if (!isRecord(node)) return;
  const marked = markedSentences(node);
  for (const sentence of marked) sentences.set(sentence, wordFor(sentence));
  const [first] = marked;
  if (first !== undefined) {
    const word = wordFor(first);
    counts[word] = (counts[word] ?? 0) + 1;
  }
  for (const value of Object.values(node)) collect(value, sentences, counts);
}

function rename(node: unknown, ordered: readonly (readonly [string, string])[]): unknown {
  if (typeof node === "string") {
    let text = node;
    for (const [sentence, word] of ordered) {
      if (text.includes(sentence)) text = text.split(sentence).join(providerFailureSentence(word));
    }
    return text;
  }
  if (Array.isArray(node)) return node.map((item) => rename(item, ordered));
  if (!isRecord(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, rename(value, ordered)]),
  );
}

/** Never throws on a parsed JSON value; a shape it cannot read passes through unchanged. */
export function renameProviderErrors(results: unknown): RenamedResults {
  const sentences = new Map<string, string>();
  const counts: Record<string, number> = {};
  collect(results, sentences, counts);
  if (sentences.size === 0) return { results, counts };
  // Longest first, so a sentence that contains another is renamed whole.
  const ordered = [...sentences].sort(([a], [b]) => b.length - a.length);
  return { results: rename(results, ordered), counts };
}

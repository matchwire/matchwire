/**
 * IndexNow — the wire rules of the protocol, with no dependency and no I/O,
 * so every host that notifies (the app, and the hosts that copy this file)
 * agrees on them: what a key looks like, what one submission may carry, and
 * what an answer means. A key and its receipts belong to ONE host; nothing
 * here is shared state, only shape.
 *
 * A submission says "these URLs of this host changed — fetch them again".
 * It is the same request for a page that appeared, changed or went away:
 * the search engine finds out which by fetching.
 */

/** The protocol's shared endpoint; participating engines exchange what it receives. */
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";

/**
 * The retired fixed root file: once every host's key file whatever the key
 * was, so anyone could read a key there. Every host answers 404 at this path
 * whatever key it holds, and no submission names it — a host serves its key
 * under the key's own name ({@link indexNowKeyFilePath}).
 */
export const INDEXNOW_RETIRED_KEY_FILE_PATH = "/indexnow-key.txt";

/** The stem of {@link INDEXNOW_RETIRED_KEY_FILE_PATH}: fits the protocol's shape, and is never a host's key. */
const INDEXNOW_RETIRED_FILE_STEM = "indexnow-key";

/** One submission carries at most this many URLs (the protocol's limit). */
export const INDEXNOW_MAX_URLS = 10_000;

/** A key is 8 to 128 characters of `a-z`, `A-Z`, `0-9` and `-` (the protocol's rule). */
export function isIndexNowKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9-]{8,128}$/.test(value);
}

/**
 * A key a host may serve and submit with: the protocol's shape, and not the
 * stem of the retired file name — so `/indexnow-key.txt` is no host's key file
 * whatever value a deployment states.
 */
export function isIndexNowHostKey(value: unknown): value is string {
  return isIndexNowKey(value) && value !== INDEXNOW_RETIRED_FILE_STEM;
}

/**
 * Where a host serves the key `key`: a root file named after the key itself,
 * so only whoever holds the key can name the file. A key file's directory bounds
 * the URLs its key may submit, so the root covers the whole host.
 */
export function indexNowKeyFilePath(key: string): string {
  return `/${key}.txt`;
}

/** The JSON body of one submission. */
export interface IndexNowSubmission {
  host: string;
  key: string;
  keyLocation: string;
  urlList: string[];
}

function httpsUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Build one submission for the host of `origin`, or `null` when it must not
 * be sent: a key no host may serve ({@link isIndexNowHostKey}), an origin
 * that is not a bare https origin, no URL or too many, or any URL that is not
 * an https URL of that same host — one stray URL refuses the whole submission
 * rather than being dropped, so a caller can never believe it announced
 * something it did not.
 *
 * `keyLocation` is always the key's own file ({@link indexNowKeyFilePath}).
 */
export function indexNowSubmission(input: {
  origin: string;
  key: string;
  urls: readonly string[];
}): IndexNowSubmission | null {
  const origin = httpsUrl(input.origin);
  if (origin === null || origin.origin !== input.origin || !isIndexNowHostKey(input.key))
    return null;
  if (input.urls.length === 0 || input.urls.length > INDEXNOW_MAX_URLS) return null;
  const sameHost = input.urls.every((value) => httpsUrl(value)?.origin === origin.origin);
  if (!sameHost) return null;
  return {
    host: origin.host,
    key: input.key,
    keyLocation: `${origin.origin}${indexNowKeyFilePath(input.key)}`,
    urlList: [...input.urls],
  };
}

/** What the endpoint's HTTP status means for the submission. */
export type IndexNowAnswer =
  | "accepted"
  | "accepted_key_pending"
  | "rejected"
  | "unauthorized"
  | "rate_limited"
  | "server_error";

/**
 * Classify the endpoint's status: 200 took the URLs; 202 took them while the
 * key is still being verified; 400 refuses the request's shape; 403 (the key
 * is not at its location) and 422 (the URLs or the key do not belong to the
 * host) are the sender's configuration; 429 asks for a pause; anything else
 * in the 4xx range is refused as sent, and everything left over — 5xx, or a
 * status the protocol does not define — is worth another try.
 */
export function classifyIndexNowStatus(status: number): IndexNowAnswer {
  if (status === 200) return "accepted";
  if (status === 202) return "accepted_key_pending";
  if (status === 403 || status === 422) return "unauthorized";
  if (status === 429) return "rate_limited";
  if (status >= 400 && status < 500) return "rejected";
  return "server_error";
}

/** The key cases a copy of this file pins itself to: `[value, is a key]`. */
export const INDEXNOW_KEY_CASES: readonly (readonly [unknown, boolean])[] = [
  ["a1b2c3d4", true],
  ["indexnow-key-for-tests-0001", true],
  ["A".repeat(128), true],
  ["a1b2c3d", false],
  ["A".repeat(129), false],
  ["a1b2c3d4_", false],
  ["a1b2 c3d4", false],
  ["a1b2c3d4\n", false],
  ["", false],
  [undefined, false],
  [12345678, false],
];

/** The host-key cases a copy of this file pins itself to: `[value, a host may serve it]`. */
export const INDEXNOW_HOST_KEY_CASES: readonly (readonly [unknown, boolean])[] = [
  ["a1b2c3d4", true],
  ["indexnow-key-for-tests-0001", true],
  ["A".repeat(128), true],
  ["indexnow-key", false],
  ["a1b2c3d", false],
  ["A".repeat(129), false],
  ["a1b2c3d4_", false],
  ["", false],
  [undefined, false],
];

/** The status cases a copy of this file pins itself to: `[HTTP status, meaning]`. */
export const INDEXNOW_STATUS_CASES: readonly (readonly [number, IndexNowAnswer])[] = [
  [200, "accepted"],
  [202, "accepted_key_pending"],
  [400, "rejected"],
  [403, "unauthorized"],
  [422, "unauthorized"],
  [429, "rate_limited"],
  [404, "rejected"],
  [405, "rejected"],
  [500, "server_error"],
  [503, "server_error"],
  [204, "server_error"],
  [301, "server_error"],
];

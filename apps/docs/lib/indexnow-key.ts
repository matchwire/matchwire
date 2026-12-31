import { timingSafeEqual } from "node:crypto";
import {
  INDEXNOW_RETIRED_KEY_FILE_PATH,
  indexNowKeyFilePath,
  isIndexNowHostKey,
} from "./indexnow.ts";

/** The one variable that turns this host's IndexNow key file on. */
export const DOCS_INDEXNOW_KEY_VARIABLE = "MW_DOCS_INDEXNOW_KEY";

/**
 * This host's IndexNow key as the process was started with it. The value is
 * trimmed before it is judged; `malformed` says a value was given that is not
 * a key a host may serve, so the server can name the variable once — never
 * the value.
 */
export function docsIndexNowKey(env: Record<string, string | undefined>): {
  key: string | null;
  malformed: boolean;
} {
  const value = env[DOCS_INDEXNOW_KEY_VARIABLE]?.trim() ?? "";
  if (isIndexNowHostKey(value)) return { key: value, malformed: false };
  return { key: null, malformed: value !== "" };
}

/** The request target as it was sent, up to its query: never resolved, never case-folded. */
function sentPath(target: string | undefined): string {
  const sent = target ?? "";
  const query = sent.indexOf("?");
  return query === -1 ? sent : sent.slice(0, query);
}

/**
 * Whether the request names the retired fixed file. It is answered here
 * ({@link noSuchFileAnswer}) on every deployment and whatever the key is: the
 * path was once readable by anyone, and no value may make it a key file again.
 */
export function isRetiredKeyFileRequest(target: string | undefined): boolean {
  return sentPath(target) === INDEXNOW_RETIRED_KEY_FILE_PATH;
}

/**
 * Whether the request is for this host's key file: the deployment is
 * production, there is a key, and the target as sent — before any query — is
 * `/<key>.txt` byte for byte. Only that one spelling is the file: a target
 * that would resolve to it (`/a/../<key>.txt`, another case, a trailing
 * slash) is not. The key is a secret and the path carries it, so equal-length
 * candidates are compared in constant time.
 */
export function isKeyFileRequest(
  target: string | undefined,
  key: string | null,
  production: boolean,
): boolean {
  if (!production || key === null) return false;
  const sent = Buffer.from(sentPath(target), "utf8");
  const own = Buffer.from(indexNowKeyFilePath(key), "utf8");
  return sent.length === own.length && timingSafeEqual(sent, own);
}

/**
 * How many times a target is unfolded while it is searched for the key. Next
 * decodes a path once, and once more what its image endpoint is asked to
 * fetch; eight is beyond any of it, and bounds the work.
 */
const DECODE_ROUNDS = 8;

/**
 * One unfolding of a target, by the two ways a URL's text is rewritten
 * without its meaning changing, in this order: percent-decoding, then the
 * removal of tab, line feed and carriage return that URL parsing starts with
 * — which is how a key split by one of them is whole again where Next parses
 * a URL it was handed.
 */
function unfolded(text: string): string {
  return text
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/[\t\n\r]/g, "");
}

/** Whether `text` holds `key` at any offset; every window is compared, each in constant time. */
function holds(text: string, key: Buffer): boolean {
  // A request target is bytes, one per character, and stays so decoded below.
  const bytes = Buffer.from(text, "latin1");
  let found = 0;
  for (let at = 0; at + key.length <= bytes.length; at += 1)
    found |= Number(timingSafeEqual(bytes.subarray(at, at + key.length), key));
  return found === 1;
}

/**
 * Whether the request target carries the key: the key is in it — path or
 * query — as sent, or after any of up to {@link DECODE_ROUNDS} unfoldings
 * ({@link unfolded}: percent-decoded, then stripped of tab and newline). That
 * Next neither renders an unknown path into a page nor copies or logs it is
 * this app's settings (docs/decisions/0256, 0258), not Next's nature, and the
 * key does not rest on them. So a process that holds
 * a key hands Next no target that carries it: every such request that is not
 * the key file itself is answered here ({@link noSuchFileAnswer}), on every
 * deployment. Only someone who already holds the key can send one. Nothing
 * else is covered: a rewriting of another kind, the two applied in another
 * order, a deeper nesting.
 */
export function carriesKey(target: string | undefined, key: string | null): boolean {
  if (key === null) return false;
  const wanted = Buffer.from(key, "latin1");
  let text = target ?? "";
  for (let round = 0; round <= DECODE_ROUNDS; round += 1) {
    if (holds(text, wanted)) return true;
    const next = unfolded(text);
    if (next === text) return false;
    text = next;
  }
  return false;
}

type KeyAnswer = { status: number; headers: Record<string, string>; body: string };

/** Out of every index and every cache: the key file's URL is the key. */
const PRIVATE = { "X-Robots-Tag": "noindex", "Cache-Control": "private, no-store" };

/**
 * No such file, with no body and whatever the method: the answer at the
 * retired fixed path, and to a target that carries the key without being the
 * key file ({@link carriesKey}).
 */
export function noSuchFileAnswer(): KeyAnswer {
  return { status: 404, headers: { ...PRIVATE }, body: "" };
}

/**
 * The key file ({@link isKeyFileRequest} held): the key and nothing else, as
 * plain text with no trailing newline. HEAD carries the GET headers; the
 * caller drops the body.
 */
export function keyFileAnswer(method: string | undefined, key: string): KeyAnswer {
  if (method !== "GET" && method !== "HEAD")
    return { status: 405, headers: { ...PRIVATE, Allow: "GET, HEAD" }, body: "" };
  return {
    status: 200,
    headers: { ...PRIVATE, "Content-Type": "text/plain; charset=utf-8" },
    body: key,
  };
}

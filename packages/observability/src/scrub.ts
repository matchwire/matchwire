/**
 * Deterministic PII and secret scrubbing for Sentry events.
 *
 * Browser-safe by construction: this module (the `@matchwire/observability/scrub`
 * subpath) imports nothing — no OTel, no Node builtins — so the web client
 * bundle can wire it into its init's hooks without dragging server code in.
 *
 * Pattern policy: high-precision, deterministic patterns only — email
 * addresses, phone numbers (contiguous E.164 and Japanese domestic forms), and
 * matchwire's own secret token prefixes. Free-text PII (names, resume prose)
 * and separator-formatted foreign numbers cannot be detected
 * deterministically; that residual risk is killed upstream by the record-off
 * telemetry default (see `telemetrySettings()` and ADR-0020's PII posture).
 *
 * Request policy: what an SDK derives from an incoming request — the event's
 * `request` block, and the span attributes it copies request headers into — is
 * not pattern-scrubbed but reduced to an allow-list. Inside the block and
 * inside the header-attribute prefix, a name this module does not list is
 * dropped, so a key the SDK adds there later never passes by default. A value
 * the list keeps is a string of the event like any other: the rules for every
 * string — the two cuts and the URL rule — read it, the `url` key takes the
 * named reading besides, and the text patterns do not (ADR-0020).
 *
 * URL policy: a URL on an event keeps its scheme, host and path; the record of
 * a call to another host keeps scheme and host only. Credentials, the query
 * string and the fragment are removed — by shape in every string of the event, and by name in the few
 * places a URL carries no shape ({@link URL_DATA_KEYS},
 * {@link QUERY_DATA_KEYS}). Of the path, a segment that carries a secret is
 * replaced by its name in the route pattern ({@link SECRET_PATH_PATTERNS});
 * every other segment, ids included, stays as it was written — but for a path
 * that holds a suffixed pattern's name only once a URL parser has resolved it,
 * which is written resolved. The record of a
 * call the process made to another host — a breadcrumb under one of
 * {@link OUTGOING_BREADCRUMB_CATEGORIES}, a span (the trace context of a
 * transaction rooted in the call included) with the op `http.client`, holding
 * a URL whose host is not the host of the event's request URL — keeps
 * the scheme and host of its destination and nothing of the path, in every
 * one of its strings and by name ({@link OUTGOING_PATH_KEYS}): the host says
 * which service the call went to, and the path is the destination's to name.
 * The one exception to the shape rule is a string the text patterns apply to
 * as well and the rules are still changing at their eighth round: it becomes
 * the marker, whole (ADR-0020).
 *
 * Failed-query policy: the text the ORM gives a failed statement keeps the
 * statement and loses everything behind its argument label, whatever the
 * arguments look like and however the text was printed — in every string of
 * the event. The exceptions chained to such a text keep, of what they quote,
 * only the schema names a kind word introduces ({@link NAMED_QUOTE_KINDS});
 * the rest of the text is removed from the first other quote on (ADR-0020).
 *
 * Model-call policy: an entry of `exception.values` whose type starts with
 * `AI_` — the name every error of the model-call SDK carries — keeps its type,
 * stack and mechanism and loses its text, and so does every entry chained
 * beneath it, as a `cause` or as one attempt of a retried call. The text of
 * such an error is the provider's own wording, which can quote the key or the
 * text that was sent, or a copy of the answer it could not read: a resume, a
 * posting, a model's writing about a person — prose with no shape to read.
 * No part of it is kept, since where the SDK's words end and the provider's
 * start differs by type and by release (ADR-0020).
 *
 * Element policy: the string a browser SDK writes for an element of the page
 * keeps the element's tag, id and classes and ends at its first attribute —
 * in every string of the event, wherever the SDK put it. An attribute's value
 * is text the page shows or reads out, a person's name or a company's among
 * it, and has no end to read (ADR-0020).
 *
 * Header policy: the trace record of an envelope's header, which a server's SDK
 * copies from the incoming request's `baggage` header — every `sentry-` key,
 * name and value unverified — is rebuilt on a server from the sender's own
 * release, environment and public key ({@link ENVELOPE_TRACE_OWN_KEYS}) and
 * the keys whose values have a closed shape ({@link ENVELOPE_TRACE_SHAPES}),
 * each kept only when the received value fits. Every other key is dropped: a
 * free-text field there is the request's to write (ADR-0020).
 */

const REDACTED = "[REDACTED]";

/**
 * What follows the local part of an email address: `@`, then words joined by
 * one or more dots. Read here up to the first dot and the word after it — the
 * least an address has. Sticky — matched only at the `@` it is pointed at.
 */
const EMAIL_TAIL = /@[\w-]+\.[\w-]+/y;

/** One more dot and word of that tail. Sticky. */
const EMAIL_TAIL_WORD = /\.[\w-]+/y;

/** A character the local part of an email address is made of. */
const EMAIL_LOCAL_CHAR = /[\w.+-]/;

/**
 * Where the tail of the address whose `@` is at `at` ends, or -1 when no tail
 * starts there. The words after the first dot are read one at a time, not by
 * one repeating expression, so a tail of any number of words is read.
 */
function emailTailEnd(value: string, at: number): number {
  EMAIL_TAIL.lastIndex = at;
  if (!EMAIL_TAIL.test(value)) return -1;
  let end = EMAIL_TAIL.lastIndex;
  EMAIL_TAIL_WORD.lastIndex = end;
  while (EMAIL_TAIL_WORD.test(value)) end = EMAIL_TAIL_WORD.lastIndex;
  return end;
}

/**
 * Replace every email address — a run of local-part characters, then the
 * tail {@link emailTailEnd} reads — with the marker. The address is read from
 * its `@`: the local part backward, as far as its characters reach and never
 * into the address redacted just before, then the tail forward. An `@` with
 * no local-part character in front of it is left alone, its tail unread.
 *
 * The redacted ranges are those a left-to-right search for the whole address
 * finds. Read this way, no character is read more than a fixed number of
 * times: neither a local part nor a tail holds an `@`, so no two local parts
 * overlap and no two tails do.
 */
function redactEmails(value: string): string {
  let out = "";
  let end = 0;
  for (let at = value.indexOf("@"); at !== -1; at = value.indexOf("@", at + 1)) {
    let start = at;
    while (start > end && EMAIL_LOCAL_CHAR.test(value.charAt(start - 1))) start--;
    if (start === at) continue;
    const tailEnd = emailTailEnd(value, at);
    if (tailEnd === -1) continue;
    out += value.slice(end, start) + REDACTED;
    end = tailEnd;
  }
  return out + value.slice(end);
}

/**
 * General E.164, contiguous form: +14155552671 (`+`, then 2-15 digits with no
 * leading zero — the shape verified numbers carry through accounts). Bounded
 * on both sides so digit runs, 16+-digit strings, and `C++11` stay untouched.
 */
const E164_CONTIGUOUS = /(?<![\d+])\+[1-9]\d{1,14}(?!\d)/g;

/**
 * Scrub patterns, applied in order after {@link redactEmails} within each pass
 * of {@link scrubText}. The lookaround-bounded patterns are context-sensitive:
 * a replacement can expose a match the same pass already scanned past (a
 * boundary created by the marker, or a digit run truncated mid-way), so the
 * list alone does not finish a pass — {@link finishRuns} takes what the
 * markers exposed, and the repeat in {@link scrubText} is what guarantees
 * idempotence, property-tested in scrub.test.ts.
 */
const PATTERNS: RegExp[] = [
  // Japanese phone numbers, international form: +81 3-1234-5678 / +81-90-1234-5678.
  // Must run before the general E.164 pattern, which would otherwise eat the
  // bare +81 prefix and leak the separated remainder.
  /\+81[-\s]?\d{1,4}(?:[-\s]?\d{2,4}){2}/g,
  E164_CONTIGUOUS,
  // Japanese phone numbers, domestic hyphenated form: 03-1234-5678 / 090-1234-5678.
  /0\d{1,4}-\d{1,4}-\d{4}/g,
  // Japanese phone numbers, domestic unhyphenated 11-digit form: 09012345678
  // (050/060/070/080/090 ranges). 10-digit landline forms are indistinguishable
  // from 10-digit numeric ids and deliberately pass through.
  /(?<!\d)0[5-9]0\d{8}(?!\d)/g,
  // matchwire secret tokens: every `mw_<kind>_` spelling (webhook secrets,
  // and whatever keys an edition issues — the core names no kind).
  /\bmw_[a-z]+_[A-Za-z0-9_-]+/g,
];

/**
 * What a redaction exposes right behind itself: the contiguous E.164 shape or
 * a token, read without its left bound — the marker just written is what now
 * stands to its left. Sticky.
 */
const RUN_NEXT = /\+[1-9]\d{1,14}(?!\d)|mw_[a-z]+_[A-Za-z0-9_-]+/y;

/**
 * The last step of a pass: redact every {@link E164_CONTIGUOUS} match the
 * pattern list left or exposed, and after each one keep redacting for as long
 * as a {@link RUN_NEXT} shape starts right where the last redaction ended.
 * One marker per match. These two shapes are the only ones a marker can
 * expose to a later pass, and they do not overlap, so taking them left to
 * right here redacts the ranges the repeat would reach one pass at a time.
 */
function finishRuns(value: string): string {
  let out = "";
  let end = 0;
  E164_CONTIGUOUS.lastIndex = 0;
  for (let head = E164_CONTIGUOUS.exec(value); head !== null; head = E164_CONTIGUOUS.exec(value)) {
    out += value.slice(end, head.index);
    RUN_NEXT.lastIndex = E164_CONTIGUOUS.lastIndex;
    // One marker for the match itself, then one per shape that follows it.
    do {
      out += REDACTED;
      end = RUN_NEXT.lastIndex;
    } while (RUN_NEXT.test(value));
    // The search for the next run resumes behind this one.
    E164_CONTIGUOUS.lastIndex = end;
  }
  return out + value.slice(end);
}

/**
 * Replace emails, phone numbers (contiguous E.164 and Japanese domestic
 * forms), and every `mw_<kind>_*` token with `[REDACTED]`. Deterministic
 * and idempotent: `scrubText(scrubText(x))` === `scrubText(x)` for all inputs.
 * Ordinary text passes through unchanged.
 *
 * One pass redacts the email addresses, applies the pattern list, then
 * finishes the runs the markers exposed; passes repeat until the string stops
 * changing. With the runs finished inside the pass, the pass after it is
 * expected to change nothing — the repeat stays so that a shape this
 * reasoning missed costs another pass, never an unredacted match.
 * Termination: every match contains a digit, `@`, or `mw_`; the marker
 * contains none of them and its bracket-delimited edges cannot combine with
 * neighbors to form one, so each rewriting pass strictly decreases the count
 * of those tokens and the loop reaches a fixed point in finitely many passes.
 */
export function scrubText(value: string): string {
  let out = value;
  for (;;) {
    let next = redactEmails(out);
    for (const pattern of PATTERNS) next = next.replace(pattern, REDACTED);
    next = finishRuns(next);
    if (next === out) return out;
    out = next;
  }
}

/** Everything from the first `?` or `#` on is removed. */
function cutUrl(value: string): string {
  const end = value.search(/[?#]/);
  return end === -1 ? value : value.slice(0, end);
}

/**
 * A URL-shaped part of a string: an absolute URL anywhere, or a word that
 * starts with `/` — at the start of the string or right after whitespace, a
 * quote, `(` or `=`. Either one runs to the next whitespace or quote. The
 * scheme is the whole run of scheme characters before `://`, whatever the run
 * starts with (a digit or a dot glued to the URL included), and is anchored at
 * the start of that run, so a long run without `://` is read once, not once
 * per character.
 */
const URL_SHAPED = /(?:(?<![A-Za-z0-9+.-])[A-Za-z0-9+.-]+:\/\/|(?<![^\s"'`(=])\/)[^\s"'`]*/g;

/** The part of a URL between `//` and the first `/` after it. */
const AUTHORITY = /^((?:[A-Za-z0-9+.-]+:)?\/\/)([^/]*)/;

/**
 * The route patterns whose `:name` segment carries a secret — a value that
 * opens something by being known. In a URL whose path starts with one of
 * them, that segment is replaced by its `:name`, so the URL reads as the
 * route. Every other route parameter is an id and stays (ADR-0020). The list
 * holds the secret paths the app answers today and the retired ones a link
 * already mailed can still name: such a request reaches the catch-all with
 * the value in its URL. It is held complete by a test that walks the route
 * table and the auth library's endpoints beside a table of the retired paths.
 *
 * The replacement reads a path as it was spelled, and a server hands its
 * router the path a URL parser resolved. The web server closes that gap at
 * its own door, not here: a request target that only resolves to a path with
 * one of these segments is refused before the app
 * (`apps/web/server-secret-path.ts`, through {@link holdsSecretSegment}),
 * and so is one whose secret segment holds a `'`, where a URL ends for this
 * module. A secret path is then answered only under a spelling the parser
 * leaves as it is and this module replaces the secret segment of. A spelling
 * answered 404, the refused ones included, is still written as it was sent.
 *
 * A `:name` may carry a fixed suffix (`:indexNowKey.txt`): the secret is then
 * the part of the segment in front of the suffix, and the segment is read as
 * the pattern's only when that part has the shape {@link SECRET_STEM_SHAPES}
 * gives the name — the scrubber knows no key, so it replaces by shape, on
 * every deployment alike. A pattern that is one such segment and nothing else
 * is read at every segment of a path, not only at its head, and on the path
 * as a URL parser resolves it as well as on the path as spelled. This is a
 * second net, not the guarantee: the web server refuses a request target
 * that only resolves to the key file (`apps/web/server-root-text-file.ts`),
 * so the one spelling answered with the key is the plain one this replaces.
 */
export const SECRET_PATH_PATTERNS: readonly string[] = Object.freeze([
  "/org/invite/:token",
  "/api/auth/reset-password/:token",
  "/api/org-auth/reset-password/:token",
  "/:indexNowKey.txt",
]);

/**
 * The shape of the secret in front of a suffixed `:name`'s suffix, by name,
 * read on the segment with its percent-escapes decoded. `indexNowKey`: the
 * protocol's key — 8 to 128 letters, digits and `-`. A file whose name merely
 * has that shape (`/security.txt`) is replaced as well; a shorter one
 * (`/robots.txt`, `/llms.txt`) is not.
 */
export const SECRET_STEM_SHAPES: Readonly<Record<string, RegExp>> = Object.freeze({
  indexNowKey: /^[A-Za-z0-9-]{8,128}$/,
});

/** One segment of a pattern: fixed, or a `:name` with the suffix behind it (empty for a whole-segment secret). */
type PatternPart = { fixed: string } | { name: string; suffix: string };

function patternPart(part: string): PatternPart {
  if (!part.startsWith(":")) return { fixed: part };
  const dot = part.indexOf(".");
  return dot === -1
    ? { name: part, suffix: "" }
    : { name: part.slice(0, dot), suffix: part.slice(dot) };
}

/** Each pattern as its segments, without the leading `/`. */
const SECRET_PATHS = SECRET_PATH_PATTERNS.map((pattern) =>
  pattern.slice(1).split("/").map(patternPart),
);

/** `segment` with its percent-escapes decoded, or as written when they do not decode. */
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Whether `segment` is one the secret part of a pattern takes. A whole-segment
 * secret takes any segment that holds something. A suffixed one takes a
 * segment whose text — redaction markers left out, percent-escapes decoded,
 * the way the router reads it — is a stem of the name's shape, then the
 * suffix without regard to case, then nothing or anything that is not a
 * letter or a digit: a further extension (a data request's `.data`), or the
 * punctuation a sentence puts behind a URL.
 */
function holdsSecret(segment: string | undefined, part: { name: string; suffix: string }): boolean {
  if (!segment) return false;
  if (part.suffix === "") return true;
  const text = decoded(segment.split(REDACTED).join(""));
  const dot = text.indexOf(".");
  if (dot === -1) return false;
  const rest = text.slice(dot).toLowerCase();
  if (!rest.startsWith(part.suffix)) return false;
  if (/^[a-z0-9]/.test(rest.slice(part.suffix.length))) return false;
  return SECRET_STEM_SHAPES[part.name.slice(1)]?.test(text.slice(0, dot)) ?? false;
}

/** A secret segment as it is written once replaced: the name, the suffix, and the markers it held behind them. */
function maskedSegment(segment: string, part: { name: string; suffix: string }): string {
  const pieces = segment.split(REDACTED);
  return (
    (pieces.join("") === "" ? "" : part.name + part.suffix) + REDACTED.repeat(pieces.length - 1)
  );
}

/** The patterns that are one suffixed segment and nothing else: read at every segment of a path. */
const SUFFIXED_PARTS = SECRET_PATHS.flatMap((pattern) => {
  const [only] = pattern;
  return pattern.length === 1 && only !== undefined && "name" in only && only.suffix !== ""
    ? [only]
    : [];
});

/** The patterns read at the head of a path: every other one. */
const HEAD_PATHS = SECRET_PATHS.filter(
  (pattern) => !(pattern.length === 1 && SUFFIXED_PARTS.includes(pattern[0] as never)),
);

/** `segment` replaced when a suffixed pattern takes it, or as it is. */
function maskSuffixed(segment: string): string {
  const part = SUFFIXED_PARTS.find((candidate) => holdsSecret(segment, candidate));
  return part === undefined ? segment : maskedSegment(segment, part);
}

/**
 * `path` as a URL parser leaves it — dot segments resolved, `\` read as `/`
 * — or `undefined` should it not parse. A path written without its leading
 * `/` is resolved as if it had one, and that one is taken off again.
 */
function resolvedPath(path: string): string | undefined {
  const rooted = path.startsWith("/");
  try {
    const { pathname } = new URL(`http://h.invalid${rooted ? "" : "/"}${path}`);
    return rooted ? pathname : pathname.slice(1);
  } catch {
    return undefined;
  }
}

/**
 * `path` with every segment a suffixed pattern takes replaced. The path is
 * read twice. First as a URL parser resolves it ({@link resolvedPath}):
 * `/a/../<key>.txt`, or the name behind a `\`, resolves to the key file, so
 * when the resolved path holds such a segment the resolved path is what is
 * written, replaced — its other segments as the parser leaves them, not as
 * they were spelled. Otherwise as it is spelled,
 * segment by segment — the name in a path the server resolves to something
 * else is replaced all the same.
 */
function maskSuffixedSegments(path: string): string {
  if (SUFFIXED_PARTS.length === 0) return path;
  const resolved = resolvedPath(path);
  const read = resolved?.split("/").some((segment) => maskSuffixed(segment) !== segment)
    ? (resolved ?? path)
    : path;
  return read.split("/").map(maskSuffixed).join("/");
}

/**
 * `path` with the secret segment of the pattern it starts with replaced by the
 * pattern's `:name`. Segments are
 * what `/` separates; a fixed segment is
 * compared without regard to case, the way the router matches it, and keeps
 * its own spelling. The secret segment is replaced whole, up to the next `/`
 * or the end, and what follows the pattern is kept. A path that ends before
 * the secret segment, or holds nothing in it, is left as it is. A path written
 * without its leading `/` is read the same way. Redaction markers in the
 * segment — a rule that ends a string writes one right behind a URL — stay
 * behind the `:name`, and a segment that holds nothing else is left as it
 * is: a marker is no secret, and a rule that removed one would change its own
 * result when applied again. The suffixed patterns are read first, at every
 * segment ({@link maskSuffixedSegments}), whichever head pattern the path
 * then starts with.
 */
function maskSecretPath(spelled: string): string {
  // `path` in the text above is `spelled` once the suffixed patterns have read it.
  const path = maskSuffixedSegments(spelled);
  const segments = path.split("/");
  const first = path.startsWith("/") ? 1 : 0;
  for (const pattern of HEAD_PATHS) {
    const matches = pattern.every((part, index) => {
      const segment = segments[first + index];
      return "fixed" in part ? segment?.toLowerCase() === part.fixed : holdsSecret(segment, part);
    });
    if (!matches) continue;
    return segments
      .map((segment, at) => {
        const part = pattern[at - first];
        return part === undefined || "fixed" in part ? segment : maskedSegment(segment, part);
      })
      .join("/");
  }
  return path;
}

/**
 * Whether `path` — a path as a URL parser leaves it — holds a segment
 * {@link SECRET_PATH_PATTERNS} replaces. For a server to refuse a request
 * target that only resolves to such a path: the list stays the one place
 * that says which paths carry a secret.
 */
export function holdsSecretSegment(path: string): boolean {
  return maskSecretPath(path) !== path;
}

function stripUrl(url: string): string {
  const cut = cutUrl(url);
  const [lead = "", scheme = "", authority = ""] = AUTHORITY.exec(cut) ?? [];
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return scheme + host + maskSecretPath(cut.slice(lead.length));
}

/**
 * A path written without its leading `/`, at the start of a string: the run
 * up to the first whitespace or quote, where a URL-shaped part ends. A run
 * that starts with `/` is the shape rule's to read.
 */
const RELATIVE_PATH = /^[^\s"'`/][^\s"'`]*/;

/**
 * Reduce every URL-shaped part of `value` to scheme, host and path:
 * credentials (between `//` and `@`), the query string and the fragment are
 * removed, and a secret segment of the path is replaced by its name
 * ({@link SECRET_PATH_PATTERNS}). Text that is not URL-shaped — a `?` in
 * prose, a SQL placeholder, a word with a `/` inside it — is left as it is.
 * Idempotent: a reduced URL starts where it started and holds nothing left to
 * remove.
 *
 * Two readings are deliberate. Credentials are recognised where a URL parser
 * reads them — before the first `/`, `?` or `#` — so a password holding one
 * of those raw is not. And a URL-shaped part ends at whitespace or a quote, so
 * what follows a raw space inside a query is ordinary text to this rule.
 */
export function stripUrls(value: string): string {
  return value.replace(URL_SHAPED, stripUrl);
}

/** What the ORM starts the text of a failed statement with. */
const FAILED_QUERY = "Failed query: ";

/** The label the ORM writes in front of the statement's arguments. */
const PARAMS_LABEL = "params: ";

/**
 * Where the arguments of a failed statement start in `value`: right behind the
 * first {@link PARAMS_LABEL} after the first {@link FAILED_QUERY}, or -1 when
 * `value` holds no such text. The ORM writes the label at the head of a line,
 * but that is not required here: a logger prints a nested error with its
 * lines indented and a long string in pieces, each of which puts something
 * else in front of the label. A statement that holds the label itself loses
 * its tail — the direction that keeps no argument.
 */
function failedQueryParamsStart(value: string): number {
  const query = value.indexOf(FAILED_QUERY);
  if (query === -1) return -1;
  const label = value.indexOf(PARAMS_LABEL, query + FAILED_QUERY.length);
  return label === -1 ? -1 : label + PARAMS_LABEL.length;
}

/**
 * Replace the arguments of a failed statement, and everything after them to
 * the end of `value`, with one marker. The argument list has no end to read:
 * its values are joined by commas and may hold commas, line feeds and this
 * very label, and what a log line appends behind it (the error's properties,
 * its cause, the server's detail) quotes the same values. The statement in
 * front of the label is kept. Text with no such list, a list with nothing
 * behind its label and a list already replaced are left as they are, so the
 * rule is idempotent.
 */
export function cutFailedQueryParams(value: string): string {
  const start = failedQueryParamsStart(value);
  if (start === -1 || start === value.length) return value;
  return value.slice(0, start) + REDACTED;
}

/**
 * The kind words after which a server message names a part of the schema in
 * double quotes — the only quotes {@link cutUnnamedQuotes} keeps.
 */
export const NAMED_QUOTE_KINDS: readonly string[] = Object.freeze([
  "column",
  "constraint",
  "function",
  "index",
  "relation",
  "schema",
  "sequence",
  "table",
  "type",
]);

/**
 * A quote character: the three a keyboard has, and the typographic ones a
 * server message in another language quotes its values with.
 */
const ANY_QUOTE = /["'`«»‹›“”„‟‘’‚‛「」『』]/g;

/**
 * A double-quoted identifier right behind a whole kind word and one space.
 * Sticky — matched only at the quote it is pointed at.
 */
const NAMED_QUOTE = new RegExp(
  `(?<=(?<![A-Za-z0-9_])(?:${NAMED_QUOTE_KINDS.join("|")}) )"[A-Za-z_][A-Za-z0-9_$.]*"`,
  "y",
);

/**
 * Keep `value` up to its first quote that is not a {@link NAMED_QUOTE} and
 * replace the rest with one marker: a server message quotes the values it was
 * given and the schema names it refers to the same way, and only a name is
 * introduced by a kind word and shaped like an identifier. A value that
 * imitates a name still opens with its own quote first. Text with no quote is
 * left as it is; the marker holds none, so the rule is idempotent. Each quote
 * is read once.
 */
function cutUnnamedQuotes(value: string): string {
  ANY_QUOTE.lastIndex = 0;
  for (let quote = ANY_QUOTE.exec(value); quote !== null; quote = ANY_QUOTE.exec(value)) {
    NAMED_QUOTE.lastIndex = quote.index;
    if (!NAMED_QUOTE.test(value)) return value.slice(0, quote.index) + REDACTED;
    ANY_QUOTE.lastIndex = NAMED_QUOTE.lastIndex;
  }
  return value;
}

/**
 * Where an attribute starts in the string an SDK writes for an element
 * (`button#save.primary[aria-label="…"][type="button"] > span`): `[`, the
 * attribute's name, `="`. The name is any run without whitespace, a bracket,
 * `=` or a quote, so the attributes the SDK reads today, one it reads later
 * and one an option adds are all the same shape. A bracket of a class name
 * (`w-[200px]`, `data-[state=open]:flex`), an index and a printed array hold
 * no `="` behind a name and are not read as one.
 */
const ATTRIBUTE_OPENING = /\[[^\s[\]="'`]+="/;

/**
 * Replace the first attribute of an element's string, and everything after it
 * to the end of `value`, with one marker. The value has no end to read: the
 * SDK quotes it without escaping, so it may hold `"]`, `>`, a line feed and
 * the opening of another attribute, and whatever tried to find where the
 * element ends would keep a part of some value. What stands in front — the
 * tag, the id and the classes of the element, and of the ancestors written
 * before it — is kept. Text with no such opening is left as it is; the marker
 * holds none and completes none, so the rule is idempotent. No character is
 * read more than a fixed number of times: a name holds no `[`, so no two
 * attempts to read one overlap.
 */
export function cutElementAttributes(value: string): string {
  const start = value.search(ATTRIBUTE_OPENING);
  return start === -1 ? value : value.slice(0, start) + REDACTED;
}

/** The two rules that end a string: the arguments of a failed statement, then the first attribute of an element. */
function cutTails(value: string): string {
  return cutElementAttributes(cutFailedQueryParams(value));
}

/**
 * The rules for every string of an event: {@link cutFailedQueryParams},
 * {@link cutElementAttributes} and {@link stripUrls}. The cuts run first, so
 * no argument and no attribute value is read as part of a URL — the URL rule
 * would replace a secret segment that holds an attribute's opening and leave
 * the value behind it — and once more behind the URL rule, whose removals can
 * close the gap in front of a label or inside an opening; a third turn has
 * nothing left to change, which makes the whole idempotent.
 */
function scrubAnyString(value: string): string {
  return cutTails(stripUrls(cutTails(value)));
}

/**
 * A value that is a URL by the name of its field: cut at the first `?` or
 * `#`, and read for a secret segment where the shape rule does not reach —
 * a path written without its leading `/`. The rules for every string then
 * read the result once more: a replaced segment can have held the `(`, the
 * `=` or the scheme a URL started behind, and what that URL held is read
 * from the replacement on — credentials and a secret segment of its own,
 * whose removal can close the opening of an attribute. Without that turn a
 * second pass would change the first one's result.
 */
function cutNamedUrl(value: string): string {
  return scrubAnyString(cutUrl(value).replace(RELATIVE_PATH, (path) => maskSecretPath(path)));
}

/** How many rounds of its rules {@link scrubString} takes before it gives up on a string. */
const JOINT_ROUNDS = 8;

/**
 * {@link cutFailedQueryParams}, {@link cutElementAttributes},
 * {@link stripUrls} and {@link scrubText} to their joint fixed point, for the
 * strings the text patterns apply to: a marker written by one rule can
 * complete a shape another reads (a redaction that closes the gap before a
 * `?`), so one round of each is not idempotent. The cuts lead every round, so
 * what stands behind a label or an opening the round starts with reaches
 * neither the URL rule nor the patterns, and the attribute cut reads what the
 * URL rule leaves before the patterns do: on a string no rule has read yet,
 * a pattern can rewrite the name of an opening the URL rule has just closed,
 * and the value behind it would stay.
 * A string the rules are still changing at round {@link JOINT_ROUNDS} is not
 * read any further: it becomes the marker, whole. That bounds the rounds
 * whatever the string holds, and the result is a fixed point either way — no
 * rule changes the marker.
 */
function scrubString(value: string): string {
  let out = value;
  for (let round = 0; round < JOINT_ROUNDS; round++) {
    const next = scrubText(cutElementAttributes(stripUrls(cutTails(out))));
    if (next === out) return out;
    out = next;
  }
  return REDACTED;
}

/**
 * Structural subset of a Sentry event — the string-bearing fields we scrub.
 * Declared locally (not imported from a Sentry SDK) to keep this module
 * dependency-free; Sentry's `ErrorEvent` satisfies it structurally.
 */
export interface ScrubbableEvent {
  message?: unknown;
  transaction?: unknown;
  exception?: unknown;
  breadcrumbs?: unknown[];
  extra?: Record<string, unknown>;
  request?: unknown;
  contexts?: unknown;
  spans?: unknown;
}

/** The only keys of an event's `request` block that survive scrubbing. */
export const REQUEST_KEYS: readonly string[] = Object.freeze(["method", "url", "headers"]);

/**
 * The only `request.headers` names that survive, matched case-insensitively:
 * what an operator reads when diagnosing a failure (which client, which
 * format and size, which host). Everything else — a name not listed here
 * included — is dropped.
 */
export const REQUEST_HEADER_NAMES: readonly string[] = Object.freeze([
  "accept",
  "accept-language",
  "content-length",
  "content-type",
  "host",
  "user-agent",
]);

/** Span attributes the SDK copies request headers into, one key per header. */
const HEADER_ATTRIBUTE_PREFIX = "http.request.header.";

/** Span attributes the SDK derives, under its own name, from a header outside the allow-list. */
const HEADER_DERIVED_ATTRIBUTES: readonly string[] = ["http.client_ip"];

/**
 * Keys of a `data` record — on the trace context, a span or a breadcrumb —
 * whose value is a URL whatever it looks like: cut at the first `?` or `#`,
 * and read for a secret path segment, even when written relative, where the
 * shape rule does not reach.
 */
export const URL_DATA_KEYS: readonly string[] = Object.freeze([
  "url",
  "http.url",
  "http.target",
  "url.full",
  "from",
  "to",
]);

/**
 * Keys of the same `data` records that hold only a query string or a
 * fragment: dropped. A deny-list — a name the SDK adds later passes until it
 * is listed (ADR-0020).
 */
export const QUERY_DATA_KEYS: readonly string[] = Object.freeze([
  "http.query",
  "url.query",
  "http.fragment",
  "url.fragment",
]);

/**
 * The categories under which the SDKs write the breadcrumb of a call the
 * process made: Node's, and the browser's two.
 */
export const OUTGOING_BREADCRUMB_CATEGORIES: readonly string[] = Object.freeze([
  "http",
  "fetch",
  "xhr",
]);

/** The op under which both SDKs write the span of a call the process made. */
const OUTGOING_SPAN_OP = "http.client";

/**
 * Keys of an outgoing record's `data` that hold the destination's path and
 * nothing else — no host to tell whose path it is. Dropped from the record of
 * a call to another host. A deny-list, like {@link QUERY_DATA_KEYS}: a name
 * the SDK adds later passes until it is listed, unless its value starts with
 * `/`, which the word rule of that record reduces (ADR-0020).
 */
export const OUTGOING_PATH_KEYS: readonly string[] = Object.freeze(["url.path", "http.target"]);

/**
 * The key under which the name of the transaction in flight travels outside an
 * event: in the `data` of a span sent on its own, and in the trace record of
 * an envelope header.
 */
const TRANSACTION_DATA_KEY = "transaction";

/** The transaction name of a navigation that changed nothing but the query, on an event with no request URL. */
export const QUERY_ONLY_TRANSACTION = "(query-only navigation)";

export interface ScrubEventOptions {
  /**
   * Remove the `request` block instead of reducing it — for a process whose
   * events cannot be attributed to the request that raised them.
   */
  dropRequest?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowListRequest(request: unknown): Record<string, unknown> | undefined {
  if (!isRecord(request)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const key of REQUEST_KEYS) {
    if (!Object.hasOwn(request, key)) continue;
    const value = request[key];
    if (key !== "headers") {
      kept[key] = key === "url" && typeof value === "string" ? cutNamedUrl(value) : value;
    } else if (isRecord(value)) {
      kept.headers = Object.fromEntries(
        Object.entries(value).filter(([name]) => REQUEST_HEADER_NAMES.includes(name.toLowerCase())),
      );
    }
  }
  return kept;
}

function isAllowedAttribute(key: string): boolean {
  if (HEADER_DERIVED_ATTRIBUTES.includes(key)) return false;
  if (!key.startsWith(HEADER_ATTRIBUTE_PREFIX)) return true;
  // The SDK spells a header name in an attribute key lower-cased, `-` as `_`,
  // so a header literally named with `_` (`accept_language`) is
  // indistinguishable here from its allow-listed twin and passes.
  const header = key.slice(HEADER_ATTRIBUTE_PREFIX.length).toLowerCase().replaceAll("_", "-");
  return REQUEST_HEADER_NAMES.includes(header);
}

/** A span (or the trace context) with its `data` reduced; the same object when nothing is dropped. */
function allowListSpanData(span: unknown): unknown {
  if (!isRecord(span) || !isRecord(span.data)) return span;
  const entries = Object.entries(span.data);
  const kept = entries.filter(([key]) => isAllowedAttribute(key));
  return kept.length === entries.length ? span : { ...span, data: Object.fromEntries(kept) };
}

/**
 * A span, the trace context or a breadcrumb with the URLs in its `data`
 * reduced by name: query-only keys dropped, URL keys cut. The same object when
 * nothing changes.
 */
function reduceUrlData(holder: unknown): unknown {
  if (!isRecord(holder) || !isRecord(holder.data)) return holder;
  let changed = false;
  const kept = Object.entries(holder.data).flatMap(([key, value]) => {
    const cut =
      typeof value === "string" && URL_DATA_KEYS.includes(key) ? cutNamedUrl(value) : value;
    const drop = QUERY_DATA_KEYS.includes(key);
    if (drop || cut !== value) changed = true;
    return drop ? [] : [[key, cut] as const];
  });
  return changed ? { ...holder, data: Object.fromEntries(kept) } : holder;
}

/** `items` mapped; the same array when no element changes. */
function mapKeeping(items: unknown[], map: (item: unknown) => unknown): unknown[] {
  const mapped = items.map(map);
  return mapped.some((item, index) => item !== items[index]) ? mapped : items;
}

/** Arrays and plain objects — what an event is made of once the SDK has normalized it. */
function isWalkable(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return true;
  // A plain object's prototype is a root: null, or (in any realm) one whose
  // own prototype is null. A class instance the SDK keeps on the event for
  // itself is not plain and is passed through by reference.
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** What {@link mapStrings} returns for a reference back to an ancestor. */
const CYCLE = Symbol("cycle");

/**
 * Apply `map` to every string under `value`, at any depth of arrays and plain
 * objects. Returns `value` itself when nothing under it changes and never
 * writes to it. A reference back to one of its own ancestors is left out of
 * the result, so a cyclic input terminates; an object merely reachable twice
 * is kept in both places. This walk is the one way a string rule is hung on
 * an event or a part of one.
 */
function mapStrings(
  value: unknown,
  map: (text: string) => string,
  ancestors: Set<object>,
): unknown {
  if (typeof value === "string") return map(value);
  if (!isWalkable(value)) return value;
  if (ancestors.has(value)) return CYCLE;
  ancestors.add(value);
  let changed = false;
  const visit = (child: unknown): unknown => {
    const mapped = mapStrings(child, map, ancestors);
    if (mapped !== child) changed = true;
    return mapped;
  };
  const result = Array.isArray(value)
    ? value.map((child: unknown) => visit(child)).filter((child) => child !== CYCLE)
    : Object.fromEntries(
        Object.entries(value)
          .map(([key, child]) => [key, visit(child)] as const)
          .filter(([, child]) => child !== CYCLE),
      );
  ancestors.delete(value);
  return changed ? result : value;
}

/** {@link scrubString} on every string under `value`; `value` itself when none changes. */
function scrubStrings(value: unknown): unknown {
  return mapStrings(value, (text) => scrubString(text), new Set());
}

/**
 * A breadcrumb with its `data` reduced by name, then every string of its
 * `message` and its `data` scrubbed — a log line's breadcrumb holds the line
 * in both. The same object when nothing changes.
 */
function scrubBreadcrumb(crumb: unknown): unknown {
  const reduced = reduceUrlData(crumb);
  if (!isRecord(reduced)) return reduced;
  let scrubbed = reduced;
  for (const key of ["message", "data"]) {
    const value = scrubStrings(scrubbed[key]);
    if (value !== scrubbed[key]) scrubbed = { ...scrubbed, [key]: value };
  }
  return scrubbed;
}

/**
 * Whether an entry of `exception.values` holds a failed statement's text — as
 * it came in, or once the string rules have read it (they can complete the
 * lead or the label). One such entry makes the others its chain.
 */
function holdsFailedQuery(entry: unknown): boolean {
  if (!isRecord(entry) || typeof entry.value !== "string") return false;
  const { value } = entry;
  return failedQueryParamsStart(value) !== -1 || failedQueryParamsStart(scrubString(value)) !== -1;
}

/**
 * Whether an entry is the failed statement's own text, which rule 1 already
 * cuts and this one leaves: its value starts the text before any quote, the
 * way the ORM's error message does. Read on the value as it stands, never as
 * the URL rule would leave it, so a quote the URL rule would remove still
 * counts. Anything else in the chain is cut — a server echoing back a value
 * that holds the lead, and a statement's text wrapped behind a quote, which
 * then loses its statement rather than keep a value.
 */
function isStatementEntry(entry: unknown): boolean {
  if (!isRecord(entry) || typeof entry.value !== "string") return false;
  const { value } = entry;
  if (failedQueryParamsStart(value) === -1) return false;
  ANY_QUOTE.lastIndex = 0;
  const quote = ANY_QUOTE.exec(value);
  return quote === null || quote.index > value.indexOf(FAILED_QUERY);
}

/**
 * `values` with every string value but the statement's own text
 * ({@link isStatementEntry}) ended at its first unnamed quote
 * ({@link cutUnnamedQuotes}).
 */
function cutChain(values: unknown[]): unknown[] {
  return values.map((entry) => {
    if (!isRecord(entry) || typeof entry.value !== "string" || isStatementEntry(entry)) {
      return entry;
    }
    return { ...entry, value: cutUnnamedQuotes(entry.value) };
  });
}

/**
 * The event with its exception chain cut as it came in, before any other rule
 * reads it: the URL rule ends a URL only at whitespace or a keyboard quote,
 * so a typographic quote inside a query would be removed with the query, and
 * the value behind it left. The same event when its chain holds no failed
 * statement's text. `replaced` collects the parts of the event the result no
 * longer holds, so that the walk still reads a reference back to one of them
 * as a reference back to an ancestor — and drops a second reference to one of
 * them from elsewhere in the event too, which keeps no uncut value.
 */
function cutChainAsArrived<E extends ScrubbableEvent>(event: E, replaced: Set<object>): E {
  const { exception } = event;
  if (!isRecord(exception) || !Array.isArray(exception.values)) return event;
  if (!exception.values.some(holdsFailedQuery)) return event;
  const values = cutChain(exception.values);
  replaced.add(exception).add(exception.values);
  for (const [index, entry] of exception.values.entries()) {
    if (isRecord(entry) && entry !== values[index]) replaced.add(entry);
  }
  return { ...event, exception: { ...exception, values } };
}

/** How the name of every error of the model-call SDK starts (`AI_APICallError`, `AI_RetryError`, …). */
const MODEL_CALL_TYPE_LEAD = "AI_";

/** Whether an entry of `exception.values` is an error of the model-call SDK, by its type. */
function isModelCallEntry(entry: unknown): boolean {
  return (
    isRecord(entry) && typeof entry.type === "string" && entry.type.startsWith(MODEL_CALL_TYPE_LEAD)
  );
}

/**
 * One of the two numbers the SDK links a chain's entries by — an entry's own
 * (`exception_id`) and its parent's (`parent_id`), both on `mechanism`;
 * `undefined` when the entry holds no whole number there.
 */
function linkOf(entry: unknown, key: "exception_id" | "parent_id"): number | undefined {
  if (!isRecord(entry) || !isRecord(entry.mechanism)) return undefined;
  const link = entry.mechanism[key];
  return Number.isInteger(link) ? (link as number) : undefined;
}

/**
 * The positions in `values` of every model-call error and of every entry
 * beneath one. An entry is beneath another when its `parent_id` is the
 * other's `exception_id`, at any number of steps. Where the numbers cannot
 * say — the entry above has no `exception_id`, or the entry in question no
 * `parent_id` — position decides, toward removing: the SDK writes the deeper
 * entry first, so an entry in front of one already counted is counted too.
 * Read to a fixed point, one pass per step of depth: the SDK ends a chain
 * after a handful of entries, and nothing here is sized for more.
 */
function modelCallChain(values: unknown[]): Set<number> {
  const chain = new Set<number>();
  for (const [index, entry] of values.entries()) {
    if (isModelCallEntry(entry)) chain.add(index);
  }
  for (let grew = chain.size > 0; grew; ) {
    grew = false;
    for (const [index, entry] of values.entries()) {
      if (chain.has(index)) continue;
      const parent = linkOf(entry, "parent_id");
      for (const above of chain) {
        const id = linkOf(values[above], "exception_id");
        const linked = parent !== undefined && parent === id;
        const unreadable = index < above && (parent === undefined || id === undefined);
        if (linked || unreadable) {
          chain.add(index);
          grew = true;
          break;
        }
      }
    }
  }
  return chain;
}

/**
 * The event with the text of every model-call error, and of every entry
 * beneath one ({@link modelCallChain}), replaced by the marker; type, stack
 * and mechanism stay. An entry there that is no object becomes the marker
 * itself. The same event when its chain holds no model-call error.
 * `replaced` collects the parts the result no longer holds, as in
 * {@link cutChainAsArrived}: a second reference to one of them from elsewhere
 * in the event is dropped by the walk, which keeps no text this removed.
 */
function dropModelCallTexts<E extends ScrubbableEvent>(event: E, replaced: Set<object>): E {
  const { exception } = event;
  if (!isRecord(exception) || !Array.isArray(exception.values)) return event;
  const chain = modelCallChain(exception.values);
  if (chain.size === 0) return event;
  const values = exception.values.map((entry: unknown, index) => {
    if (!chain.has(index)) return entry;
    if (typeof entry === "object" && entry !== null) replaced.add(entry);
    return isRecord(entry) ? { ...entry, value: REDACTED } : REDACTED;
  });
  replaced.add(exception).add(exception.values);
  return { ...event, exception: { ...exception, values } };
}

/**
 * The entries of `exception.values` with every `value` scrubbed and, when the
 * chain was cut as it came in (`chained`), cut once more behind the other
 * rules: a name the patterns rewrote is a name no longer. The first cut left
 * no unnamed quote to read, so the other rules find nothing new behind this
 * one.
 */
function scrubExceptionValues(values: unknown[], chained: boolean): unknown[] {
  const scrubbed = values.map((entry) =>
    isRecord(entry) ? { ...entry, value: scrubStrings(entry.value) } : entry,
  );
  return chained ? cutChain(scrubbed) : scrubbed;
}

/** The path of an already cut URL: what follows scheme and host, `/` when nothing does. */
function pathOf(url: string): string {
  return url.replace(AUTHORITY, "") || "/";
}

/**
 * The lead (`scheme://`) and the host (`host[:port]` as spelled, credentials
 * left out) of a URL, or undefined for one written without a host — a path.
 */
function authorityOf(url: string): [lead: string, host: string] | undefined {
  const match = AUTHORITY.exec(cutUrl(url));
  if (match === null) return undefined;
  const [, lead = "", authority = ""] = match;
  return [lead, authority.slice(authority.lastIndexOf("@") + 1)];
}

/** The host of the event's request URL — the process's own — or undefined when the event has none. */
function ownHostOf(request: unknown): string | undefined {
  if (!isRecord(request) || typeof request.url !== "string") return undefined;
  return authorityOf(request.url)?.[1];
}

/**
 * Whether a URL-shaped part of `value` is written with a host other than
 * `ownHost` — with any host, when there is no own host.
 */
function holdsOtherHost(value: string, ownHost: string | undefined): boolean {
  return (value.match(URL_SHAPED) ?? []).some((url) => {
    const host = authorityOf(url)?.[1];
    return host !== undefined && host !== ownHost;
  });
}

/**
 * Every URL-shaped part of `value` reduced to its scheme and host — to `/`
 * when it was written without a host. Idempotent: a scheme and host hold no
 * path, and `/` is reduced to itself.
 */
function cutUrlPaths(value: string): string {
  return value.replace(URL_SHAPED, (url) => {
    const authority = authorityOf(url);
    return authority === undefined ? "/" : authority[0] + authority[1];
  });
}

/** Whether a breadcrumb records a call the process made. */
function isOutgoingBreadcrumb(crumb: Record<string, unknown>): boolean {
  return (
    typeof crumb.category === "string" && OUTGOING_BREADCRUMB_CATEGORIES.includes(crumb.category)
  );
}

/**
 * Whether a span records a call the process made: by its `op` inside an
 * event, by `data["sentry.op"]` when sent on its own.
 */
function isOutgoingSpan(span: Record<string, unknown>): boolean {
  if (span.op === OUTGOING_SPAN_OP) return true;
  return isRecord(span.data) && span.data["sentry.op"] === OUTGOING_SPAN_OP;
}

/**
 * Whether `record` is the record of a call to another host: one `isOutgoing`
 * holds, with a URL whose host is not `ownHost` in any of its strings. Read
 * through the walk the string rules hang on, so a cyclic record terminates
 * here as well.
 */
function isCallElsewhere(
  record: unknown,
  isOutgoing: (record: Record<string, unknown>) => boolean,
  ownHost: string | undefined,
): record is Record<string, unknown> {
  if (!isRecord(record) || !isOutgoing(record)) return false;
  let other = false;
  mapStrings(
    record,
    (text) => {
      other ||= holdsOtherHost(text, ownHost);
      return text;
    },
    new Set(),
  );
  return other;
}

/**
 * The record of a call to another host ({@link isCallElsewhere}) reduced:
 * every string loses the path of each URL ({@link cutUrlPaths}) and its
 * `data` loses {@link OUTGOING_PATH_KEYS}. The host says which service the
 * call went to; the path is the destination's to name — the receiver a
 * customer registered, a push subscription, a stored file's key, a person's
 * document at a provider — and no list of hosts can say whose paths are safe
 * (ADR-0020). Any other record is returned as it is, and so is a record
 * nothing changes in.
 */
function scrubOutgoing(
  record: unknown,
  isOutgoing: (record: Record<string, unknown>) => boolean,
  ownHost: string | undefined,
): unknown {
  if (!isCallElsewhere(record, isOutgoing, ownHost)) return record;
  const cut = mapStrings(record, cutUrlPaths, new Set()) as Record<string, unknown>;
  if (!isRecord(cut.data)) return cut;
  const kept = Object.entries(cut.data).filter(([key]) => !OUTGOING_PATH_KEYS.includes(key));
  return kept.length === Object.keys(cut.data).length
    ? cut
    : { ...cut, data: Object.fromEntries(kept) };
}

/**
 * A transaction name with its query and fragment cut and its secret path
 * segment replaced. A name that was nothing but a query — a navigation that
 * changed only the query — becomes the path of the event's request URL, or
 * {@link QUERY_ONLY_TRANSACTION} without one. A route pattern is expected to
 * hold no `?`: an optional-segment marker would be cut like a query.
 */
function nameTransaction(name: unknown, request: Record<string, unknown> | undefined): unknown {
  if (typeof name !== "string") return name;
  const cut = cutNamedUrl(name);
  if (cut !== "" || name === "") return cut;
  return typeof request?.url === "string"
    ? cutNamedUrl(pathOf(request.url))
    : QUERY_ONLY_TRANSACTION;
}

/**
 * Pure event scrubber for `Sentry.init({ beforeSend, beforeSendTransaction })`:
 * applies {@link cutFailedQueryParams}, {@link cutElementAttributes} and
 * {@link stripUrls} to every string of the event; applies {@link scrubText}
 * to `message`, `exception.values[].value`, and every string, at any depth,
 * of `breadcrumbs[].message`, `breadcrumbs[].data` and `extra` — in turns
 * with the other three rules, and one of those strings the rules are still
 * changing at their eighth round becomes the marker, whole; on an event whose
 * `exception.values` hold the text of a failed statement, keeps in the other
 * values only the quotes that name a part of the schema
 * ({@link NAMED_QUOTE_KINDS}); replaces with the marker the `value` of every
 * entry of `exception.values` whose type starts with `AI_` and of every entry
 * chained beneath one; reduces `request` to {@link REQUEST_KEYS} /
 * {@link REQUEST_HEADER_NAMES} (or removes it with `dropRequest`); reduces the
 * request-header attributes on the trace context and on `spans[]` to the same
 * header names; cuts {@link URL_DATA_KEYS} and drops {@link QUERY_DATA_KEYS}
 * in the `data` of the trace context, `spans[]` and `breadcrumbs[]`; reduces
 * the record of a call to another host — a breadcrumb under
 * {@link OUTGOING_BREADCRUMB_CATEGORIES}, a span of `spans[]` or the trace
 * context with the op `http.client`, holding a URL whose host is not the host
 * of the request URL as it came in (any host, with `dropRequest` or no request
 * URL) — to the destination's scheme and host, dropping
 * {@link OUTGOING_PATH_KEYS}, and the name of a transaction rooted in such a
 * call with it; and cuts the transaction name. Wherever a URL is read, by shape or by name, a secret
 * segment of its path is replaced ({@link SECRET_PATH_PATTERNS}). The text patterns are not applied to `tags`,
 * `contexts`, stack frames or `spans[]`, which hold ids and file paths the
 * patterns would rewrite. Returns a new event object and never writes to the
 * input. A part no rule changes anything in is returned by reference, except
 * `request` and `exception`, which are always rebuilt. Breadcrumbs are covered
 * here (in-event), so the scrub needs no `beforeBreadcrumb` hook.
 */
export function scrubSentryEvent<E extends ScrubbableEvent>(
  event: E,
  options: ScrubEventOptions = {},
): E {
  // Typed as the structural subset while building; scrubbing only maps strings
  // to strings, so the result still satisfies E at runtime. The walk starts
  // from a copy — a new object whatever the event's own prototype — with the
  // event itself seeded as that copy's ancestor.
  const ancestors = new Set<object>([event]);
  // The process's own host, read off the request URL as it came in. With
  // `dropRequest` the events are not the request's, so there is none.
  const ownHost = options.dropRequest ? undefined : ownHostOf(event.request);
  // The chain is cut on the texts as they came in, a model-call error's own
  // included, and those texts are removed after: a failed statement beneath
  // such an error still cuts the texts above it.
  const cut = cutChainAsArrived(event, ancestors);
  const arrived = dropModelCallTexts(cut, ancestors);
  const scrubbed = mapStrings({ ...arrived }, scrubAnyString, ancestors) as ScrubbableEvent;
  if (typeof scrubbed.message === "string") scrubbed.message = scrubString(scrubbed.message);
  const { exception } = scrubbed;
  if (isRecord(exception) && Array.isArray(exception.values)) {
    const values = scrubExceptionValues(exception.values, cut !== event);
    scrubbed.exception = { ...exception, values };
  }
  if (Array.isArray(scrubbed.breadcrumbs)) {
    scrubbed.breadcrumbs = mapKeeping(scrubbed.breadcrumbs, (crumb) =>
      scrubOutgoing(scrubBreadcrumb(crumb), isOutgoingBreadcrumb, ownHost),
    );
  }
  if (scrubbed.extra !== undefined) {
    scrubbed.extra = scrubStrings(scrubbed.extra) as typeof scrubbed.extra;
  }
  const request = options.dropRequest ? undefined : allowListRequest(scrubbed.request);
  if (request) scrubbed.request = request;
  else delete scrubbed.request;
  if ("transaction" in scrubbed) {
    scrubbed.transaction = nameTransaction(scrubbed.transaction, request);
  }
  const { contexts, spans } = scrubbed;
  if (isRecord(contexts)) {
    const trace = scrubOutgoing(
      reduceUrlData(allowListSpanData(contexts.trace)),
      isOutgoingSpan,
      ownHost,
    );
    if (trace !== contexts.trace) scrubbed.contexts = { ...contexts, trace };
    // A transaction rooted in such a call — one made outside any request — is
    // named after the call, URL included.
    if (
      isCallElsewhere(trace, isOutgoingSpan, ownHost) &&
      typeof scrubbed.transaction === "string"
    ) {
      scrubbed.transaction = cutUrlPaths(scrubbed.transaction);
    }
  }
  if (Array.isArray(spans)) {
    scrubbed.spans = mapKeeping(spans, (span) =>
      scrubOutgoing(reduceUrlData(allowListSpanData(span)), isOutgoingSpan, ownHost),
    );
  }
  return scrubbed as E;
}

/**
 * The same rules for one span the SDK sends on its own — such a span passes
 * through neither event hook. {@link cutFailedQueryParams},
 * {@link cutElementAttributes} and {@link stripUrls} are applied to every
 * string of the span, its `data` is reduced by name like a span's inside an
 * event, one that records a call (`data["sentry.op"]` of `http.client`) keeps
 * the scheme and host of its destination and none of the path — with no
 * request URL, every host is another host — and the transaction name it
 * carries in `data` is cut — to {@link QUERY_ONLY_TRANSACTION} when it was
 * nothing but a query, as a span has no request URL to take a path from.
 * Returns a new span and never writes to the input.
 */
export function scrubSentrySpan<S extends object>(span: S): S {
  const walked = mapStrings({ ...span }, scrubAnyString, new Set<object>([span]));
  const reduced = scrubOutgoing(
    reduceUrlData(allowListSpanData(walked)),
    isOutgoingSpan,
    undefined,
  );
  if (!isRecord(reduced) || !isRecord(reduced.data)) return reduced as S;
  if (!Object.hasOwn(reduced.data, TRANSACTION_DATA_KEY)) return reduced as S;
  const transaction = nameTransaction(reduced.data[TRANSACTION_DATA_KEY], undefined);
  return { ...reduced, data: { ...reduced.data, [TRANSACTION_DATA_KEY]: transaction } } as S;
}

/**
 * The keys of an envelope header's trace record a sender writes from its own
 * init — the release and environment it was given and the public key of its
 * DSN. Each is a free string in the record, and the sender knows its own.
 */
export const ENVELOPE_TRACE_OWN_KEYS: readonly (keyof EnvelopeTraceOwn)[] = Object.freeze([
  "release",
  "environment",
  "public_key",
] as const);

/**
 * The keys of an envelope header's trace record whose values have a closed
 * shape, each with its shape: the trace id, the sampling decision, the two
 * rates the sampling is corrected by, and the organisation's id. A received
 * value that fits is kept, as no shape here can carry text; one that does not
 * is dropped. A key not in this table and not the sender's own is dropped.
 */
export const ENVELOPE_TRACE_SHAPES: Readonly<Record<string, RegExp>> = Object.freeze({
  trace_id: /^[0-9a-f]{32}$/,
  sampled: /^(?:true|false)$/,
  sample_rate: /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/,
  sample_rand: /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/,
  org_id: /^\d+$/,
});

/** What a sender knows of itself for the header's trace record; an unset or empty value is not written. */
export interface EnvelopeTraceOwn {
  release?: string | undefined;
  environment?: string | undefined;
  public_key?: string | undefined;
}

export interface ScrubEnvelopeOptions {
  /**
   * Rebuild the header's trace record from these values and the closed-shape
   * keys of the received record (a server init). Without it the record gets
   * the span rule (a browser init, whose record is its own).
   */
  own?: EnvelopeTraceOwn;
}

/**
 * The header's trace record as a server sends it: the sender's own values
 * ({@link ENVELOPE_TRACE_OWN_KEYS}, those set and non-empty) and, of the
 * received record, the closed-shape keys whose string value fits
 * ({@link ENVELOPE_TRACE_SHAPES}). Nothing else of the received record, which
 * may be the request's `baggage` header word for word, survives; a received
 * value that is not a record counts as an empty one.
 */
export function ownEnvelopeTrace(received: unknown, own: EnvelopeTraceOwn): Record<string, string> {
  const rebuilt: Record<string, string> = {};
  for (const key of ENVELOPE_TRACE_OWN_KEYS) {
    const value = own[key];
    if (typeof value === "string" && value !== "") rebuilt[key] = value;
  }
  const record = isRecord(received) ? received : {};
  for (const [key, shape] of Object.entries(ENVELOPE_TRACE_SHAPES)) {
    const value = record[key];
    if (typeof value === "string" && shape.test(value)) rebuilt[key] = value;
  }
  return rebuilt;
}

/**
 * The exit for what an envelope carries outside its events, for
 * `client.on("beforeEnvelope", scrubSentryEnvelope)`: every `span` item is
 * replaced by {@link scrubSentrySpan}'s result, and the trace record of the
 * header — which repeats the transaction name when the name's source is not a
 * URL — gets the same treatment; with `own` it is instead rebuilt by
 * {@link ownEnvelopeTrace}, whatever it held. A header without a trace record
 * gets none. Event and transaction items are left to their own hooks.
 * Rewrites the envelope in place, which is that hook's contract; a value that
 * is not envelope-shaped is left alone.
 *
 * Not `beforeSendSpan`: with that option set the SDK also passes every
 * transaction's root span through it and, whenever the hook returns a span,
 * drops the trace's links on the way.
 */
export function scrubSentryEnvelope(envelope: unknown, options: ScrubEnvelopeOptions = {}): void {
  if (!Array.isArray(envelope)) return;
  const [header, items] = envelope as unknown[];
  if (isRecord(header) && Object.hasOwn(header, "trace")) {
    if (options.own !== undefined) header.trace = ownEnvelopeTrace(header.trace, options.own);
    else if (isRecord(header.trace)) header.trace = scrubSentrySpan({ data: header.trace }).data;
  }
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!Array.isArray(item)) continue;
    const [itemHeader, payload] = item as unknown[];
    if (isRecord(itemHeader) && itemHeader.type === "span" && isRecord(payload)) {
      item[1] = scrubSentrySpan(payload);
    }
  }
}

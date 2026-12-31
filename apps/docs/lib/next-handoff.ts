/**
 * What the production docs server hands to Next, and what it writes when
 * Next throws (docs/decisions/0259).
 *
 * The host is read-only: pages, three `GET` route handlers, files and
 * redirects. Next still wrote a line to stderr for requests that are none of
 * those — a target that is not a path, a `POST` it took for a server action,
 * a method it does not support — and some of those lines carried the caller's
 * own characters. So did a path that names one of the build's outputs only
 * once its percent escapes are decoded (`/%5Blang%5D`, `/%72obots.txt`): Next
 * tried the output again and again, answered 500 and wrote the target — and
 * the same path behind a dot segment or inside the data route's wrapper,
 * which Next takes off before it compares, the dot segment wherever the
 * runtime's URL parser reads it as the URL standard does. A path
 * whose percent escapes do not read wrote no line, and Next answered it 500.
 * And a path that asks for one of the outputs Next added itself — its own
 * "not found" and failure pages, under the names the build gave them — got
 * that page as a page: a 500 for a server that had not failed, or a 404 a
 * shared cache was told it may keep for a year — as it is, behind those two
 * readings, under the `/index` Next takes off a path inside the wrapper, and
 * before the flight suffix, which it takes off last.
 * And a name spelled through an escape stood open behind the suffixes Next
 * takes off a path late — the one of a segment prefetch and the flight
 * suffix, stacked: there a page-shaped name was a 500 with the target
 * written, and on a build with a second page shape a 404 a shared cache was
 * told it may keep for a year — which name gets there, behind which stack,
 * moved from one build to the next.
 * So only a path that reads, spells no output's name through an escape and
 * asks for none of Next's own, asked with `GET` or `HEAD`, reaches Next; the
 * rest is refused here, with no body and no line. The path is compared
 * with its dot segments taken out as the URL standard reads them and then
 * as three of Next's readings leave it ({@link unwrappedPath}, and one
 * flight suffix off for the names Next added); for a name spelled through an escape
 * it is compared again under every late suffix taken off, until none is left
 * ({@link lateSuffixForms}).
 *
 * And a file Next sends from disk — the build's under `/_next/static`, and
 * what `public/` holds — was a 500 for any way of asking that Next answers
 * with a status other than 200, 206, 304 or 404: `OPTIONS`, a range the file
 * does not hold, a condition for writing that fails. Next settles on the 405, 416
 * or 412, looks for a page to draw it with, finds none in a build that has
 * only an app directory, and answers 500 with no line. Which path is such a
 * file is Next's reading; what makes it settle on those statuses is not. So
 * `OPTIONS` is refused with the other methods, and a request that is handed
 * on goes without the headers a file's sender refuses over
 * ({@link NOT_HANDED_TO_NEXT_HEADERS}).
 *
 * And any path that has the form of a route with a parameter — a page that
 * exists, a path with no page, a route handler's — was a 200 with the two
 * bytes `{}` once the request carried `x-middleware-prefetch`: the header
 * the pages router's client sends to fetch a page's data ahead, which Next
 * answers without drawing anything. The docs pages send no such request, so
 * that header is on the same list: a request that carries it is answered as
 * one that does not. The two conditions for reading are handed on, and the
 * 304 Next gives under one that matches an answer's validator stands, the
 * build's 404 included.
 */

/** The methods Next is handed: the two a page or a file is read with. */
export const HANDED_TO_NEXT_METHODS: readonly string[] = Object.freeze(["GET", "HEAD"]);

/**
 * The request headers Next is not handed, in lower case as Node names them,
 * for two reasons. A file's sender answers 416 over `range` and 412 over the
 * two conditions for writing, and Next turns both into a 500; nothing else
 * on the host reads any of them. Over `x-middleware-prefetch` Next answers a
 * path of a parameterised route with `{}` in place of its page or its 404;
 * no page of the host sends it.
 */
export const NOT_HANDED_TO_NEXT_HEADERS: readonly string[] = Object.freeze([
  "range",
  "if-match",
  "if-unmodified-since",
  "x-middleware-prefetch",
]);

/**
 * Takes {@link NOT_HANDED_TO_NEXT_HEADERS} out of `headers`, in place,
 * however a name is cased; every other header keeps its name and value. The
 * request is not refused: Next answers it as one that never carried them. The
 * development server takes nothing out.
 */
export function withholdFromNext(
  headers: Record<string, unknown>,
  { dev }: { dev: boolean },
): void {
  if (dev) return;
  for (const name of Object.keys(headers))
    if (NOT_HANDED_TO_NEXT_HEADERS.includes(name.toLowerCase())) delete headers[name];
}

export interface HandoffRefusal {
  status: 400 | 405;
  headers: Record<string, string>;
}

export interface HandoffOptions {
  /** The development server: Next's development endpoints are asked with `POST`, so nothing is refused. */
  dev: boolean;
  /** Whether this deployment's answers carry `X-Robots-Tag: noindex`. */
  noindex: boolean;
  /** The names of the build's outputs (`lib/build-names.ts`); the development server passes none. */
  names: ReadonlySet<string>;
  /** Those of them Next added itself, for no file of the app; the development server passes none. */
  nextOwn: ReadonlySet<string>;
}

/**
 * The refusal for a request Next is not handed, or `null` for one it is.
 *
 * A target that does not begin with `/` — an absolute URL, an asterisk — is
 * 400: the server reads no target of its own, so none is told from another.
 * So is a target whose path does not read as percent-encoded text, one whose
 * path asks for a name among `nextOwn`, and one whose path spells a name
 * among `names` through an escape ({@link refusedPath}). A method outside
 * {@link HANDED_TO_NEXT_METHODS} is 405. All of them have no body.
 */
export function handoffRefusal(
  method: string | undefined,
  target: string | undefined,
  { dev, noindex, names, nextOwn }: HandoffOptions,
): HandoffRefusal | null {
  if (dev) return null;
  const headers: Record<string, string> = {
    "Content-Length": "0",
    ...(noindex ? { "X-Robots-Tag": "noindex" } : {}),
  };
  if (target === undefined || !target.startsWith("/")) return { status: 400, headers };
  if (refusedPath(target.slice(0, pathEnd(target)), names, nextOwn))
    return { status: 400, headers };
  if (method === undefined || !HANDED_TO_NEXT_METHODS.includes(method))
    return {
      status: 405,
      headers: { ...headers, Allow: HANDED_TO_NEXT_METHODS.join(", ") },
    };
  return null;
}

const DATA_ROUTE = /^\/_next\/data\/[^/]+(\/.*)\.json$/;
const FLIGHT_SUFFIX = ".rsc";
/** A segment prefetch is asked as `<path>.segments/<segment>.segment.rsc`. */
const PREFETCH_DIRECTORY = ".segments/";
const PREFETCH_SUFFIX = ".segment.rsc";
const INDEX_PREFIX = "/index";
/** A segment that is a parameter, whole (`/[x]`): Next keeps the `/index` in front of a path that holds one. */
const PARAMETER_SEGMENT = /\/\[[^/]+\](?=\/|$)/;

/**
 * Whether `path` — what stands before a target's first `?` or `#` — is one
 * Next is not handed. Three reasons, and no other:
 *
 * - it does not read as percent-encoded text: a `%` without two hex digits
 *   after it, or bytes that are not UTF-8. The reading is
 *   `decodeURIComponent`'s own, the one Next gives each segment of a path;
 * - with its dot segments taken out as the URL standard reads them, out of
 *   the data route's wrapper and of the `/index` inside it
 *   ({@link unwrappedPath}), then with one flight suffix off its end, it is
 *   among `nextOwn`, as it is spelled;
 * - one of its forms under the late suffixes ({@link lateSuffixForms}) is
 *   not among `names` as it is spelled and is once decoded.
 *
 * Whether Next would in fact reach the output through that stack of suffixes
 * is not asked: which stack arrives under which headers is the order of
 * Next's router, and moves with its version.
 */
function refusedPath(
  path: string,
  names: ReadonlySet<string>,
  nextOwn: ReadonlySet<string>,
): boolean {
  try {
    decodeURIComponent(path);
    const unwrapped = unwrappedPath(path);
    const oneOff = unwrapped.endsWith(FLIGHT_SUFFIX)
      ? unwrapped.slice(0, -FLIGHT_SUFFIX.length)
      : unwrapped;
    if (nextOwn.has(oneOff)) return true;
    // A spelling of a name is at most three characters for each of its bytes.
    let longest = 0;
    for (const name of names) longest = Math.max(longest, 3 * Buffer.byteLength(name));
    return lateSuffixForms(unwrapped, longest).forms.some(
      (form) => !names.has(form) && names.has(decodeURIComponent(form)),
    );
  } catch {
    return true;
  }
}

/**
 * `path` with its dot segments taken out as the URL standard reads them
 * (`.` and `..`, their dots written plainly or as `%2e`), then the path
 * inside the data route's wrapper, `/_next/data/<build>/<path>.json`, in
 * place of the wrapper — and, of a path that was inside it, a leading
 * `/index` ({@link withoutIndex}). The dot segments are written out here
 * and asked of no parser. Next reads a path with the runtime's `new URL`,
 * and that parser is not the standard on every Node: the one in Node 22
 * returns a path with a dot segment behind a segment that begins with a
 * dot as it was asked (`/a/.b/..`). There this is not the path Next goes
 * on with — Next is handed the path as asked — and what is refused is the
 * same on any runtime.
 * Nothing else is changed: no escape is decoded here, and no slash is added
 * or removed. The build's id is not read; a wrapper under another id is
 * unwrapped too.
 */
function unwrappedPath(path: string): string {
  const segments = path.split("/").slice(1);
  const kept: string[] = [];
  for (const [at, segment] of segments.entries()) {
    const dots = segment.replaceAll(/%2e/gi, ".");
    if (dots !== "." && dots !== "..") {
      kept.push(segment);
      continue;
    }
    if (dots === "..") kept.pop();
    // A dot segment that ends the path leaves the slash before it.
    if (at === segments.length - 1) kept.push("");
  }
  const plain = `/${kept.join("/")}`;
  const inside = DATA_ROUTE.exec(plain)?.[1];
  return inside === undefined ? plain : withoutIndex(inside);
}

/**
 * `path` and what is left of it as the suffixes Next takes off late are
 * taken off its end, one at a time, until none is left: the suffix of a
 * segment prefetch — where the path ends in `.segment.rsc` and holds a
 * `.segments/` before that, everything from the last such `.segments/` on,
 * as Next's own pattern reads it — or else one flight suffix, `.rsc`. Both
 * are spelled in lower case and plainly; an escaped or upper-case one is no
 * suffix to Next either. Where a prefetch suffix comes off, the path with
 * only its `.rsc` off is among the forms too: Next's router takes that one
 * off before the page's module reads the other.
 *
 * Only forms of at most `longest` characters are returned — a longer one
 * spells no name. The path is read from its end and never copied whole more
 * than that allows, so a path of thousands of stacked suffixes costs its
 * length: `steps` counts every suffix taken off and every character passed
 * looking for a `.segments/`.
 */
export function lateSuffixForms(path: string, longest: number): { forms: string[]; steps: number } {
  const forms: string[] = [];
  const keep = (end: number) => {
    if (end <= longest) forms.push(path.slice(0, end));
  };
  let steps = 0;
  let end = path.length;
  for (;;) {
    steps += 1;
    keep(end);
    if (!path.endsWith(FLIGHT_SUFFIX, end)) break;
    const flightOff = end - FLIGHT_SUFFIX.length;
    // Without a `.segments/` the `.rsc` comes off, and what is left ends in
    // `.segment`: the path is looked through for one no more than once.
    if (path.endsWith(PREFETCH_SUFFIX, end)) {
      const from = end - PREFETCH_SUFFIX.length - PREFETCH_DIRECTORY.length;
      const at = from < 1 ? -1 : path.lastIndexOf(PREFETCH_DIRECTORY, from);
      steps += Math.max(from, 0) - Math.max(at, 0);
      if (at >= 1) {
        keep(flightOff);
        end = at;
        continue;
      }
    }
    end = flightOff;
  }
  return { forms, steps };
}

/**
 * A path from inside the data route's wrapper as Next names the page it is
 * for: `/index/<path>` is `/<path>` unless a segment of it is a parameter,
 * and `/index` alone is `/`. The wrapper is how the pages router names a
 * page's data file, and there a page at `/index` is the page at `/`.
 */
function withoutIndex(inside: string): string {
  if (inside === INDEX_PREFIX) return "/";
  return inside.startsWith(`${INDEX_PREFIX}/`) && !PARAMETER_SEGMENT.test(inside)
    ? inside.slice(INDEX_PREFIX.length)
    : inside;
}

function pathEnd(target: string): number {
  const end = target.search(/[?#]/);
  return end === -1 ? target.length : end;
}

/** Written in place of an error's name or code that is not plain letters and digits. */
export const UNREADABLE = "unreadable";
/** Written in place of a thrown value that is no `Error`. */
export const NOT_AN_ERROR = "a value that is no Error";

const NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const FRAME = /^ {4}at /;

/**
 * The line the server writes for what Next's handler threw: the error's name,
 * its `code` when it has one, and the frames of its stack — where, and what
 * kind. Never its message, its other properties or its cause: Next is the one
 * that throws here, and it puts what the request asked for into them (a
 * target that does not parse is the `input` of its `Invalid URL`).
 */
export function thrownLine(thrown: unknown): string {
  if (!(thrown instanceof Error)) return `[docs] Next threw ${NOT_AN_ERROR}`;
  const name = own(thrown, "name");
  const code = own(thrown, "code");
  const readable = typeof name === "string" && NAME.test(name);
  const said = [
    readable ? name : UNREADABLE,
    ...(code === undefined
      ? []
      : [typeof code === "string" && CODE.test(code) ? code : UNREADABLE]),
  ];
  // The frames are read under the name written, so an unwritten name gives none.
  const where = readable ? frames(thrown, name) : [];
  return [`[docs] Next threw ${said.join(" ")}`, ...where].join("\n");
}

/** A property of the error, or `null` when reading it throws. */
function own(error: Error, key: "name" | "code" | "message" | "stack"): unknown {
  try {
    return (error as unknown as Record<string, unknown>)[key];
  } catch {
    return null;
  }
}

/**
 * The stack's frames, without the head that repeats the message. The head is
 * the name and the message as they are now — `<name>: <message>`, or for an
 * empty message `<name>` (V8's wording) or `<name>: ` (the wording Next
 * installs in production) — and it must be followed by a line break or the
 * end. The stack is cut where the head ends, so a message that spells a frame
 * of its own is cut with it; a stack that begins any other way — its name or
 * message replaced after the stack was first read, or a head V8 words with
 * a code in it — gives no frame. A name or message only cut short still
 * matches, and what followed it reads as frames (docs/decisions/0259).
 */
function frames(error: Error, name: string): string[] {
  const stack = own(error, "stack");
  const message = own(error, "message");
  if (typeof stack !== "string" || typeof message !== "string") return [];
  for (const head of message === "" ? [`${name}: `, name] : [`${name}: ${message}`]) {
    const rest = stack.slice(head.length);
    if (stack.startsWith(head) && (rest === "" || rest.startsWith("\n")))
      return rest.split("\n").filter((line) => FRAME.test(line));
  }
  return [];
}

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { METHODS } from "node:http";
import { connect } from "node:net";
import { dirname, join, relative, resolve, sep } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import {
  HANDED_TO_NEXT_METHODS,
  handoffRefusal,
  lateSuffixForms,
  NOT_AN_ERROR,
  NOT_HANDED_TO_NEXT_HEADERS,
  thrownLine,
  UNREADABLE,
  withholdFromNext,
} from "../lib/next-handoff.ts";
import {
  behindADotLedSegment,
  buildIdOf,
  buildNamesOf,
  DOT_LED_SEGMENTS,
  dotLedSpellingsOf,
  dotLedWalk,
  indexWrappingsOf,
  LATE_SUFFIXES,
  nextOwnNamesOf,
  ROUTER_PREFETCH_HEADERS,
  readingsOf,
  spellingsOf,
  wrappingsOf,
} from "./spelled-names.mts";
import {
  type AnswerWithin,
  LOOPBACK_SERVER_ARGS,
  listeningOrigin,
  spawnTestServer,
  withoutLateStartupLine,
} from "./test-server.mts";
import { walkedShapes } from "./unknown-paths.mts";

/**
 * What the production server hands to Next and what it writes when Next
 * throws (docs/decisions/0259): the functions alone, then the real
 * `server.mts` over the build, asked over raw sockets under a deployment that
 * names itself production and one that names itself development (the tests
 * that ask for no refusal's headers, under the first alone). A path
 * whose percent escapes do not read is among what Next is not handed, and so
 * is one that names an output of the build only once it is decoded, and one
 * that asks for an output Next added itself: what is held for them is the
 * answer — 400, and no 500 over targets made by machine or over every name
 * the build has, as it is spelled and spelled through escapes, as it is and
 * behind the readings the server makes of a path before it compares (dot
 * segments as the URL standard reads them — Next reads them with the
 * runtime's parser, which is not the standard on every Node — and what the
 * server repeats of Next's own: the data route's wrapper and its `/index`,
 * the flight suffix, and for a name spelled through escapes the suffix of a
 * segment prefetch and flight suffixes stacked) — not the spelling of the
 * check. The names are read from the build, never listed,
 * and the ones Next added are those no file under `app/` answers. Two sweeps
 * use no reading of a path at all, the tests' or the server's: around the
 * names Next added and around the app's names spelled through escapes, what
 * is held is only where each request ends. A third puts a dot segment
 * behind a segment that begins with a dot, the shape Node 22's parser
 * leaves as it was asked: each request ends as the path the standard reads
 * does, or — only where the parser of the runtime this runs on left the dot
 * segment — in the build's 404, and none arrives at a file on disk that is
 * no page. Next is handed `GET` and `HEAD`
 * and no other method — `OPTIONS` is 405 on every path — and a request it is
 * handed goes without `Range`, `If-Match` and `If-Unmodified-Since`, the
 * headers a file's sender refuses over, and without `x-middleware-prefetch`,
 * over which Next answers a path with two bytes of JSON; the files the first
 * three were a 500 for are walked in `disk-files.test.mts`, and the answers
 * under the fourth are held in `unknown-path-answers.test.mts`.
 */

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(DOCS_ROOT, "..", "..");
const MARK = "handoffmark";
/** The names of the build's outputs, read from the build this run tests. */
const NAMES = buildNamesOf(join(DOCS_ROOT, ".next"));
const BUILD_ID = buildIdOf(join(DOCS_ROOT, ".next"));
/** The names no file under `app/` made: Next's own pages, found by walking `app/`. */
const NEXT_OWN = nextOwnNamesOf(join(DOCS_ROOT, ".next"), join(DOCS_ROOT, "app"));
/** The names a file under `app/` made. */
const APP_NAMES = NAMES.filter((name) => !NEXT_OWN.includes(name));
/** A server that knows no name: the refusals that read nothing of the build. */
const PRODUCTION = {
  dev: false,
  noindex: false,
  names: new Set<string>(),
  nextOwn: new Set<string>(),
};
/** The server as it runs over the build. */
const OVER_THE_BUILD = {
  dev: false,
  noindex: false,
  names: new Set(NAMES),
  nextOwn: new Set(NEXT_OWN),
};
/** A server told `names`, `nextOwn` of them Next's own. */
const told = (names: Iterable<string>, nextOwn: Iterable<string> = []) => ({
  dev: false,
  noindex: false,
  names: new Set(names),
  nextOwn: new Set(nextOwn),
});
const ALLOW = "GET, HEAD";
/** Methods a made request is asked with: the two Next is handed, and three it is not. */
const MADE_METHODS = ["GET", "HEAD", "OPTIONS", "POST", "TRACE"] as const;
/** What the refusal is for a path the target rules pass: nothing for a reading method, else 405. */
const byMethod = (method: string) => (method === "GET" || method === "HEAD" ? null : 405);
/** How many spellings a seed adds to the fixed ones, for each name. */
const SEEDED_SPELLINGS = 10;
/** Every name with its spellings through escapes. */
const SPELLED_NAMES = NAMES.map((name, index) => ({
  name,
  spellings: spellingsOf(name, 3259 + index, SEEDED_SPELLINGS),
}));

/**
 * How many sets of headers the property over the withheld headers is run
 * with, and from which seed: the suite's own count, or a longer run asked
 * for by hand (`MW_DOCS_HEADER_RUNS`, `MW_DOCS_HEADER_SEED`).
 */
const HEADER_RUNS = Number(process.env.MW_DOCS_HEADER_RUNS ?? 2_000);
const HEADER_SEED =
  process.env.MW_DOCS_HEADER_SEED === undefined
    ? undefined
    : Number(process.env.MW_DOCS_HEADER_SEED);

/** What stands before the target's first `?` or `#`. */
const pathOf = (target: string) => target.split(/[?#]/)[0] ?? "";

/** Whether `decodeURIComponent` reads what stands before the target's first `?` or `#`. */
function pathReads(target: string): boolean {
  try {
    decodeURIComponent(pathOf(target));
    return true;
  } catch {
    return false;
  }
}

/**
 * A path from inside the data route's wrapper without the `/index` Next
 * takes off it: `/index/<path>` unless a segment is a parameter written
 * plainly, and `/index` alone, which is `/`.
 */
function withoutIndex(inside: string): string {
  if (inside === "/index") return "/";
  const parameter = inside.split("/").some((segment) => /^\[.+\]$/.test(segment));
  return inside.startsWith("/index/") && !parameter ? inside.slice("/index".length) : inside;
}

/** A segment the URL standard reads as "here" or "one up": one or two dots, each written plainly or as an escape. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/** Whether a path still holds a dot segment — which no reading by the URL standard leaves. */
const holdsADotSegment = (path: string) =>
  path.split("/").some((segment) => DOT_SEGMENT.test(segment));

/**
 * `path` as the URL standard reads its dot segments: "one up" takes the
 * segment before it away, "here" takes nothing, and either one at the end
 * of the path leaves an empty segment in its place. Written out here, and
 * not asked of the runtime's own parser, because that parser is not the
 * standard on every Node: the one in Node 22 leaves the dot segments of
 * some paths in place (`/a/.b/..`, `//.rsc/.`). A test below holds this
 * reading against the runtime's wherever the runtime left none.
 */
function withoutDotSegments(path: string): string {
  const segments = path.split("/").slice(1);
  const read = segments.reduce<string[]>((before, segment, at) => {
    if (!DOT_SEGMENT.test(segment)) return before.concat(segment);
    const up = segment.replaceAll(/%2e/gi, ".") === "..";
    const kept = up ? before.slice(0, -1) : before;
    return at === segments.length - 1 ? kept.concat("") : kept;
  }, []);
  return `/${read.join("/")}`;
}

/**
 * The path the server compares before a suffix comes off its end: the URL
 * standard's reading of the dot segments, then out of the data route's
 * wrapper and of the `/index` Next reads inside it. It is the path Next
 * has read wherever the runtime's parser reads the dot segments as the
 * standard does; of the characters the paths here are made of, a URL
 * parser changes nothing else.
 */
function unwrappedPath(path: string): string {
  const parsed = withoutDotSegments(path);
  const inside = /^\/_next\/data\/[^/]+(\/.*)\.json$/.exec(parsed)?.[1];
  return inside === undefined ? parsed : withoutIndex(inside);
}

/** That path without one flight suffix: what a name Next added is compared with. */
const comparedPath = (path: string) => unwrappedPath(path).replace(/\.rsc$/, "");

/** The pattern Next's page module reads a segment prefetch with. */
const SEGMENT_PREFETCH = /^(\/.*)\.segments(\/.*)\.segment\.rsc$/;

/**
 * `path` and every form of it as the late suffixes come off, until none is
 * left: under Next's pattern what stood before the prefetch suffix (and the
 * path with only its `.rsc` off), otherwise one `.rsc` off.
 */
function lateForms(path: string): string[] {
  const forms = [path];
  for (let at = path; ; ) {
    const before = SEGMENT_PREFETCH.exec(at)?.[1];
    if (before !== undefined) forms.push(at.slice(0, -".rsc".length));
    else if (!at.endsWith(".rsc")) return forms;
    at = before ?? at.slice(0, -".rsc".length);
    forms.push(at);
  }
}

/** Whether a form of `path` under the late suffixes is no name among `names` as it is spelled, and is one once decoded. */
const formSpellsAName = (path: string, names: readonly string[]) =>
  lateForms(path).some((form) => !names.includes(form) && names.includes(decodeURIComponent(form)));

/** Whether the target's path, in a form Next may compare, is no name of the build as it is spelled, and is one once decoded. */
function spellsAName(target: string, names: readonly string[] = NAMES): boolean {
  return pathReads(target) && formSpellsAName(unwrappedPath(pathOf(target)), names);
}

/** Whether the target's path, as the server compares it, is a name Next added itself, as it is spelled. */
function asksNextOwn(target: string, nextOwn: readonly string[] = NEXT_OWN): boolean {
  return pathReads(target) && nextOwn.includes(comparedPath(pathOf(target)));
}

/** The three reasons the server refuses a target that begins with a slash, and no other. */
const refusedOverTheBuild = (target: string) =>
  !pathReads(target) || spellsAName(target) || asksNextOwn(target);

/** The docs page's name with every bracket spelled through an escape, and with a single one. */
const SPELLED_WHOLLY = "/%5Blang%5D/docs/%5B%5B...slug%5D%5D";
const SPELLED_DOCS_PAGE = "/[lang]/docs/[[...slug]%5D";
const SEGMENT_PREFETCH_HEADERS = ROUTER_PREFETCH_HEADERS[3] as string;

/**
 * Spelled names behind a late suffix, each refused. Next alone answers the
 * first two 500, through a redirect, with the target written, and the last
 * two a 404 no cache keeps.
 */
const SPELLED_BEHIND_A_LATE_SUFFIX = [
  { target: `${SPELLED_WHOLLY}.segments/_tree.segment.rsc`, headers: "" },
  { target: `${SPELLED_DOCS_PAGE}.segments/_tree.segment.rsc`, headers: SEGMENT_PREFETCH_HEADERS },
  { target: `${SPELLED_WHOLLY}.rsc.rsc`, headers: "rsc: 1\r\n" },
  { target: `${SPELLED_WHOLLY}.rsc.rsc.rsc`, headers: "" },
];

/** Spelled names before what is no late suffix to Next: handed on. */
const SPELLED_BEFORE_NO_SUFFIX = [
  "/%5Blang%5D.RSC.rsc",
  "/%5Blang%5D.rsc.RSC",
  "/%5Blang%5D.prefetch.rsc",
  "/%5Blang%5D.segments/_tree.segment",
  "/%5Blang%5D.segments%2F_tree.segment.rsc",
  "/%5Blang%5D.SEGMENTS/_tree.segment.rsc",
  "/%5Blang%5D.segments/_tree.SEGMENT.rsc",
  "/%5Blang%5D.segments_tree.segment.rsc",
  "/%5Blang%5D.segments/_tree.segment.rsc.json",
  "/%5Blang%5D%2Ersc.rsc",
  // The prefetch suffix begins at the last `.segments/`: what stands before it is no name.
  "/%5Blang%5D.segments/a.segments/b.segment.rsc",
  "/x.segments/%5Blang%5D.segments/_tree.segment.rsc",
];

/** Targets Next answered 500 with a line that carried the target, query and all. */
const SPELLED_AND_500 = [
  "/%5Blang%5D",
  `/%5Blang%5D?${MARK}`,
  "/%5Blang%5D/docs/%5B%5B...slug%5D%5D",
];

/** Escapes that read and spell no name: Next's to answer, with the build's 404 or a handler's. */
const SPELLED_NO_NAME = [
  "/%255Blang%255D",
  "/%5Bx%5D",
  "/%5Blang%5D/docs",
  "/ja/%5Blang%5D",
  "/schema/%5Bcontract%5D/1",
];

/** Paths Next answered 500: a `%` without two hex digits after it, or bytes that are not UTF-8. */
const UNREADABLE_PATHS = [
  "/%",
  "/docs/%ZZ",
  `/${MARK}%E0%A4%A`,
  `/${MARK}%ff%fe`,
  "/%c0%ae",
  "/ja/docs/%E0%A4%A",
  "/schema/%E0%A4%A/1",
  "/icon.svg%E0",
];

/** The same failure in other places; some of these Next answered 404, 307 or 308. */
const MORE_UNREADABLE_PATHS = [
  "/docs/%2",
  "/docs/x%",
  "/%ff",
  "/%C3%28",
  "/%ED%A0%80",
  "/ja/%ZZ",
  "/ja/docs/%ZZ",
  "/en/%ZZ",
  "/en/%E0%A4%A",
  "/schema/%ZZ/1",
  "/api/search%",
  "/api/health%ZZ",
  "/_next/static/%ZZ",
  "/_next/static/%E0%A4%A",
  "/_next/image%ZZ",
  "/robots.txt%ZZ",
  "//%ZZ",
  "/%ZZ?x=1",
  `/%ZZ#${MARK}`,
];

/** Pieces a target is made of below: escapes that read, escapes that do not, and what ends a path. */
const PIECES = [
  "%",
  "%2",
  "%ZZ",
  "%E0%A4%A",
  "%ff",
  "%C3%28",
  "%25",
  "%2F",
  "%00",
  "%E3%81%82",
  "%41",
  "/",
  "/docs",
  "/ja",
  "/en",
  "/schema",
  "/api/search",
  "/_next/static",
  "/faq",
  "x",
  ".txt",
  // Names of the build and spellings of them, whole: alone they are a target.
  "/[lang]",
  "/%5Blang%5D",
  "/%5blang]",
  "/robots.txt",
  "/%72obots.txt",
  "/%34%30%34",
  "/api%2Fsearch",
  "/schema/%5Bcontract%5D/%5Bmajor%5D",
  SPELLED_WHOLLY,
  // The names Next added itself, whole: asked as they are spelled.
  ...NEXT_OWN,
  // What is taken off a path before it is compared with a name.
  "/.",
  "/..",
  "/%2e",
  "/.%2E",
  `/_next/data/${BUILD_ID}`,
  "/index",
  ".json",
  ".rsc",
  ".rsc",
  // The suffix of a segment prefetch, whole and in its two halves.
  ".segments/_tree.segment.rsc",
  ".segments/_tree.segment.rsc",
  ".segments/x",
  ".segment.rsc",
  "?",
  "?x=",
  "#",
];

/** How many targets are made from the pieces, for the function and for the real server. */
const MADE_TARGETS = 1_000;

/** A target of `pieces`: a path, so it begins with a slash, one added only where the first piece has none. */
const targetOf = (pieces: string[]) => {
  const joined = pieces.join("");
  return joined.startsWith("/") ? joined : `/${joined}`;
};

/** `count` targets from `seed`, the same ones on every run: one to five pieces each. */
function madeTargets(seed: number, count: number): string[] {
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const made = new Set<string>();
  while (made.size < count) {
    const pieces = Array.from({ length: 1 + next(5) }, () => PIECES[next(PIECES.length)]);
    made.add(targetOf(pieces as string[]));
  }
  return [...made];
}

/** What is put in front of a name Next added, below: readings Next takes off a path, and ones it does not. */
const BEFORE_A_NAME = [
  "/.",
  "/%2e",
  "/x/..",
  "/x/%2E%2e",
  `/_next/data/${BUILD_ID}`,
  "/_next/data/another",
  "/index",
  "/en",
  "/ja",
  "/docs",
  "/_next",
  "/api",
  "/",
];
/** What is put after it. */
const AFTER_A_NAME = [
  ".rsc",
  ".json",
  ".rsc.json",
  ".json.rsc",
  ".prefetch.rsc",
  ".segments/_tree.segment.rsc",
  ".action",
  ".html",
  ".txt",
  "/",
  "/.",
  "/x/..",
  "/index",
  "?x=1",
  "?_rsc=1",
];
/** Headers Next's own router sends for a page's data, and ones a platform in front of it sends. */
const ROUTER_HEADERS = [
  "",
  "",
  "rsc: 1\r\n",
  "rsc: 1\r\nnext-router-prefetch: 1\r\n",
  "rsc: 1\r\nnext-router-prefetch: 1\r\nnext-router-segment-prefetch: /_tree\r\n",
  "x-nextjs-data: 1\r\n",
  "x-matched-path: /_not-found\r\n",
  "x-invoke-path: /_global-error\r\n",
  "purpose: prefetch\r\n",
];

/** What is put in front of an app name spelled through escapes, below; a wrapper is closed with `.json`. */
const BEFORE_A_SPELLING = [
  "",
  "/x/..",
  `/_next/data/${BUILD_ID}`,
  `/_next/data/${BUILD_ID}/index`,
  "/en",
  "/ja",
];
/** What is put after it: the late suffixes, one flight suffix, and a slash Next sends on first. */
const AFTER_A_SPELLING = [...LATE_SUFFIXES, ".rsc", ".segments/_tree.segment.rsc/"];

/**
 * Requests around the app's names spelled through escapes, the same on every
 * run: every spelling of every name — which characters are escaped decides
 * whether Next reaches the output — behind each of
 * {@link BEFORE_A_SPELLING}, before each of {@link AFTER_A_SPELLING}, under
 * each of the headers Next's router sends. Like {@link madeAroundNextOwn},
 * none of this is made from a reading of a path.
 */
function madeAroundSpelledNames() {
  const asked: { method: string; target: string; headers: string }[] = [];
  for (const { name, spellings } of SPELLED_NAMES) {
    if (NEXT_OWN.includes(name)) continue;
    for (const spelling of spellings)
      for (const before of BEFORE_A_SPELLING)
        for (const after of AFTER_A_SPELLING)
          for (const headers of ROUTER_PREFETCH_HEADERS)
            asked.push({
              method: asked.length % 5 === 4 ? "HEAD" : "GET",
              target: `${before}${spelling}${after}${before.startsWith("/_next/data/") ? ".json" : ""}`,
              headers,
            });
  }
  return asked;
}

/** What closes a path inside the data route's wrapper, and the flight suffix, in every order. */
const CLOSINGS = ["", ".json", ".rsc", ".rsc.json", ".json.rsc"];

/**
 * Requests around the names Next added, the same on every run. Every name
 * behind every two things from {@link BEFORE_A_NAME} in either order, under
 * each of {@link CLOSINGS}; every name behind one thing and before one from
 * {@link AFTER_A_NAME}; then `seeded` more, up to three things before a name
 * and two after. The headers go round {@link ROUTER_HEADERS}. None of this
 * is made from the server's reading of a path: what is held over the
 * requests is what they are answered, whatever the server took them for.
 */
function madeAroundNextOwn(seed: number, seeded: number) {
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const pick = <T,>(from: readonly T[]) => from[next(from.length)] as T;
  // A doubled slash is sent on first; the path is asked for as it ends up.
  const joined = (before: string, name: string) => `${before}${name}`.replaceAll(/\/{2,}/g, "/");
  const targets = new Set<string>();
  const none = ["", ...BEFORE_A_NAME];
  for (const name of NEXT_OWN) {
    for (const first of none)
      for (const second of none)
        for (const closing of CLOSINGS)
          targets.add(`${joined(`${first}${second}`, name)}${closing}`);
    for (const before of none)
      for (const after of AFTER_A_NAME) targets.add(`${joined(before, name)}${after}`);
  }
  const systematic = targets.size;
  while (targets.size < systematic + seeded) {
    const before = Array.from({ length: next(4) }, () => pick(BEFORE_A_NAME)).join("");
    const after = Array.from({ length: next(3) }, () => pick(AFTER_A_NAME)).join("");
    targets.add(`${joined(before, pick(NEXT_OWN))}${after}`);
  }
  return [...targets].map((target, at) => ({
    method: at % 3 === 2 ? "HEAD" : "GET",
    target,
    headers: ROUTER_HEADERS[at % ROUTER_HEADERS.length] as string,
  }));
}

/** A file the build put under `.next/static` and one `public/` holds, as they are asked for: the first of each, by name. */
const firstFileOf = (directory: string) =>
  readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort()[0];
const STATIC_FILE = `/_next/static/chunks/${firstFileOf(join(DOCS_ROOT, ".next", "static", "chunks"))}`;
const PUBLIC_FILE = `/${firstFileOf(join(DOCS_ROOT, "public"))}`;
/** Pages there are, asked as a reader asks them. */
const REAL_PAGES = ["/", "/docs", "/ja", "/en", "/ja/docs", "/en/docs"];

/**
 * The paths a dot segment is put around, behind a segment that begins with
 * a dot: every name Next added and every name the app made, pages and files
 * there are — each as it is, and the names Next added also before the
 * flight suffix, inside the data route's wrapper, under its `/index` and
 * before the suffix of a segment prefetch. The names Next added and the
 * pages, as they are, stand behind every one of {@link DOT_LED_SEGMENTS};
 * the rest go round them. A name with a segment of its own that begins with
 * a dot would not make the shape, and is left out.
 */
const DOT_LED_AROUND = [
  ...[...NEXT_OWN, ...REAL_PAGES].map((around) => ({ around, leds: DOT_LED_SEGMENTS })),
  ...[
    ...NEXT_OWN.flatMap((name) => [
      `${name}.rsc`,
      `/_next/data/${BUILD_ID}${name}.json`,
      `/_next/data/${BUILD_ID}/index${name}.json`,
      `${name}.segments/_tree.segment.rsc`,
    ]),
    ...APP_NAMES,
    "/docs.rsc",
    `/_next/data/${BUILD_ID}/docs.json`,
    STATIC_FILE,
    PUBLIC_FILE,
  ].map((around, index) => ({
    around,
    leds: [DOT_LED_SEGMENTS[index % DOT_LED_SEGMENTS.length] as string],
  })),
].filter(({ around }) => !around.includes("/."));

/** Every spelling made around them, with the path it was made around. */
const DOT_LED_SPELLINGS = DOT_LED_AROUND.flatMap(({ around, leds }) =>
  dotLedSpellingsOf(around, leds).map((made) => ({ around, ...made })),
);

/**
 * Where Next sends a file from, and the directories on disk such a place
 * may stand for — more than Next reads: a walk is made for every one, and
 * what is held is only that none arrives.
 */
const FILE_PLACES = [
  "/_next/static",
  "/_next/static/chunks",
  "/_next/static/media",
  "/_next/image",
  "/_next",
  "/_next/data",
  `/_next/data/${BUILD_ID}`,
  "/",
  "/docs",
].map((place) => ({
  place,
  directories: [
    ...(place.startsWith("/_next") ? [join(".next", place.slice("/_next".length))] : []),
    ...(place.startsWith("/_next/data/") ? [join(".next", "server", "app")] : []),
    join("public", place),
    join(".next", "server", "app", place),
    join(".next", "server", "pages", place),
  ].map((directory) => resolve(DOCS_ROOT, directory)),
}));

/**
 * Files on disk that are no page and no file of the host: the build's own
 * records, the app's source, the repository's. Not the build's
 * `_not-found.html`: its bytes are the body of every 404 the build answers.
 */
const NOT_SERVED_FILES = [
  ".next/BUILD_ID",
  ".next/package.json",
  ".next/routes-manifest.json",
  ".next/prerender-manifest.json",
  ".next/required-server-files.json",
  ".next/app-path-routes-manifest.json",
  ".next/server/pages-manifest.json",
  ".next/server/app-paths-manifest.json",
  ".next/server/app/_global-error.html",
  "package.json",
  "server.mts",
  "next.config.mjs",
  "lib/next-handoff.ts",
  "../../package.json",
  "../../pnpm-workspace.yaml",
].map((file) => resolve(DOCS_ROOT, file));

/**
 * A walk from every place up none to four directories and down to each of
 * those files that lies below where the walk has come to, behind a dot
 * segment behind a segment that begins with a dot, and its control.
 */
function dotLedWalks() {
  // One spelling can stand for a walk from more than one directory: it keeps every file it goes towards.
  const walks = new Map<string, { target: string; to: string[]; shaped: boolean }>();
  const walk = (target: string, to: string, shaped: boolean) => {
    const known = walks.get(target) ?? { target, to: [], shaped };
    if (!known.to.includes(to)) known.to.push(to);
    walks.set(target, known);
  };
  for (const { place, directories } of FILE_PLACES)
    for (const directory of directories)
      for (let levels = 0; levels <= 4; levels += 1) {
        const from = resolve(directory, ...Array.from({ length: levels }, () => ".."));
        // Not above the repository: a walk spells no directory of the machine it runs on.
        if (!`${from}${sep}`.startsWith(`${REPO_ROOT}${sep}`)) continue;
        for (const to of NOT_SERVED_FILES) {
          if (!to.startsWith(`${from}${sep}`)) continue;
          const down = relative(from, to).split(sep).join("/");
          // The segments go round, the same on every run.
          const led = DOT_LED_SEGMENTS[walks.size % DOT_LED_SEGMENTS.length] as string;
          const { spelling, control } = dotLedWalk(place, levels, down, led);
          walk(spelling, to, true);
          walk(control, to, false);
        }
      }
  return [...walks.values()];
}

describe("the refusal in front of Next", () => {
  test("the methods handed to Next are exactly GET and HEAD", () => {
    assert.equal(Object.isFrozen(HANDED_TO_NEXT_METHODS), true);
    // Every method Node parses, walked: the ones not refused are those two.
    assert.equal(METHODS.length > 30, true, `Node names ${METHODS.length} methods`);
    assert.equal(METHODS.includes("OPTIONS"), true);
    assert.deepEqual(
      METHODS.filter((method) => handoffRefusal(method, "/docs", PRODUCTION) === null).sort(),
      ["GET", "HEAD"],
    );
  });

  test("any other method is 405 with the two in Allow and no body, on a page, a handler or a file", () => {
    for (const target of ["/api/search", "/schema/candidate-profile/1", "/_next/static/x.js"])
      assert.deepEqual(
        handoffRefusal("OPTIONS", target, OVER_THE_BUILD),
        { status: 405, headers: { "Content-Length": "0", Allow: ALLOW } },
        target,
      );
    for (const method of METHODS.filter((method) => !HANDED_TO_NEXT_METHODS.includes(method)))
      assert.deepEqual(
        handoffRefusal(method, "/docs", PRODUCTION),
        { status: 405, headers: { "Content-Length": "0", Allow: ALLOW } },
        method,
      );
    // A spelling Node's parser would not pass is refused all the same.
    for (const method of [undefined, "", "get", "GET ", "TRACK"])
      assert.equal(handoffRefusal(method, "/docs", PRODUCTION)?.status, 405, String(method));
  });

  test("a target that does not begin with a slash is 400, whatever the method", () => {
    for (const target of [
      undefined,
      "",
      "*",
      `*${MARK}`,
      "http://",
      `http://[${MARK}/x`,
      `http://${MARK}.example.com/docs`,
      `https://${MARK}.example.com/`,
      `${MARK}.example.com:443`,
      `?${MARK}`,
    ])
      for (const method of ["GET", "OPTIONS", "POST", "TRACE"])
        assert.deepEqual(
          handoffRefusal(method, target, PRODUCTION),
          { status: 400, headers: { "Content-Length": "0" } },
          `${method} ${target}`,
        );
    for (const target of ["/", "/docs", `//${MARK}/x`, `/\\${MARK}`])
      assert.equal(handoffRefusal("GET", target, PRODUCTION), null, target);
  });

  test("a path whose percent escapes do not read is 400, whatever the method", () => {
    for (const target of [...UNREADABLE_PATHS, ...MORE_UNREADABLE_PATHS])
      for (const method of ["GET", "HEAD", "OPTIONS", "POST", "TRACE"])
        assert.deepEqual(
          handoffRefusal(method, target, PRODUCTION),
          { status: 400, headers: { "Content-Length": "0" } },
          `${method} ${target}`,
        );
    // What follows the path is not read, and escapes that read are handed on.
    for (const target of [
      "/docs?x=%E0%A4%A",
      "/?%ZZ",
      "/docs/faq#%ZZ",
      "/docs?x=1#%",
      "/api/search?query=%ZZ",
      "/%00",
      "/%2F",
      "/%25",
      "/docs/%E3%81%82",
    ])
      assert.equal(handoffRefusal("GET", target, PRODUCTION), null, target);
  });

  test("told no name, a target that begins with a slash is 400 exactly when its path does not decode", () => {
    const piece = fc.oneof(
      fc.constantFrom(...PIECES),
      fc.string({ unit: "binary", maxLength: 4 }),
      fc.stringMatching(/^%[0-9A-Fa-f]{2}$/),
    );
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 8 }),
        fc.constantFrom(...MADE_METHODS),
        (pieces, method) => {
          const target = targetOf(pieces);
          const refusal = handoffRefusal(method, target, PRODUCTION);
          // The target rule comes first: an unreadable path is 400 under any method.
          assert.equal(
            refusal === null ? null : refusal.status,
            pathReads(target) ? byMethod(method) : 400,
            `${method} ${target}`,
          );
        },
      ),
      { numRuns: 2_000 },
    );
    // The made targets hold both kinds, so neither side of the rule is held over nothing.
    const made = madeTargets(3262, MADE_TARGETS);
    const unreadable = made.filter((target) => !pathReads(target));
    assert.equal(unreadable.length >= 100, true, `${unreadable.length} unreadable`);
    assert.equal(made.length - unreadable.length >= 100, true, `${made.length} made`);
    // Some of the readable ones spell a name of the build, and some ask for
    // one Next added itself; the server refuses those too, and nothing else.
    const spelling = made.filter((target) => spellsAName(target));
    assert.equal(spelling.length >= 8, true, `${spelling.length} spell a name`);
    const own = made.filter((target) => asksNextOwn(target));
    assert.equal(own.length >= 8, true, `${own.length} ask for a name Next added`);
    for (const target of made)
      assert.equal(
        handoffRefusal("GET", target, OVER_THE_BUILD)?.status ?? null,
        refusedOverTheBuild(target) ? 400 : null,
        target,
      );
    // And both stand under the routes there are, not only behind a doubled slash.
    for (const under of ["/docs", "/ja", "/schema", "/api/search", "/_next/static"])
      for (const reads of [true, false])
        assert.equal(
          made.some((target) => target.startsWith(under) && pathReads(target) === reads),
          true,
          `${under}, ${reads ? "readable" : "unreadable"}`,
        );
  });

  test("the names are read from the build, and hold every shape found by walking app/", () => {
    assert.equal(NAMES.length >= 10, true, `the build names ${NAMES.length} outputs`);
    for (const name of NAMES) assert.equal(name.startsWith("/"), true, name);
    // Both kinds: a name can be spelled through an escape with no bracket in it.
    assert.equal(
      NAMES.some((name) => name.includes("[")),
      true,
    );
    assert.equal(
      NAMES.some((name) => !name.includes("[")),
      true,
    );
    const { pages, handlers } = walkedShapes(join(DOCS_ROOT, "app"));
    assert.notEqual(pages.length, 0);
    assert.notEqual(handlers.length, 0);
    assert.deepEqual(
      [...pages, ...handlers].filter((shape) => !NAMES.includes(shape)),
      [],
    );
    // Every name has the fixed spellings that differ from it and the seeded ones.
    for (const { name, spellings } of SPELLED_NAMES) {
      // `/404` has seven: three digits, and a digit's escape has one case.
      assert.equal(spellings.length >= 7, true, `${name}: ${spellings.length}`);
      assert.equal(new Set(spellings).size, spellings.length, name);
      for (const spelling of spellings) {
        assert.notEqual(spelling, name);
        assert.equal(decodeURIComponent(spelling), name, spelling);
        assert.equal(NAMES.includes(spelling), false, spelling);
      }
    }
  });

  test("a path that names a build output only once decoded is 400, whatever the method", () => {
    const refusal = { status: 400, headers: { "Content-Length": "0" } };
    for (const { spellings } of SPELLED_NAMES)
      for (const spelling of spellings)
        for (const method of ["GET", "HEAD", "OPTIONS", "POST", "TRACE"])
          assert.deepEqual(
            handoffRefusal(method, spelling, OVER_THE_BUILD),
            refusal,
            `${method} ${spelling}`,
          );
    for (const target of [...SPELLED_AND_500, "/%5Blang%5D#x", `/%72obots.txt?${MARK}=%ZZ`])
      assert.deepEqual(handoffRefusal("GET", target, OVER_THE_BUILD), refusal, target);
    // Behind a dot segment or inside the data route's wrapper, the same path is compared.
    for (const { name, spellings } of SPELLED_NAMES) {
      for (const spelling of spellings)
        for (const target of wrappingsOf(spelling, BUILD_ID))
          assert.deepEqual(handoffRefusal("GET", target, OVER_THE_BUILD), refusal, target);
      // Before the flight suffix too, which Next takes off last.
      for (const spelling of spellings.slice(0, 3))
        for (const target of [`${spelling}.rsc`, ...wrappingsOf(`${spelling}.rsc`, BUILD_ID)])
          assert.deepEqual(handoffRefusal("GET", target, OVER_THE_BUILD), refusal, target);
      // Under the `/index` Next takes off a path inside the wrapper — which
      // stays where a segment of the spelling is still a parameter, plainly.
      for (const spelling of spellings)
        for (const target of indexWrappingsOf(spelling, BUILD_ID))
          assert.equal(
            handoffRefusal("GET", target, OVER_THE_BUILD)?.status ?? null,
            spelling.split("/").some((segment) => /^\[.+\]$/.test(segment)) ? null : 400,
            target,
          );
      // Behind every late suffix, as it is and behind the other readings.
      for (const spelling of spellings)
        for (const suffix of LATE_SUFFIXES)
          assert.deepEqual(
            handoffRefusal("GET", `${spelling}${suffix}`, OVER_THE_BUILD),
            refusal,
            `${spelling}${suffix}`,
          );
      for (const suffix of LATE_SUFFIXES)
        for (const target of wrappingsOf(`${spellings[0]}${suffix}`, BUILD_ID))
          assert.deepEqual(handoffRefusal("GET", target, OVER_THE_BUILD), refusal, target);
      // A name as it is spelled is handed on behind them — one Next added too:
      // that rule reads one flight suffix, and no more.
      for (const suffix of LATE_SUFFIXES)
        assert.equal(
          handoffRefusal("GET", `${name}${suffix}`, OVER_THE_BUILD),
          null,
          `${name}${suffix}`,
        );
      if (NEXT_OWN.includes(name)) continue;
      for (const target of readingsOf(name, BUILD_ID))
        assert.equal(handoffRefusal("GET", target, OVER_THE_BUILD), null, target);
    }
    for (const { target } of SPELLED_BEHIND_A_LATE_SUFFIX)
      for (const method of ["GET", "HEAD", "OPTIONS", "POST", "TRACE"])
        assert.deepEqual(handoffRefusal(method, target, OVER_THE_BUILD), refusal, target);
    // Where a prefetch suffix comes off, the path with only its `.rsc` off is
    // compared too: a name that ends the way that form does is still refused.
    assert.deepEqual(
      handoffRefusal("GET", "/%5Bx%5D.segments/y.segment.rsc", told(["/[x].segments/y.segment"])),
      refusal,
    );
    assert.equal(
      handoffRefusal("GET", "/[x].segments/y.segment.rsc", told(["/[x].segments/y.segment"])),
      null,
    );
    // What is no late suffix to Next is none here: escaped, in upper case, or cut short.
    for (const target of SPELLED_BEFORE_NO_SUFFIX)
      assert.equal(handoffRefusal("GET", target, OVER_THE_BUILD), null, target);
    // A name the app made is handed on as it is spelled, and so is a spelling of no name.
    for (const target of [
      ...APP_NAMES,
      ...SPELLED_NO_NAME,
      "/%5Blang%5D/",
      "/%5Blang%5D/.",
      "/%5Blang%5D/x/..",
      "//%5Blang%5D",
      "/..%2F%5Blang%5D",
      "/.../%5Blang%5D",
      "/_next/data/%5Blang%5D.json",
      `/_next/data/${BUILD_ID}/%5Blang%5D`,
      `/_next/%64ata/${BUILD_ID}/%5Blang%5D.json`,
      `/_next/data/${BUILD_ID}/%5Blang%5D%2Ejson`,
      // The wrapper is taken off once, and is spelled in lower case.
      `/_next/data/${BUILD_ID}/_next/data/${BUILD_ID}/%5Blang%5D.json.json`,
      `/_next/data/${BUILD_ID}/%5Blang%5D.JSON`,
      `/_NEXT/data/${BUILD_ID}/%5Blang%5D.json`,
      "/[lang]?%5Blang%5D",
      "/docs?/%5Blang%5D",
      "/docs/%E3%81%82",
    ])
      assert.equal(handoffRefusal("GET", target, OVER_THE_BUILD), null, target);
    // The names are the argument: a server told none refuses none of these.
    for (const { spellings } of SPELLED_NAMES)
      for (const spelling of spellings)
        assert.equal(handoffRefusal("GET", spelling, PRODUCTION), null, spelling);
  });

  test("the names Next added itself are the ones no file under app/ answers, and there are some", () => {
    assert.notEqual(NEXT_OWN.length, 0);
    assert.notEqual(APP_NAMES.length, 0);
    for (const name of NEXT_OWN) assert.equal(NAMES.includes(name), true, name);
    // Every shape found by walking app/ is the app's: none of them is refused as it is spelled.
    const { pages, handlers } = walkedShapes(join(DOCS_ROOT, "app"));
    for (const shape of [...pages, ...handlers])
      assert.equal(APP_NAMES.includes(shape), true, shape);
  });

  test("a path that asks for a name Next added itself is 400, whatever the method", () => {
    const refusal = { status: 400, headers: { "Content-Length": "0" } };
    for (const name of NEXT_OWN) {
      for (const reading of readingsOf(name, BUILD_ID))
        for (const target of [reading, `${reading}?x=1`, `${reading}?${MARK}`, `${reading}#x`])
          for (const method of ["GET", "HEAD", "OPTIONS", "POST", "TRACE"])
            assert.deepEqual(
              handoffRefusal(method, target, OVER_THE_BUILD),
              refusal,
              `${method} ${target}`,
            );
      // What is not that name: Next sends a slash on, and the rest is the build's 404.
      for (const target of [
        `${name}/`,
        `/${name}`,
        `${name}/x`,
        `/ja${name}`,
        `/en${name}`,
        `${name}x`,
        `${name}.RSC`,
        `${name}.rsc.rsc`,
        `${name}.rsc/`,
        `${name}.html`,
        `${name}.json`,
        `${name}%2Ersc`,
        `${name}%20`,
        `/_next/data/${BUILD_ID}${name}.json.rsc`,
        `/_next/data/${BUILD_ID}${name}`,
        `/_next/data${name}.json`,
        // The `/index` is taken off once, inside the wrapper, in lower case.
        `/index${name}`,
        `/index${name}.rsc`,
        `/_next/data/${BUILD_ID}/index/index${name}.json`,
        `/_next/data/${BUILD_ID}/Index${name}.json`,
        `/_next/data/${BUILD_ID}/x/index${name}.json`,
        `/_next/data/${BUILD_ID}/index/[x]${name}.json`,
        `/_next/data/${BUILD_ID}/index${name}/[x].json`,
        `/docs?${name}`,
        `/docs#${name}`,
      ])
        assert.equal(handoffRefusal("GET", target, OVER_THE_BUILD), null, target);
      // A name with letters in it is not the same name in upper case.
      if (name.toUpperCase() !== name)
        assert.equal(handoffRefusal("GET", name.toUpperCase(), OVER_THE_BUILD), null, name);
      // Which names are Next's own is the argument: told none, the name is handed on.
      assert.equal(handoffRefusal("GET", name, told(NAMES)), null, name);
      assert.equal(handoffRefusal("GET", `${name}.rsc`, told(NAMES)), null, name);
    }
    // A name the app made is not refused before the flight suffix either.
    for (const name of APP_NAMES)
      assert.equal(handoffRefusal("GET", `${name}.rsc`, OVER_THE_BUILD), null, name);
  });

  test("for any names, a path is 400 exactly when it does not read, only its decoded form is a name, or it is a name Next added", () => {
    // No dot and no `/_next/data`: the names here are compared as they are asked.
    const char = fc.constantFrom("[", "]", "a", "b", "-", "/", "_", "%", "5", "B", "あ");
    const name = fc.array(char, { maxLength: 6 }).map((chars) => `/${chars.join("")}`);
    /** A name with each character escaped or not, in either case of hex. */
    const spellingOf = (of: string) =>
      fc.array(fc.constantFrom(0, 1, 2), { minLength: of.length, maxLength: of.length }).map(
        (how) =>
          `/${[...of]
            .slice(1)
            .map((written, at) => {
              const hex = [...Buffer.from(written)].map(
                (byte) => `%${byte.toString(16).padStart(2, "0")}`,
              );
              return how[at] === 0
                ? written
                : how[at] === 1
                  ? hex.join("")
                  : hex.join("").toUpperCase();
            })
            .join("")}`,
      );
    const seen = { spelled: 0, own: 0, named: 0, other: 0 };
    fc.assert(
      fc.property(
        fc.uniqueArray(name, { minLength: 1, maxLength: 5 }).chain((names) =>
          fc.record({
            names: fc.constant(names),
            nextOwn: fc.subarray(names),
            path: fc.oneof(
              fc.constantFrom(...names).chain(spellingOf),
              fc.constantFrom(...names),
              name,
            ),
            // Next takes the late suffixes off, spelled in lower case, until none is left.
            suffix: fc.constantFrom(
              "",
              "",
              ".rsc",
              ".rsc.rsc",
              ".RSC",
              ".segments/_tree.segment.rsc",
              ".rsc.segments/a/b.segment.rsc",
              ".segments/.segment.rsc.rsc",
              ".segments/x.segment",
              ".segments/x.segments/y.segment.rsc",
            ),
            after: fc.constantFrom("", "?x", "#x", "?%5B", "?%ZZ"),
            method: fc.constantFrom(...MADE_METHODS),
          }),
        ),
        ({ names, nextOwn, path, suffix, after, method }) => {
          const options = told(names, nextOwn);
          const target = `${path}${suffix}${after}`;
          const refusal = handoffRefusal(method, target, options);
          // A name may hold a `%` of its own; its spelling can then fail to read.
          const readable = pathReads(target);
          const compared = `${path}${suffix}`.replace(/\.rsc$/, "");
          const spelling = readable && formSpellsAName(`${path}${suffix}`, names);
          const own = readable && nextOwn.includes(compared);
          // The target rules come before the method rule.
          const expected = !readable || spelling || own ? 400 : byMethod(method);
          assert.equal(refusal === null ? null : refusal.status, expected, `${method} ${target}`);
          // The same answer behind what is taken off before the path is compared.
          for (const wrapped of wrappingsOf(`${path}${suffix}`, "b"))
            assert.equal(
              handoffRefusal(method, `${wrapped}${after}`, options)?.status ?? null,
              expected,
              wrapped,
            );
          // And under the wrapper's `/index`, unless a segment is a parameter:
          // then the `/index` stays, and the path is a name only by chance.
          const kept = `${path}${suffix}`.split("/").some((segment) => /^\[.+\]$/.test(segment));
          const under = kept ? `/index${path}${suffix}` : `${path}${suffix}`;
          const underIndex =
            !readable ||
            nextOwn.includes(under.replace(/\.rsc$/, "")) ||
            formSpellsAName(under, names)
              ? 400
              : byMethod(method);
          for (const wrapped of indexWrappingsOf(`${path}${suffix}`, "b").slice(0, 1))
            assert.equal(
              handoffRefusal(method, `${wrapped}${after}`, options)?.status ?? null,
              underIndex,
              wrapped,
            );
          if (!readable) return;
          if (own) seen.own += 1;
          else if (spelling) seen.spelled += 1;
          else if (names.includes(compared)) seen.named += 1;
          else seen.other += 1;
        },
      ),
      { numRuns: 8_000 },
    );
    // Each side of the rule was met: none is held over nothing.
    for (const [kind, count] of Object.entries(seen))
      assert.equal(count >= 200, true, `${kind}: ${count}`);
  });

  test("the late suffixes come off as Next's pattern takes them, in steps the path's length bounds", () => {
    const piece = fc.constantFrom(
      ".rsc",
      ".segments/",
      ".segments",
      ".segment.rsc",
      ".segment",
      "/_tree",
      "/",
      "a",
      "%5B",
      ".",
    );
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 40 }),
        fc.constantFrom(0, 8, 40, 10_000),
        (pieces, longest) => {
          const path = `/${pieces.join("")}`;
          const { forms, steps } = lateSuffixForms(path, longest);
          assert.deepEqual(
            forms,
            lateForms(path).filter((form) => form.length <= longest),
            path,
          );
          assert.equal(steps <= 2 * path.length + 2, true, `${steps} steps for ${path}`);
        },
      ),
      { numRuns: 4_000 },
    );
    // Suffixes stacked by the thousand: the steps stay within the length, and
    // only the forms short enough to spell a name are made.
    const stacks = [
      `/%5Bx%5D${".rsc".repeat(4_000)}`,
      `/%5Bx%5D${".segments/_tree.segment.rsc".repeat(2_000)}`,
      `/%5Bx%5D${".segments/a.segment.rsc".repeat(1_000)}${".rsc".repeat(1_000)}`,
      // No `.segments/` to find: one `.rsc` comes off and the rest is no suffix.
      `/%5Bx%5D${".segment.rsc".repeat(4_000)}`,
      `/%5Bx%5D${"/a".repeat(8_000)}${".segment.rsc.rsc".repeat(2)}`,
      `/%5Bx%5D${".segments/".repeat(2_000)}${".segment.rsc".repeat(2_000)}`,
    ];
    for (const path of stacks) {
      const { forms, steps } = lateSuffixForms(path, 30);
      assert.equal(steps <= 2 * path.length + 2, true, `${steps} steps for ${path.length}`);
      // A form is at least four characters shorter than the one before it, or its dead end.
      assert.equal(forms.length <= 30 / 2, true, `${forms.length} forms`);
      for (const form of forms) assert.equal(form.length <= 30, true);
    }
    // And the name under the whole stack is refused.
    for (const path of stacks.slice(0, 3))
      assert.equal(handoffRefusal("GET", path, told(["/[x]"]))?.status, 400, path.slice(0, 40));
  });

  test("the dot segments are read as the URL standard reads them: the runtime's parser agrees wherever it leaves none", () => {
    // The standard's own examples of a path, and the ones Node 22's parser leaves as they are.
    const read: [path: string, as: string][] = [
      ["/a/b/../c", "/a/c"],
      ["/a/./b", "/a/b"],
      ["/a/..", "/"],
      ["/a/.", "/a/"],
      ["/..", "/"],
      ["/../../a", "/a"],
      ["/a/%2e%2E/b", "/b"],
      ["/a/.%2e", "/"],
      ["/a/%2e", "/a/"],
      ["/a/...", "/a/..."],
      ["/a/.b", "/a/.b"],
      ["/a/%2eb/c", "/a/%2eb/c"],
      ["//.rsc/.", "//.rsc/"],
      ["/a/.b/..", "/a/"],
      ["/a/.b/../", "/a/"],
      ["/a/.b/c/..", "/a/.b/"],
      ["//.b/..", "//"],
    ];
    for (const [path, as] of read) assert.equal(withoutDotSegments(path), as, path);
    const piece = fc.constantFrom(
      "/",
      ".",
      "..",
      "%2e",
      "%2E",
      "...",
      "x",
      ".x",
      ".rsc",
      "x.",
      "%5Bx%5D",
      "%2F",
      "%25",
    );
    let agreed = 0;
    let leftByTheRuntime = 0;
    const held = (seed: number) =>
      fc.assert(
        fc.property(fc.array(piece, { maxLength: 12 }), (pieces) => {
          const path = targetOf(pieces);
          const standard = withoutDotSegments(path);
          assert.equal(holdsADotSegment(standard), false, `${path} read as ${standard}`);
          const runtime = new URL(`http://n${path}`).pathname;
          // A parser that leaves a dot segment has not read the path as the standard does.
          if (holdsADotSegment(runtime)) {
            leftByTheRuntime += 1;
            return;
          }
          assert.equal(standard, runtime, path);
          agreed += 1;
        }),
        { numRuns: 20_000, seed },
      );
    for (const seed of [-495616672, 3281, 1]) held(seed);
    // The runtime's parser was the judge of nearly every path, not of a few.
    assert.equal(
      agreed >= 50_000,
      true,
      `${agreed} agreed, ${leftByTheRuntime} left by the runtime`,
    );
  });

  test("dot segments are read as the URL standard reads them, and nothing else is", () => {
    // A dot segment behind a segment that begins with a dot: refused where the name is spelled.
    for (const target of [
      "/a/.b/../../%5Blang%5D",
      "//.rsc/../../%5Blang%5D",
      "/a/.b/../../%5Blang%5D.rsc",
      "/x/.rsc/../.././%5Blang%5D",
    ])
      assert.equal(handoffRefusal("GET", target, told(["/[lang]"]))?.status, 400, target);
    for (const target of ["//.rsc/.", "/a/.b/..", "/a/.b/../[lang]", "/a/.b/../%5Blang%5D"])
      assert.equal(handoffRefusal("GET", target, told(["/[lang]"])), null, target);
    const piece = fc.constantFrom(
      "/",
      ".",
      "..",
      "%2e",
      "%2E",
      "...",
      "x",
      "[lang]",
      "%5Blang%5D",
      "robots.txt",
      "_next/data",
      "index",
      ".json",
      ".rsc",
      ".rsc",
      ".segments/x.segment.rsc",
      "%2F",
      "%25",
    );
    // One name, so the refusal says which path was compared: the one a URL
    // parser gives, with one flight suffix off or with every late suffix off.
    const seen = { spelled: 0, late: 0, own: 0, handedOn: 0 };
    const held = (seed?: number) =>
      fc.assert(
        fc.property(fc.array(piece, { maxLength: 10 }), (pieces) => {
          const target = targetOf(pieces);
          const unwrapped = unwrappedPath(target);
          const compared = comparedPath(target);
          const bare = lateForms(unwrapped).at(-1) as string;
          for (const name of [decodeURIComponent(compared), decodeURIComponent(bare), "/[lang]"]) {
            const spelling = formSpellsAName(unwrapped, [name]);
            assert.equal(
              handoffRefusal("GET", target, told([name]))?.status ?? null,
              spelling ? 400 : null,
              `${target} against ${name}`,
            );
            // The same name as one Next added: refused as it is spelled as
            // well, behind one flight suffix and no more.
            assert.equal(
              handoffRefusal("GET", target, told([name], [name]))?.status ?? null,
              spelling || compared === name ? 400 : null,
              `${target} against ${name}, Next's own`,
            );
            if (!spelling) seen[compared === name ? "own" : "handedOn"] += 1;
            else if (compared !== name && decodeURIComponent(compared) === name) seen.spelled += 1;
            else seen.late += 1;
          }
        }),
        {
          numRuns: 3_000,
          // Paths a parser was seen to read another way than the standard.
          examples: [[["/", "/", ".rsc", "/", "."]], [["x", "/", ".rsc", "/", ".."]]],
          ...(seed === undefined ? {} : { seed }),
        },
      );
    held();
    // Seeds under which a spelled name behind stacked suffixes, or a dot
    // segment behind a segment that begins with a dot, is drawn early.
    for (const seed of [-1391470035, -495616672, 3268, 1]) held(seed);
    // Each side was met, the names found only under the late suffixes among them.
    for (const [kind, count] of Object.entries(seen))
      assert.equal(count >= 200, true, `${kind}: ${count}`);
  });

  test("the spellings behind a segment that begins with a dot have the shape, their controls do not, and the standard reads both as written", () => {
    assert.equal(DOT_LED_SPELLINGS.length >= 300, true, `${DOT_LED_SPELLINGS.length} made`);
    for (const { around, spelling, control, reads } of DOT_LED_SPELLINGS) {
      assert.equal(behindADotLedSegment(spelling), true, spelling);
      assert.equal(behindADotLedSegment(control), false, control);
      assert.notEqual(spelling, control);
      // Written from where the pieces were put, and the same by the reading above.
      assert.equal(withoutDotSegments(spelling), reads, spelling);
      assert.equal(withoutDotSegments(control), reads, control);
      assert.equal([around, `/${around}`, `${around}/`].includes(reads), true, spelling);
    }
    // Every segment that begins with a dot stands in each place a dot segment
    // is put, around every name Next added and every page.
    for (const led of DOT_LED_SEGMENTS)
      for (const around of [...NEXT_OWN, ...REAL_PAGES])
        for (const reads of [around, `/${around}`, `${around}/`])
          assert.equal(
            DOT_LED_SPELLINGS.some(
              (made) =>
                made.around === around &&
                made.reads === reads &&
                made.spelling.includes(`/${led}/`),
            ),
            true,
            `${around} behind ${led}, read as ${reads}`,
          );
    // And every path has a spelling read as each of the three.
    for (const { around } of DOT_LED_AROUND)
      for (const reads of [around, `/${around}`, `${around}/`])
        assert.equal(
          DOT_LED_SPELLINGS.some((made) => made.around === around && made.reads === reads),
          true,
          `${around}, read as ${reads}`,
        );
    // The shape itself, on paths written out: each condition alone takes a path out of it.
    for (const path of [
      "/a/.b/..",
      "//.rsc/.",
      "/a/.b/../../_not-found",
      "/a/.b/c/./d",
      "/a/.b/x/..",
    ])
      assert.equal(behindADotLedSegment(path), true, path);
    for (const path of [
      "/a/b/..",
      "/.b/..",
      "/a/.b",
      "/a/.b/c",
      "/a/..b/..",
      "/a/./.b/..",
      "/a/../.b/..",
      "/a/.b/%2e%2e",
      "/a/.b/../%5Bx%5D",
      "/a/.b/../\\x",
      "/a/.b/../あ",
      "/a/.b/...",
    ])
      assert.equal(behindADotLedSegment(path), false, path);
    // The walks towards files: the same shape, and every one has a control.
    const walks = dotLedWalks();
    assert.equal(walks.length >= 300, true, `${walks.length} walks`);
    for (const { target, shaped } of walks)
      assert.equal(behindADotLedSegment(target), shaped, target);
  });

  test("a spelling behind a segment that begins with a dot is refused exactly as the path the URL standard reads it as", () => {
    const refusedBehind = new Set<string>();
    const handedOnBehind = new Set<string>();
    for (const { around, spelling, control, reads } of DOT_LED_SPELLINGS)
      for (const method of ["GET", "HEAD", "OPTIONS"]) {
        const standard = handoffRefusal(method, reads, OVER_THE_BUILD);
        assert.deepEqual(handoffRefusal(method, spelling, OVER_THE_BUILD), standard, spelling);
        assert.deepEqual(handoffRefusal(method, control, OVER_THE_BUILD), standard, control);
        if (method !== "GET") continue;
        (standard === null ? handedOnBehind : refusedBehind).add(around);
      }
    // Around every name Next added there is a spelling that is refused and one that is handed on.
    for (const name of NEXT_OWN) {
      assert.equal(refusedBehind.has(name), true, `${name}: none refused`);
      assert.equal(handedOnBehind.has(name), true, `${name}: none handed on`);
    }
    // And a name the app made is handed on behind every one of them.
    for (const name of [...APP_NAMES, ...REAL_PAGES])
      if (DOT_LED_AROUND.some(({ around }) => around === name))
        assert.equal(refusedBehind.has(name), false, name);
  });

  test("a refusal carries noindex where the deployment's answers do", () => {
    const noindex = { ...OVER_THE_BUILD, noindex: true };
    for (const target of ["*", "/docs/%ZZ", "/%5Blang%5D", "/%72obots.txt", ...NEXT_OWN])
      assert.deepEqual(handoffRefusal("GET", target, noindex)?.headers, {
        "Content-Length": "0",
        "X-Robots-Tag": "noindex",
      });
    assert.deepEqual(handoffRefusal("POST", "/docs", noindex)?.headers, {
      "Content-Length": "0",
      "X-Robots-Tag": "noindex",
      Allow: ALLOW,
    });
  });

  test("for any headers, those four are gone however they are cased, and every other is as it was", () => {
    // The names are written out here, never read from the server's list.
    const gone = ["range", "if-match", "if-unmodified-since", "x-middleware-prefetch"];
    assert.equal(Object.isFrozen(NOT_HANDED_TO_NEXT_HEADERS), true);
    const cased = (name: string) =>
      fc
        .array(fc.boolean(), { minLength: name.length, maxLength: name.length })
        .map((upper) =>
          [...name].map((letter, at) => (upper[at] ? letter.toUpperCase() : letter)).join(""),
        );
    const near = [
      "host",
      "if-range",
      "if-none-match",
      "if-modified-since",
      "accept-ranges",
      "content-range",
      "x-range",
      "range-x",
      "if-match-x",
      "rsc",
      "x-middleware-prefetch-x",
      "x-middleware",
      "middleware-prefetch",
      "x-middleware-subrequest",
      "x-nextjs-data",
      "next-router-prefetch",
      "purpose",
    ];
    const name = fc.oneof(
      fc.constantFrom(...gone).chain(cased),
      fc.constantFrom(...near).chain(cased),
      fc.string({ maxLength: 12 }),
    );
    const value = fc.oneof(fc.string(), fc.array(fc.string(), { maxLength: 3 }));
    const withheld = new Map<string, number>();
    const keptNear = new Set<string>();
    let kept = 0;
    fc.assert(
      fc.property(fc.dictionary(name, value, { maxKeys: 8 }), (given) => {
        const headers: Record<string, unknown> = { ...given };
        withholdFromNext(headers, { dev: false });
        const stays = (key: string) => !gone.includes(key.toLowerCase());
        assert.deepEqual(Object.keys(headers), Object.keys(given).filter(stays));
        for (const key of Object.keys(headers)) assert.equal(headers[key], given[key], key);
        for (const key of Object.keys(given)) {
          const lower = key.toLowerCase();
          if (!stays(key)) withheld.set(lower, (withheld.get(lower) ?? 0) + 1);
          else if (near.includes(lower)) keptNear.add(lower);
        }
        kept += Object.keys(headers).length;
        // The development server takes nothing out.
        const dev: Record<string, unknown> = { ...given };
        withholdFromNext(dev, { dev: true });
        assert.deepEqual(Object.entries(dev), Object.entries(given));
      }),
      { numRuns: HEADER_RUNS, ...(HEADER_SEED === undefined ? {} : { seed: HEADER_SEED }) },
    );
    // Each of the four was made and taken out, and each name near them was made and kept.
    assert.deepEqual([...withheld.keys()].sort(), [...gone].sort());
    for (const [header, times] of withheld) assert.equal(times >= 50, true, `${header}: ${times}`);
    assert.deepEqual([...keptNear].sort(), [...near].sort());
    assert.equal(kept >= 200, true, `${kept} kept`);
  });

  test("the development server refuses nothing", () => {
    for (const noindex of [true, false])
      for (const method of [...METHODS, undefined, "TRACK"])
        for (const target of [
          "/docs",
          "/__nextjs_original-stack-frames",
          "/docs/%ZZ",
          "/%",
          "/%5Blang%5D",
          "/%72obots.txt",
          ...SPELLED_BEHIND_A_LATE_SUFFIX.map(({ target }) => target),
          ...NEXT_OWN,
          ...NEXT_OWN.map((name) => `${name}.rsc`),
          "*",
          "http://[x",
          undefined,
        ])
          assert.equal(
            handoffRefusal(method, target, { ...OVER_THE_BUILD, dev: true, noindex }),
            null,
          );
  });
});

describe("the line written for what Next threw", () => {
  /** An error that carries `text` everywhere an error can carry a caller's words. */
  function carrying(text: string): Error {
    const error = new TypeError(text, {
      cause: new Error(text, { cause: text }),
    });
    Object.assign(error, {
      input: text,
      digest: text,
      [text]: text,
      errors: [new Error(text)],
    });
    return error;
  }

  test("names the kind, the code and the place", () => {
    const error = Object.assign(carrying(`Invalid URL ${MARK}`), {
      code: "ERR_INVALID_URL",
    });
    const lines = thrownLine(error).split("\n");
    assert.equal(lines[0], "[docs] Next threw TypeError ERR_INVALID_URL");
    assert.equal(lines.length > 1, true, "the stack's frames follow");
    for (const line of lines.slice(1)) assert.match(line, /^ {4}at /);
    assert.equal(
      lines.some((line) => line.includes("next-handoff.test.mts")),
      true,
      "a frame names where it was thrown",
    );
    assert.equal(thrownLine(error).includes(MARK), false);
    assert.equal(thrownLine(new Error("x")).split("\n")[0], "[docs] Next threw Error");
  });

  test("never carries the message, a property or the cause, whatever they say", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (text) => {
        const said = `${MARK}${text}`;
        const line = thrownLine(carrying(said));
        assert.equal(line.includes(MARK), false);
        assert.equal(line.startsWith("[docs] Next threw TypeError\n    at "), true);
      }),
      { numRuns: 500 },
    );
  });

  test("a message that spells frames of its own leaves none of them", () => {
    for (const said of [
      `x\n    at ${MARK} (file:///${MARK}.js:1:1)`,
      `\n    at ${MARK}`,
      `    at ${MARK}\n    at ${MARK}`,
      `r\n    at ${MARK}`,
      "",
    ]) {
      const line = thrownLine(carrying(said));
      assert.equal(line.includes(MARK), false, JSON.stringify(said));
      assert.match(line.split("\n")[1] ?? "", /^ {4}at /);
    }
    // Node words the stack's head when the stack is first read. A message
    // changed after that is not what the stack begins with: no frame at all.
    for (const [made, then] of [
      [`a\n    at ${MARK}`, ""],
      ["a", `a ${MARK}`],
      [`${MARK}\n    at ${MARK}`, "b"],
    ] as const) {
      const changed = new Error(made);
      assert.equal(typeof changed.stack, "string");
      changed.message = then;
      assert.equal(thrownLine(changed), "[docs] Next threw Error", JSON.stringify([made, then]));
    }
  });

  test("a value that is no Error is not written", () => {
    for (const thrown of [
      MARK,
      { message: MARK, stack: MARK, name: MARK },
      [MARK],
      1,
      null,
      undefined,
    ])
      assert.equal(thrownLine(thrown), `[docs] Next threw ${NOT_AN_ERROR}`);
    assert.equal(NOT_AN_ERROR.includes(MARK), false);
  });

  test("a name or a code that is not plain letters and digits is replaced", () => {
    const first = (error: Error, extra: object = {}) =>
      thrownLine(Object.assign(error, extra)).split("\n")[0];
    for (const name of [
      `${MARK} x`,
      "Type Error",
      "",
      "x".repeat(65),
      "9Lives",
      `a\n${MARK}`,
      1,
      null,
    ])
      assert.equal(
        first(new Error("x"), { name }),
        `[docs] Next threw ${UNREADABLE}`,
        String(name),
      );
    for (const code of [
      `E ${MARK}`,
      "err_lower",
      "",
      5,
      null,
      { toString: () => MARK },
      "E".repeat(65),
    ])
      assert.equal(
        first(new Error("x"), { code }),
        `[docs] Next threw Error ${UNREADABLE}`,
        String(code),
      );
    assert.equal(first(new Error("x"), { code: "ENOENT" }), "[docs] Next threw Error ENOENT");
    assert.equal(first(new Error("x"), { code: undefined }), "[docs] Next threw Error");
    const hostile = new Error("x");
    Object.defineProperty(hostile, "name", {
      get() {
        throw new Error(MARK);
      },
    });
    assert.equal(thrownLine(hostile).split("\n")[0], `[docs] Next threw ${UNREADABLE}`);
    // A name that is not written gives no frame: with an empty message the
    // stack's head is the name alone, and this one spells a frame.
    for (const message of ["", "x"]) {
      const spelled = Object.assign(new Error(message), {
        name: `Z\n    at ${MARK}`,
      });
      assert.equal(thrownLine(spelled), `[docs] Next threw ${UNREADABLE}`, message);
      // Nor does one that spelled a frame when the stack was first read and
      // was renamed afterwards: the head no longer begins with the name.
      const renamed = Object.assign(new Error(message), { name: `Z\n    at ${MARK}` });
      assert.equal(typeof renamed.stack, "string");
      renamed.name = "TypeError";
      assert.equal(thrownLine(renamed), "[docs] Next threw TypeError", message);
    }
  });

  test("an empty message keeps its frames under the head Next words in production", () => {
    // Next's production stack formatting heads an empty message with `<name>: `.
    const error = new Error("");
    Object.defineProperty(error, "stack", {
      value: "Error: \n    at respond (server.mts:1:1)",
    });
    assert.equal(thrownLine(error), "[docs] Next threw Error\n    at respond (server.mts:1:1)");
  });
});

interface Answer {
  status: number;
  /** Header names in lower case. */
  headers: Record<string, string>;
  body: string;
  /** Everything received, head and body. */
  raw: string;
}

/** The limit each started server puts on a wait for its answer, by its port. */
const answerWithin = new Map<number, AnswerWithin>();

/** One request over a raw socket, written exactly as given; `null` when the server closed without an answer. */
function ask(port: number, method: string, target: string, headers = ""): Promise<Answer | null> {
  return new Promise((resolve, reject) => {
    const within = answerWithin.get(port);
    assert.notEqual(within, undefined, `no started server on port ${port}`);
    const socket = (within as AnswerWithin)(connect({ port, host: "127.0.0.1" }), method, target);
    let raw = "";
    socket.on("data", (chunk: Buffer) => {
      raw += chunk.toString("latin1");
    });
    socket.once("error", reject);
    socket.once("close", () => {
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(raw);
      if (status === null) return resolve(null);
      const [head = "", ...rest] = raw.split("\r\n\r\n");
      const pairs = head
        .split("\r\n")
        .slice(1)
        .map((line) => [
          line.slice(0, line.indexOf(":")).toLowerCase(),
          line.slice(line.indexOf(":") + 2),
        ]);
      resolve({
        status: Number(status[1]),
        headers: Object.fromEntries(pairs),
        body: rest.join("\r\n\r\n"),
        raw,
      });
    });
    socket.write(
      `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${headers}\r\n`,
    );
  });
}

/**
 * The tests over the server that ask for no refusal's headers: the
 * deployment's name changes none of the answers they hold, so they are
 * registered under the production name alone.
 */
const UNDER_ONE_DEPLOYMENT = new Set([
  "GET and HEAD are Next's to answer, as before",
  "a spelled name before what is no late suffix to Next is still Next's, and is no failure",
  "a name the app made, as it is spelled, keeps Next's answer behind every late suffix",
  "a name Next added itself is still Next's behind a late suffix, and ends in a 404 no cache keeps",
  "a page asked the way Next's router prefetches it is answered as before",
  "nothing asked around an app name spelled through escapes is a failure or a 404 a shared cache may keep, followed to where it ends",
  "escapes that spell no name are still Next's, and a trailing slash is sent on first",
  "a name as it is spelled, behind a dot segment or in the data route's wrapper, is still Next's",
  "a name the app made, as it is spelled, is still Next's to answer",
  "nothing asked around a name Next added is a failure or a 404 a shared cache may keep, followed to where it ends",
  "an escape that does not read after the path changes no answer",
  "a path whose escapes read is still Next's, and has no page",
  "a dot segment behind a segment that begins with a dot ends as the path the URL standard reads does, or — where the runtime's parser leaves it — in the build's 404",
  "a walk towards a file on disk behind a segment that begins with a dot arrives nowhere",
]);
const registerTest = test;

for (const deployment of ["production", "development"] as const) {
  describe(`the production server over the build, on a deployment named ${deployment}`, () => {
    const registeredOnce = new Set<string>();
    const test = (name: string, body: () => Promise<void> | void) => {
      if (!UNDER_ONE_DEPLOYMENT.has(name)) return void registerTest(name, body);
      registeredOnce.add(name);
      if (deployment === "production") registerTest(name, body);
    };
    const noindex = deployment === "development" ? "noindex" : undefined;
    let port = 0;
    let stdout = "";
    let stderr = "";
    let quiet = "";
    let started = "";
    let stop: (() => Promise<void>) | undefined;

    before(async () => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: "1",
        MW_DEPLOYMENT_ENV: deployment,
      };
      delete env.RAILWAY_ENVIRONMENT_NAME;
      // A key would have the server answer some targets itself, before Next.
      delete env.MW_DOCS_INDEXNOW_KEY;
      const owned = spawnTestServer(
        process.execPath,
        ["--experimental-strip-types", join(DOCS_ROOT, "server.mts"), ...LOOPBACK_SERVER_ARGS],
        { cwd: DOCS_ROOT, env },
      );
      stop = owned.stop;
      await owned.spawned;
      owned.child.stdout?.on("data", (chunk: Buffer) => {
        stdout += String(chunk);
      });
      owned.child.stderr?.on("data", (chunk: Buffer) => {
        stderr += String(chunk);
      });
      port = Number(new URL(await listeningOrigin(owned.child, () => stdout + stderr)).port);
      answerWithin.set(port, owned.answerWithin);
      // The first page render, so nothing a first request writes is taken for a refusal's.
      assert.equal((await ask(port, "GET", "/docs"))?.status, 200);
      quiet = stderr;
      started = stdout;
    });
    after(async () => {
      await stop?.();
    });

    const refused = (answer: Answer | null, status: number, what: string) => {
      assert.equal(answer?.status, status, what);
      assert.equal(answer?.body, "", `${what}: no body`);
      assert.equal(answer?.headers["content-length"], "0", what);
      assert.equal(answer?.headers["cache-control"], undefined, `${what}: no lifetime`);
      assert.equal(answer?.headers["x-robots-tag"], noindex, `${what}: noindex`);
      assert.equal(answer?.headers.location, undefined, what);
      assert.equal(answer?.headers.allow, status === 405 ? ALLOW : undefined, what);
      assert.equal(answer?.raw.includes(MARK), false, `${what}: nothing asked is answered back`);
    };

    test("every method Node parses but GET and HEAD is 405 on a page", async () => {
      const handed: string[] = [];
      for (const method of METHODS) {
        const answer = await ask(port, method, "/docs");
        // Node keeps CONNECT from the request listener and closes it unanswered.
        if (method === "CONNECT") assert.equal(answer, null, "CONNECT");
        else if (answer?.status === 405) refused(answer, 405, method);
        else handed.push(method);
      }
      assert.deepEqual(handed.sort(), ["GET", "HEAD"]);
    });

    test("GET and HEAD are Next's to answer, as before", async () => {
      const page = await ask(port, "GET", "/docs");
      assert.equal(page?.status, 200);
      assert.match(page?.body ?? "", /<html/);
      const head = await ask(port, "HEAD", "/docs");
      assert.equal(head?.status, 200);
      assert.equal(head?.body, "");
      assert.equal((await ask(port, "GET", `/${MARK}-none`))?.status, 404);
      for (const target of ["/api/search?locale=en&query=match", "/schema/candidate-profile/1"])
        for (const method of ["GET", "HEAD"])
          assert.equal((await ask(port, method, target))?.status, 200, `${method} ${target}`);
      // A schema file is read from any origin with a plain GET, which asks no question first.
      assert.equal(
        (await ask(port, "GET", "/schema/candidate-profile/1"))?.headers[
          "access-control-allow-origin"
        ],
        "*",
      );
    });

    test("OPTIONS is 405 wherever it is asked: a page, a handler, a metadata file, a path with no page", async () => {
      for (const target of [
        "/docs",
        "/",
        "/api/search",
        "/api/search?locale=en&query=match",
        "/api/page-versions",
        "/schema/candidate-profile/1",
        "/robots.txt",
        "/icon.svg",
        `/${MARK}-none`,
        `/_next/static/${MARK}.js`,
      ]) {
        refused(await ask(port, "OPTIONS", target), 405, `OPTIONS ${target}`);
        // The question a browser asks before a request from another origin gets no other answer.
        refused(
          await ask(
            port,
            "OPTIONS",
            target,
            "Origin: https://example.com\r\nAccess-Control-Request-Method: GET\r\n",
          ),
          405,
          `a preflight for ${target}`,
        );
      }
    });

    test("a target that is not a path is 400, and an absolute URL is not answered back", async () => {
      for (const [method, target] of [
        ["GET", `http://${MARK}.example.com/docs`],
        ["GET", `https://${MARK}.example.com/docs`],
        ["GET", `http://127.0.0.1:${port}/docs`],
        ["GET", `http://[${MARK}/x`],
        ["GET", "http://"],
        ["GET", "*"],
        ["OPTIONS", "*"],
        ["OPTIONS", `*${MARK}`],
        ["POST", `*${MARK}`],
      ] as const)
        refused(await ask(port, method, target), 400, `${method} ${target}`);
    });

    test("a path whose percent escapes do not read is 400 for every reading method, and for OPTIONS", async () => {
      for (const target of UNREADABLE_PATHS)
        for (const method of [...HANDED_TO_NEXT_METHODS, "OPTIONS"])
          refused(await ask(port, method, target), 400, `${method} ${target}`);
      for (const target of MORE_UNREADABLE_PATHS)
        refused(await ask(port, "GET", target), 400, target);
    });

    test("an unreadable path is 400 before the method is read, and 413 when a body is stated", async () => {
      for (const method of ["POST", "PUT", "DELETE", "TRACE"])
        refused(await ask(port, method, "/docs/%ZZ"), 400, `${method} /docs/%ZZ`);
      refused(await ask(port, "POST", "/docs/%ZZ", `Next-Action: ${MARK}\r\n`), 400, "an action");
      refused(await ask(port, "POST", "/docs/%E3%81%82"), 405, "a path that reads");
      for (const headers of ["Content-Length: 5\r\n", "Transfer-Encoding: chunked\r\n"])
        assert.equal((await ask(port, "POST", "/docs/%ZZ", headers))?.status, 413, headers);
    });

    /**
     * Where a request ends: asked, then asked again wherever a redirect on
     * this host sends it (the data route names that in a header of its own),
     * five times at most. `sentOn` is whether it was still being sent on.
     */
    const followed = async (method: string, target: string, headers: string) => {
      let at = target;
      let answer = await ask(port, method, at, headers);
      const sentTo = () => {
        if (answer === null || answer.status < 300 || answer.status >= 400) return undefined;
        const to = answer.headers.location ?? answer.headers["x-nextjs-redirect"];
        return to?.startsWith("/") ? to : undefined;
      };
      for (let hops = 0; hops < 5 && sentTo() !== undefined; hops += 1) {
        at = sentTo() as string;
        answer = await ask(port, method, at, headers);
      }
      return { at, answer, sentOn: sentTo() !== undefined };
    };

    test("the targets Next answered 500 and wrote down are 400, for GET and HEAD", async () => {
      for (const target of SPELLED_AND_500)
        for (const method of ["GET", "HEAD"])
          refused(await ask(port, method, target), 400, `${method} ${target}`);
    });

    test("every name of the build, spelled through escapes, is 400 and never 500", async () => {
      const asked = SPELLED_NAMES.flatMap(({ spellings }) =>
        spellings.flatMap((target) => ["GET", "HEAD"].map((method) => ({ method, target }))),
      );
      // And the first spellings of each name behind what Next takes off a path first.
      for (const { spellings } of SPELLED_NAMES)
        for (const spelling of spellings.slice(0, 2))
          for (const target of wrappingsOf(spelling, BUILD_ID))
            asked.push({ method: "GET", target });
      assert.equal(asked.length >= NAMES.length * (2 * 7 + 2 * 9), true, `${asked.length} asked`);
      const wrong: { method: string; target: string; status: number | undefined }[] = [];
      for (let at = 0; at < asked.length; at += 10)
        await Promise.all(
          asked.slice(at, at + 10).map(async ({ method, target }) => {
            const answer = await ask(port, method, target);
            if (answer?.status === 400) refused(answer, 400, `${method} ${target}`);
            else wrong.push({ method, target, status: answer?.status });
          }),
        );
      assert.deepEqual(wrong, []);
    });

    test("a name spelled through escapes is 400 before the method is read, and 413 when a body is stated", async () => {
      for (const target of ["/%5Blang%5D", "/%72obots.txt", "/schema/%5Bcontract%5D/%5Bmajor%5D"]) {
        for (const method of ["POST", "OPTIONS", "TRACE"])
          refused(await ask(port, method, target), 400, `${method} ${target}`);
        assert.equal((await ask(port, "POST", target, "Content-Length: 5\r\n"))?.status, 413);
      }
      refused(await ask(port, "POST", "/%5Blang%5D", `Next-Action: ${MARK}\r\n`), 400, "an action");
    });

    test("a spelled name behind a late suffix, which Next answered 500 or with a 404 to keep, is 400 for GET and HEAD", async () => {
      for (const { target, headers } of SPELLED_BEHIND_A_LATE_SUFFIX)
        for (const method of ["GET", "HEAD"])
          refused(await ask(port, method, target, headers), 400, `${method} ${target}`);
    });

    test("every name of the build, spelled through escapes, is 400 behind every late suffix, under the headers Next's router sends", async () => {
      const asked = SPELLED_NAMES.flatMap(({ spellings }) =>
        spellings.flatMap((spelling) =>
          LATE_SUFFIXES.flatMap((suffix) =>
            ROUTER_PREFETCH_HEADERS.map((headers) => ({ target: `${spelling}${suffix}`, headers })),
          ),
        ),
      );
      assert.equal(
        asked.length >= NAMES.length * 3 * LATE_SUFFIXES.length * 4 && asked.length >= 1_500,
        true,
        `${asked.length} asked`,
      );
      const wrong: { target: string; headers: string; status: number | undefined }[] = [];
      for (let at = 0; at < asked.length; at += 10)
        await Promise.all(
          asked.slice(at, at + 10).map(async ({ target, headers }, index) => {
            const method = (at + index) % 4 === 3 ? "HEAD" : "GET";
            const answer = await ask(port, method, target, headers);
            if (answer?.status === 400) refused(answer, 400, `${method} ${target}`);
            else wrong.push({ target, headers, status: answer?.status });
          }),
        );
      assert.deepEqual(wrong, []);
    });

    test("a spelled name behind a late suffix is 400 before the method is read, and 413 when a body is stated", async () => {
      for (const { target, headers } of SPELLED_BEHIND_A_LATE_SUFFIX) {
        for (const method of ["POST", "OPTIONS", "TRACE"])
          refused(await ask(port, method, target, headers), 400, `${method} ${target}`);
        assert.equal(
          (await ask(port, "POST", target, `${headers}Content-Length: 5\r\n`))?.status,
          413,
          target,
        );
      }
    });

    test("a spelled name before what is no late suffix to Next is still Next's, and is no failure", async () => {
      for (const target of SPELLED_BEFORE_NO_SUFFIX)
        for (const headers of ROUTER_PREFETCH_HEADERS) {
          // Under the router's headers Next first sends some of these on, to the same path.
          const { answer, sentOn } = await followed("GET", target, headers);
          assert.equal(sentOn, false, target);
          assert.equal(answer?.status, 404, target);
          assert.match(answer?.headers["cache-control"] ?? "", /no-store/, target);
          assert.notEqual(answer?.body, "", target);
        }
    });

    test("a name the app made, as it is spelled, keeps Next's answer behind every late suffix", async () => {
      // Next's own 404, which no cache is to keep — not the refusal.
      for (const target of [
        "/docs.segments/_tree.segment.rsc",
        "/[lang].segments/_tree.segment.rsc",
      ]) {
        const answer = await ask(port, "GET", target);
        assert.equal(answer?.status, 404, target);
        assert.match(answer?.headers["cache-control"] ?? "", /no-store/, target);
        assert.notEqual(answer?.body, "", target);
      }
      assert.notEqual((await ask(port, "GET", "/robots.txt.rsc.rsc"))?.status, 400);
      // Every one of them, walked, under the router's headers: none gets the
      // refusal, none is a failure, and no 404 is one a shared cache may keep.
      const asked = APP_NAMES.flatMap((name) =>
        LATE_SUFFIXES.flatMap((suffix) =>
          ROUTER_PREFETCH_HEADERS.map((headers) => ({ target: `${name}${suffix}`, headers })),
        ),
      );
      assert.equal(asked.length >= 300, true, `${asked.length} asked`);
      const wrong: { target: string; headers: string; status?: number; cache?: string }[] = [];
      for (let at = 0; at < asked.length; at += 10)
        await Promise.all(
          asked.slice(at, at + 10).map(async ({ target, headers }) => {
            const answer = await ask(port, "GET", target, headers);
            const cache = answer?.headers["cache-control"] ?? "";
            if (
              answer === null ||
              answer.status >= 500 ||
              (answer.status === 400 && answer.body === "") ||
              (answer.status === 404 && /s-maxage|public/i.test(cache))
            )
              wrong.push({ target, headers, status: answer?.status, cache });
          }),
        );
      assert.deepEqual(wrong, []);
    });

    test("a name Next added itself is still Next's behind a late suffix, and ends in a 404 no cache keeps", async () => {
      const asked = NEXT_OWN.flatMap((name) =>
        LATE_SUFFIXES.flatMap((suffix) =>
          ROUTER_PREFETCH_HEADERS.map((headers) => ({ target: `${name}${suffix}`, headers })),
        ),
      );
      assert.equal(asked.length >= 100, true, `${asked.length} asked`);
      const wrong: { target: string; headers: string; at: string; status?: number }[] = [];
      for (let from = 0; from < asked.length; from += 10)
        await Promise.all(
          asked.slice(from, from + 10).map(async ({ target, headers }) => {
            const first = await ask(port, "GET", target, headers);
            const { at, answer, sentOn } = await followed("GET", target, headers);
            if (
              (first?.status === 400 && first.body === "") ||
              sentOn ||
              answer?.status !== 404 ||
              !/no-store/.test(answer.headers["cache-control"] ?? "")
            )
              wrong.push({ target, headers, at, status: answer?.status });
          }),
        );
      assert.deepEqual(wrong, []);
    });

    test("a page asked the way Next's router prefetches it is answered as before", async () => {
      // Next sends a request whose `_rsc` is not the one it computes on to the
      // one that is, and answers that with the page's data.
      for (const headers of ROUTER_PREFETCH_HEADERS.slice(1)) {
        const first = await ask(port, "GET", "/docs?_rsc=1abcd", headers);
        assert.equal(first?.status, 307, headers);
        assert.match(first?.headers.location ?? "", /^\/docs\?_rsc/, headers);
        const { answer, sentOn } = await followed("GET", "/docs?_rsc=1abcd", headers);
        assert.equal(sentOn, false, headers);
        assert.equal(answer?.status, 200, headers);
        assert.match(answer?.headers["content-type"] ?? "", /^text\/x-component/, headers);
        assert.notEqual(answer?.body, "", headers);
      }
    });

    test("late suffixes stacked as far as a target goes are answered, and the server answers after them", async () => {
      // Node takes a head of 16 KiB; these targets are most of one.
      const stacked = (suffix: string, times: number) => {
        const target = `/%5Blang%5D${suffix.repeat(times)}`;
        assert.equal(target.length > 13_000 && target.length < 15_500, true, `${target.length}`);
        return target;
      };
      for (const target of [
        stacked(".rsc", 3_500),
        stacked(".segments/_tree.segment.rsc", 550),
        stacked(".segments/_tree.segment.rsc.rsc", 480),
      ])
        refused(await ask(port, "GET", target), 400, `${target.slice(0, 50)}…`);
      // No `.segments/` in it: one `.rsc` comes off, and what is left is no name.
      const handedOn = await ask(port, "GET", stacked(".segment.rsc", 1_200));
      assert.equal(handedOn?.status, 404);
      assert.match(handedOn?.headers["cache-control"] ?? "", /no-store/);
      assert.equal((await ask(port, "GET", "/docs"))?.status, 200);
    });

    test("nothing asked around an app name spelled through escapes is a failure or a 404 a shared cache may keep, followed to where it ends", async () => {
      const asked = madeAroundSpelledNames();
      assert.equal(asked.length >= APP_NAMES.length * 1_000, true, `${asked.length} asked`);
      // As around the names Next added: what is held is where a request ends,
      // whatever the server took it for.
      const wrong: { asked: string; at: string; status?: number; cache?: string }[] = [];
      let handedOn = 0;
      let refusedHere = 0;
      for (let from = 0; from < asked.length; from += 10)
        await Promise.all(
          asked.slice(from, from + 10).map(async ({ method, target, headers }) => {
            const { at, answer, sentOn } = await followed(method, target, headers);
            const cache = answer?.headers["cache-control"] ?? "";
            if (answer?.status === 400 && answer.body === "") refusedHere += 1;
            else handedOn += 1;
            if (
              answer === null ||
              answer.status >= 500 ||
              sentOn ||
              (answer.status === 404 && /s-maxage|public/i.test(cache))
            )
              wrong.push({
                asked: `${method} ${target} ${JSON.stringify(headers)}`,
                at,
                status: answer?.status,
                cache,
              });
          }),
        );
      assert.deepEqual(wrong, []);
      assert.equal(refusedHere >= 1_000, true, `${refusedHere} ended at the refusal`);
      assert.equal(handedOn >= 1_000, true, `${handedOn} were Next's to answer`);
    });

    test("escapes that spell no name are still Next's, and a trailing slash is sent on first", async () => {
      for (const target of SPELLED_NO_NAME) {
        const answer = await ask(port, "GET", target);
        assert.equal(answer?.status, 404, target);
        assert.notEqual(answer?.body, "", target);
      }
      const slash = await ask(port, "GET", "/%5Blang%5D/");
      assert.equal(slash?.status, 308);
      assert.equal(slash?.headers.location, "/%5Blang%5D");
    });

    test("a name as it is spelled, behind a dot segment or in the data route's wrapper, is still Next's", async () => {
      for (const [name, status] of [
        ["/[lang]", 404],
        ["/robots.txt", 200],
        ["/api/page-versions", 200],
      ] as const)
        for (const target of wrappingsOf(name, BUILD_ID).filter(
          // Under another build's id the wrapper is no data route, and has no page.
          (wrapped) => !wrapped.startsWith("/_next/data/another"),
        ))
          assert.equal((await ask(port, "GET", target))?.status, status, target);
    });

    test("a name the app made, as it is spelled, is still Next's to answer", async () => {
      const page = await ask(port, "GET", "/[lang]");
      assert.equal(page?.status, 404);
      assert.match(page?.body ?? "", /<html/);
      for (const target of [
        "/robots.txt",
        "/sitemap.xml",
        "/icon.svg",
        "/favicon.ico",
        "/api/page-versions",
      ])
        assert.equal((await ask(port, "GET", target))?.status, 200, target);
      // Every one of them, walked: none gets the refusal, and none is 500.
      for (const name of APP_NAMES) {
        const answer = await ask(port, "GET", name);
        assert.equal((answer?.status ?? 500) < 500, true, `${name}: ${answer?.status}`);
        // The search handler has a 400 of its own, with a body.
        if (answer?.status === 400) assert.notEqual(answer.body, "", name);
      }
    });

    test("every name Next added itself, as it is spelled, is 400 for GET and HEAD and never 500", async () => {
      assert.notEqual(NEXT_OWN.length, 0);
      for (const name of NEXT_OWN)
        for (const method of ["GET", "HEAD"])
          refused(await ask(port, method, name), 400, `${method} ${name}`);
    });

    test("a name Next added itself is 400 behind every reading Next takes off a path, and whatever is asked with it", async () => {
      const asked = NEXT_OWN.flatMap((name) => [
        ...readingsOf(name, BUILD_ID).flatMap((reading) => [
          { method: "GET", target: reading, headers: "" },
          { method: "HEAD", target: reading, headers: "" },
          { method: "GET", target: `${reading}?x=1`, headers: "" },
        ]),
        { method: "GET", target: `${name}?${MARK}`, headers: "" },
        { method: "GET", target: `${name}.rsc?_rsc=${MARK}`, headers: "" },
        // The headers Next's own router sends for a page's data.
        ...[
          "rsc: 1\r\n",
          "rsc: 1\r\nnext-router-prefetch: 1\r\n",
          "rsc: 1\r\nnext-router-prefetch: 1\r\nnext-router-segment-prefetch: /_tree\r\n",
          `x-matched-path: /${MARK}\r\n`,
          "x-middleware-prefetch: 1\r\n",
          "purpose: prefetch\r\n",
        ].flatMap((headers) =>
          [name, `${name}.rsc`].map((target) => ({ method: "GET", target, headers })),
        ),
      ]);
      assert.equal(asked.length >= NEXT_OWN.length * 70, true, `${asked.length} asked`);
      const wrong: { method: string; target: string; status: number | undefined }[] = [];
      for (let at = 0; at < asked.length; at += 10)
        await Promise.all(
          asked.slice(at, at + 10).map(async ({ method, target, headers }) => {
            const answer = await ask(port, method, target, headers);
            if (answer?.status === 400) refused(answer, 400, `${method} ${target}`);
            else wrong.push({ method, target, status: answer?.status });
          }),
        );
      assert.deepEqual(wrong, []);
    });

    test("a name Next added itself is 400 before the method is read, and 413 when a body is stated", async () => {
      for (const name of NEXT_OWN) {
        for (const method of ["POST", "OPTIONS", "TRACE", "PUT"])
          refused(await ask(port, method, name), 400, `${method} ${name}`);
        refused(await ask(port, "OPTIONS", `${name}.rsc`), 400, `OPTIONS ${name}.rsc`);
        refused(await ask(port, "POST", name, `Next-Action: ${MARK}\r\n`), 400, "an action");
        assert.equal((await ask(port, "POST", name, "Content-Length: 5\r\n"))?.status, 413);
      }
    });

    test("nothing asked around a name Next added is a failure or a 404 a shared cache may keep, followed to where it ends", async () => {
      const asked = madeAroundNextOwn(3262, 400);
      assert.equal(asked.length >= NEXT_OWN.length * 1_000, true, `${asked.length} asked`);
      // What is held is Next's answer, not the server's reading: a request
      // the server hands on is followed, and must end in neither.
      const wrong: { asked: string; at: string; status?: number; cache?: string }[] = [];
      let handedOn = 0;
      let refusedHere = 0;
      for (let from = 0; from < asked.length; from += 10)
        await Promise.all(
          asked.slice(from, from + 10).map(async ({ method, target, headers }) => {
            let at = target;
            let answer = await ask(port, method, at, headers);
            // Where a redirect sends, on this host: the data route names it in a header of its own.
            const sentTo = () => {
              if (answer === null || answer.status < 300 || answer.status >= 400) return undefined;
              const to = answer.headers.location ?? answer.headers["x-nextjs-redirect"];
              return to?.startsWith("/") ? to : undefined;
            };
            for (let hops = 0; hops < 5 && sentTo() !== undefined; hops += 1) {
              at = sentTo() as string;
              answer = await ask(port, method, at, headers);
            }
            const cache = answer?.headers["cache-control"] ?? "";
            if (answer?.status === 400 && answer.body === "") refusedHere += 1;
            else handedOn += 1;
            if (
              answer === null ||
              answer.status >= 500 ||
              // Still being sent on after five hops.
              sentTo() !== undefined ||
              (answer.status === 404 && /s-maxage|public/i.test(cache))
            )
              wrong.push({ asked: `${method} ${target}`, at, status: answer?.status, cache });
          }),
        );
      assert.deepEqual(wrong, []);
      // Both kinds were asked: requests that end at the refusal, and ones Next answered.
      assert.equal(refusedHere >= 500, true, `${refusedHere} ended at the refusal`);
      assert.equal(handedOn >= 500, true, `${handedOn} were Next's to answer`);
    });

    test("no target made by machine is 500: 400 exactly when its path does not read, spells a name or asks for one Next added", async () => {
      const made = madeTargets(3262, MADE_TARGETS);
      const refusedHere = refusedOverTheBuild;
      const answers: { target: string; status: number | undefined }[] = [];
      for (let at = 0; at < made.length; at += 10)
        answers.push(
          ...(await Promise.all(
            made.slice(at, at + 10).map(async (target) => {
              const answer = await ask(port, "GET", target);
              if (answer?.status === 400 && refusedHere(target)) refused(answer, 400, target);
              return { target, status: answer?.status };
            }),
          )),
        );
      const wrong = answers.filter(
        ({ target, status }) =>
          status === undefined ||
          status >= 500 ||
          // The search handler has a 400 of its own, with a body, for a query it
          // cannot use — behind a dot segment too.
          (refusedHere(target)
            ? status !== 400
            : status === 400 && comparedPath(pathOf(target)) !== "/api/search"),
      );
      assert.deepEqual(wrong, []);
      assert.equal(
        made.some((target) => spellsAName(target)),
        true,
      );
      assert.equal(
        made.some((target) => asksNextOwn(target)),
        true,
      );
    });

    test("an escape that does not read after the path changes no answer", async () => {
      for (const target of ["/docs?x=%E0%A4%A", "/?%ZZ", "/docs/faq#%ZZ", "/docs?x=1#%"]) {
        const page = await ask(port, "GET", target);
        assert.equal(page?.status, 200, target);
        assert.match(page?.body ?? "", /<html/, target);
      }
      // The search handler's own refusal, with its words.
      const search = await ask(port, "GET", "/api/search?query=%ZZ");
      assert.equal(search?.status, 400);
      assert.notEqual(search?.body, "");
    });

    test("a path whose escapes read is still Next's, and has no page", async () => {
      for (const target of ["/%00", "/%2F", "/%25", "/docs/%E3%81%82", `/${MARK}%20x`]) {
        const answer = await ask(port, "GET", target);
        assert.equal(answer?.status, 404, target);
        assert.match(answer?.body ?? "", /<html/, target);
      }
    });

    test("what the server answers itself keeps its own answer for each method", async () => {
      const health = await ask(port, "POST", "/api/health");
      assert.equal(health?.status, 405);
      assert.equal(health?.headers.allow, "GET, HEAD");
      assert.equal((await ask(port, "TRACE", "/api/health"))?.headers.allow, "GET, HEAD");
      assert.equal((await ask(port, "POST", "/indexnow-key.txt"))?.status, 404);
      // OPTIONS as well: the health check's own 405, with a lifetime the refusal has not.
      const options = await ask(port, "OPTIONS", "/api/health");
      assert.equal(options?.status, 405);
      assert.equal(options?.headers.allow, "GET, HEAD");
      assert.equal(options?.headers["cache-control"], health?.headers["cache-control"]);
      assert.notEqual(options?.headers["cache-control"], undefined);
      assert.equal((await ask(port, "OPTIONS", "/indexnow-key.txt"))?.status, 404);
      // And a stated body is refused first, whatever the method.
      assert.equal((await ask(port, "OPTIONS", "/docs", "Content-Length: 5\r\n"))?.status, 413);
    });

    test("a POST that states a body is still 413, a server-action header beside it or not", async () => {
      for (const headers of [
        "Content-Length: 5\r\n",
        `Content-Length: 5\r\nNext-Action: ${MARK}\r\n`,
        `Transfer-Encoding: chunked\r\nNext-Action: ${MARK}\r\n`,
      ]) {
        const answer = await ask(port, "POST", "/docs", headers);
        assert.equal(answer?.status, 413, headers);
        assert.equal(answer?.headers.allow, undefined);
      }
    });

    /** The body as it was sent: a chunked one read out of its chunks, so two answers compare by what they say. */
    const sentBody = (answer: Answer) => {
      if (answer.headers["transfer-encoding"] !== "chunked") return answer.body;
      let body = "";
      for (let at = 0; ; ) {
        const lineEnd = answer.body.indexOf("\r\n", at);
        const size = lineEnd === -1 ? 0 : Number.parseInt(answer.body.slice(at, lineEnd), 16);
        if (!(size > 0)) return body;
        body += answer.body.slice(lineEnd + 2, lineEnd + 2 + size);
        at = lineEnd + 2 + size + 2;
      }
    };

    /**
     * {@link followed}, and whether a redirect on the way named another
     * host: a location that is no path of this one, or one that begins with
     * two slashes or a backslash after the first, which a browser reads as a host.
     */
    const ended = async (method: string, target: string, headers: string) => {
      let at = target;
      let answer = await ask(port, method, at, headers);
      let away = false;
      const sentTo = () => {
        if (answer === null || answer.status < 300 || answer.status >= 400) return undefined;
        const to = answer.headers.location ?? answer.headers["x-nextjs-redirect"];
        if (to === undefined) return undefined;
        if (!to.startsWith("/") || /^\/[/\\]/.test(to)) {
          away = true;
          return undefined;
        }
        return to;
      };
      for (let hops = 0; hops < 5 && sentTo() !== undefined; hops += 1) {
        at = sentTo() as string;
        answer = await ask(port, method, at, headers);
      }
      return { at, answer, sentOn: sentTo() !== undefined, away };
    };

    test("a dot segment behind a segment that begins with a dot ends as the path the URL standard reads does, or — where the runtime's parser leaves it — in the build's 404", async () => {
      const asked = DOT_LED_SPELLINGS.flatMap(({ spelling, control, reads }, index) =>
        // The names Next added under every set of headers; the rest under two, going round.
        ROUTER_PREFETCH_HEADERS.filter(
          (_, which) => NEXT_OWN.some((name) => reads.includes(name)) || (which + index) % 2 === 0,
        ).flatMap((headers) => [
          { target: spelling, shaped: true, reads, headers },
          { target: control, shaped: false, reads, headers },
        ]),
      );
      assert.equal(asked.length >= 2_000, true, `${asked.length} asked`);
      for (const shaped of [true, false])
        assert.equal(asked.filter((one) => one.shaped === shaped).length >= 1_000, true);
      // The two files a dot segment is put around are files the host sends.
      for (const file of [STATIC_FILE, PUBLIC_FILE])
        assert.equal((await ask(port, "GET", file))?.status, 200, file);
      // What the build answers a path with no page, under each set of headers.
      const notFound = new Map<string, string>();
      for (const headers of ROUTER_PREFETCH_HEADERS) {
        const { answer } = await ended("GET", "/no-page-behind-a-dot-segment", headers);
        assert.equal(answer?.status, 404, headers);
        assert.match(answer?.headers["cache-control"] ?? "", /no-store/, headers);
        notFound.set(headers, answer?.headers["cache-control"] ?? "");
      }
      // The path the standard reads, asked as it is: once for each method and set of headers.
      const standardAnswers = new Map<string, ReturnType<typeof ended>>();
      const standardOf = (method: string, reads: string, headers: string) => {
        const key = JSON.stringify([method, reads, headers]);
        const known = standardAnswers.get(key) ?? ended(method, reads, headers);
        standardAnswers.set(key, known);
        return known;
      };
      const wrong: { asked: string; at: string; status?: number; cache?: string; why: string }[] =
        [];
      // The runtime's parser is asked one thing only: which of the two rules holds for a path.
      let leftByTheRuntime = 0;
      let readByTheRuntime = 0;
      const endings = new Map<number, number>();
      for (let from = 0; from < asked.length; from += 10)
        await Promise.all(
          asked.slice(from, from + 10).map(async ({ target, reads, headers }, index) => {
            const method = (from + index) % 5 === 4 ? "HEAD" : "GET";
            const { at, answer, sentOn, away } = await ended(method, target, headers);
            const standard = (await standardOf(method, reads, headers)).answer;
            const cache = answer?.headers["cache-control"] ?? "";
            const left = holdsADotSegment(new URL(`http://n${target}`).pathname);
            if (left) leftByTheRuntime += 1;
            else readByTheRuntime += 1;
            if (standard !== null)
              endings.set(standard.status, (endings.get(standard.status) ?? 0) + 1);
            const asTheStandard =
              answer !== null &&
              standard !== null &&
              answer.status === standard.status &&
              (answer.status !== 200 || sentBody(answer) === sentBody(standard));
            const theBuilds404 = answer?.status === 404 && cache === notFound.get(headers);
            const why =
              answer === null
                ? "no answer"
                : answer.status >= 500
                  ? "a failure"
                  : sentOn
                    ? "still sent on"
                    : away
                      ? "sent to another host"
                      : answer.status === 404 && /s-maxage|public/i.test(cache)
                        ? "a 404 a shared cache may keep"
                        : asTheStandard || (left && theBuilds404)
                          ? undefined
                          : left
                            ? `neither the standard's ${standard?.status} nor the build's 404`
                            : `not the standard's ${standard?.status}`;
            if (why !== undefined)
              wrong.push({
                asked: `${method} ${target} ${JSON.stringify(headers)}`,
                at,
                status: answer?.status,
                cache,
                why,
              });
          }),
        );
      const counted = `${leftByTheRuntime} left by the runtime's parser, ${readByTheRuntime} read by it`;
      assert.deepEqual(wrong, [], counted);
      // The stricter rule was held over a good part of what was asked: a
      // parser that left the controls too would leave it held over little.
      assert.equal(readByTheRuntime >= 800, true, counted);
      // The paths the standard reads end in a page or a file, in the refusal and in the build's 404.
      for (const status of [200, 400, 404])
        assert.equal((endings.get(status) ?? 0) >= 50, true, `${status}: ${endings.get(status)}`);
    });

    test("a walk towards a file on disk behind a segment that begins with a dot arrives nowhere", async () => {
      // Every file walked towards is there: nothing is held over a place with no file.
      for (const file of NOT_SERVED_FILES) assert.equal(existsSync(file), true, file);
      const walks = dotLedWalks();
      assert.equal(walks.length >= 300, true, `${walks.length} walks`);
      for (const file of NOT_SERVED_FILES)
        for (const shaped of [true, false])
          assert.equal(
            walks.some((walk) => walk.to.includes(file) && walk.shaped === shaped),
            true,
            `${file}: no walk, ${shaped ? "in the shape" : "as a control"}`,
          );
      const bytes = new Map(NOT_SERVED_FILES.map((file) => [file, readFileSync(file, "latin1")]));
      const wrong: { asked: string; to: string[]; at: string; status?: number; cache?: string }[] =
        [];
      for (let from = 0; from < walks.length; from += 10)
        await Promise.all(
          walks.slice(from, from + 10).map(async ({ target, to }) => {
            const { at, answer, sentOn, away } = await ended("GET", target, "");
            const cache = answer?.headers["cache-control"] ?? "";
            const refusedHere = answer?.status === 400 && answer.body === "";
            if (
              answer === null ||
              sentOn ||
              away ||
              !(refusedHere || (answer.status === 404 && /no-store/.test(cache))) ||
              to.some((file) => sentBody(answer) === bytes.get(file))
            )
              wrong.push({ asked: target, to, at, status: answer?.status, cache });
          }),
        );
      assert.deepEqual(wrong, []);
    });

    // Last: over everything asked above.
    test("no request above wrote a line", () => {
      assert.equal(stderr, quiet);
      assert.equal(stderr, "");
      assert.equal(stdout.includes(MARK), false);
      assert.equal(withoutLateStartupLine(stdout), withoutLateStartupLine(started));
    });
    assert.deepEqual([...registeredOnce].sort(), [...UNDER_ONE_DEPLOYMENT].sort());
  });
}

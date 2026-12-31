import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

/**
 * The names of the build's outputs as the tests read them, and ways to spell
 * one through percent escapes (docs/decisions/0259). The reading is the
 * tests' own, not `lib/build-names.ts`: a server that read only one of the
 * two files would differ from it.
 */

/** The values of the app route manifest and the keys of the pages manifest under `nextDir`. */
export function buildNamesOf(nextDir: string): string[] {
  const json = (file: string) =>
    JSON.parse(readFileSync(join(nextDir, file), "utf8")) as Record<string, string>;
  return [
    ...new Set([
      ...Object.values(json("app-path-routes-manifest.json")),
      ...Object.keys(json(join("server", "pages-manifest.json"))),
    ]),
  ].sort();
}

/** What a metadata file written as code is served as; any other file is served under its own name. */
const SERVED_AS: Record<string, string> = {
  sitemap: "sitemap.xml",
  robots: "robots.txt",
  manifest: "manifest.webmanifest",
};
const CODE = /^\.[cm]?[jt]sx?$/;

/**
 * The keys of the app route manifest a file under `appDir` can answer: a
 * `page` or a `route` under its directories, or a file served under its own
 * name (`/robots.txt/route`, and `/sitemap.xml/route` for `sitemap.ts`). A
 * route group names no segment. More keys than the build has: what is read
 * from this is only whether a key of the build is among them.
 */
function keysTheAppAnswers(appDir: string): Set<string> {
  const keys = new Set<string>();
  for (const entry of readdirSync(appDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const under = entry.parentPath
      .slice(appDir.length)
      .split("/")
      .filter((directory) => directory !== "" && !/^\(.*\)$/.test(directory))
      .map((directory) => `/${directory}`)
      .join("");
    const extension = extname(entry.name);
    const stem = basename(entry.name, extension);
    if (CODE.test(extension) && (stem === "page" || stem === "route")) keys.add(`${under}/${stem}`);
    keys.add(`${under}/${entry.name}/route`);
    if (CODE.test(extension)) keys.add(`${under}/${SERVED_AS[stem] ?? stem}/route`);
  }
  return keys;
}

/**
 * The names of the build under `nextDir` that no file of the app made, as
 * the tests find them: the values of the app route manifest whose key no
 * file under `appDir` answers, and — the app having no pages directory —
 * every key of the pages manifest. Not `lib/build-names.ts`'s reading, which
 * looks at the name alone: the two are held against each other.
 */
export function nextOwnNamesOf(nextDir: string, appDir: string): string[] {
  const json = (file: string) =>
    JSON.parse(readFileSync(join(nextDir, file), "utf8")) as Record<string, string>;
  for (const pages of [join(appDir, "..", "pages"), join(appDir, "..", "src", "pages")])
    assert.equal(existsSync(pages), false, `${pages}: a pages directory makes names of its own`);
  const answered = keysTheAppAnswers(appDir);
  return [
    ...new Set([
      ...Object.entries(json("app-path-routes-manifest.json"))
        .filter(([key]) => !answered.has(key))
        .map(([, name]) => name),
      ...Object.keys(json(join("server", "pages-manifest.json"))),
    ]),
  ].sort();
}

/**
 * `name` behind every reading taken off a path before it is compared — a
 * dot segment as the URL standard reads it, the rest as Next reads them:
 * as it is, before the flight suffix, behind a dot segment, inside the data
 * route's wrapper, under the `/index` Next reads there, and those together.
 * A name with a parameter in it is not asked under `/index`: there Next
 * keeps the `/index`, and the path is no longer the name. The suffixes Next
 * takes off late, stacked, are {@link LATE_SUFFIXES}.
 */
export function readingsOf(name: string, buildId: string): string[] {
  const underIndex = /\/\[[^/]+\](?=\/|$)/.test(name)
    ? []
    : [...indexWrappingsOf(name, buildId), ...indexWrappingsOf(`${name}.rsc`, buildId)];
  return [
    name,
    `${name}.rsc`,
    ...wrappingsOf(name, buildId),
    ...wrappingsOf(`${name}.rsc`, buildId),
    ...underIndex,
  ];
}

/** `text` with every byte written as an escape, in upper- or lower-case hex. */
const escaped = (text: string, lower = false) =>
  [...Buffer.from(text)]
    .map((byte) => {
      const hex = byte.toString(16).padStart(2, "0");
      return `%${lower ? hex : hex.toUpperCase()}`;
    })
    .join("");

/** `name` with the characters `which` picks written as escapes; the leading slash stays. */
const spelled = (name: string, which: (char: string, at: number) => boolean, lower = false) =>
  [...name].map((char, at) => (at > 0 && which(char, at) ? escaped(char, lower) : char)).join("");

/**
 * Spellings of `name` that are not `name` and decode to it: every character,
 * the brackets alone in either case of hex, one bracket alone, the first
 * character of each segment, the slashes after the first — then `made` more
 * from `seed`, the same on every run, each character escaped or not.
 */
export function spellingsOf(name: string, seed: number, made: number): string[] {
  const fixed = [
    spelled(name, () => true),
    spelled(name, () => true, true),
    spelled(name, (char) => char === "[" || char === "]"),
    spelled(name, (char) => char === "[" || char === "]", true),
    spelled(name, (char) => char === "["),
    spelled(name, (char) => char === "]"),
    spelled(name, (char, at) => char !== "/" && name[at - 1] === "/"),
    spelled(name, (char) => char === "/"),
  ];
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const seeded: string[] = [];
  // A one-character name has two spellings from a seed; the tries are bounded.
  for (let tries = 0; seeded.length < made && tries < made * 20; tries += 1) {
    const spelling = [...name]
      .map((char, at) => (at > 0 && next(2) === 0 ? escaped(char, next(2) === 0) : char))
      .join("");
    if (!seeded.includes(spelling)) seeded.push(spelling);
  }
  return [...new Set([...fixed, ...seeded])].filter((spelling) => spelling !== name);
}

/** The id of the build under `nextDir`: the data route's wrapper is `/_next/data/<id>/<path>.json`. */
export const buildIdOf = (nextDir: string) =>
  readFileSync(join(nextDir, "BUILD_ID"), "utf8").trim();

/**
 * `path` behind what is taken off before a path is compared with a name: a
 * dot segment, its dots plain or escaped, and the data route's wrapper under
 * the build's id and under another. Each dot segment here stands in front
 * of `path`, behind no segment that begins with a dot: the shape Node 22's
 * parser leaves as it was asked is {@link dotLedSpellingsOf}'s.
 */
export function wrappingsOf(path: string, buildId: string): string[] {
  return [
    `/.${path}`,
    `/%2e${path}`,
    `/x/..${path}`,
    `/x/%2E%2e${path}`,
    `/docs/.%2E${path}`,
    `/_next/data/${buildId}${path}.json`,
    `/_next/data/${buildId}/.${path}.json`,
    `/_next/data/${buildId}/x/..${path}.json`,
    `/_next/data/another${path}.json`,
  ];
}

/**
 * `path` inside the data route's wrapper under the `/index` Next takes off a
 * path it finds there — unless a segment of the path is a parameter written
 * plainly, and then the `/index` stays and the path is another.
 */
export function indexWrappingsOf(path: string, buildId: string): string[] {
  return [
    `/_next/data/${buildId}/index${path}.json`,
    `/_next/data/${buildId}/index/x/..${path}.json`,
    `/x/../_next/data/${buildId}/index${path}.json`,
    `/_next/data/another/index${path}.json`,
  ];
}

/**
 * What Next takes off the end of a path after the readings above: the suffix
 * of a segment prefetch under several segment names, flight suffixes
 * stacked, the two stacked in either order, and a prefetch suffix on
 * another. Each leaves the path before it once all of it is off.
 */
export const LATE_SUFFIXES: readonly string[] = Object.freeze([
  ".segments/_tree.segment.rsc",
  ".segments/_index.segment.rsc",
  ".segments/a/b.segment.rsc",
  ".segments/.segment.rsc",
  ".rsc.rsc",
  ".rsc.rsc.rsc",
  ".rsc.segments/_tree.segment.rsc",
  ".segments/_tree.segment.rsc.rsc",
  ".segments/_tree.segment.rsc.segments/_tree.segment.rsc",
]);

/** The headers Next's own router sends for a page's data: none, a navigation, a prefetch, a segment prefetch. */
export const ROUTER_PREFETCH_HEADERS: readonly string[] = Object.freeze([
  "",
  "rsc: 1\r\n",
  "rsc: 1\r\nnext-router-prefetch: 1\r\n",
  "rsc: 1\r\nnext-router-prefetch: 1\r\nnext-router-segment-prefetch: /_tree\r\n",
]);

/** Segments that begin with a dot and are no dot segment: one of no meaning, and three Next or a host reads. */
export const DOT_LED_SEGMENTS: readonly string[] = Object.freeze([
  ".b",
  ".rsc",
  ".segments",
  ".well-known",
]);

/**
 * Whether `path` holds a dot segment behind a segment that begins with a
 * dot, in the shape a runtime's URL parser has been seen to return as it was
 * asked, dot segments and all (Node 22's): no character a URL parser
 * escapes, drops or reads another way, a first segment that does not begin with a
 * dot, an ordinary character after the first `/.` behind that segment, and a
 * dot segment written plainly somewhere. The shape is these four conditions
 * and is never asked of the parser of the runtime the tests run on. A path
 * that holds a space or a control character is answered `false` and is not
 * told either way — a parser drops some of those before it reads — and no
 * request's target holds one.
 */
export function behindADotLedSegment(path: string): boolean {
  // A space or a control character, what a parser escapes or turns, and what is not ASCII.
  if (/[%\\"<>`{}]/.test(path)) return false;
  if ([...path].some((char) => char <= " " || char >= "\u007f")) return false;
  const at = path.indexOf("/.", 1);
  if (path.startsWith("/.") || at === -1) return false;
  const after = path[at + 2];
  if (after === undefined || after === "." || after === "/") return false;
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

/** A path in that shape, the same walk with no leading dot on the segment, and what the URL standard reads both as. */
export interface DotLedSpelling {
  spelling: string;
  control: string;
  reads: string;
}

/**
 * `path` with a dot segment behind each of `leds`, put in
 * front of it, at each slash inside it and after it — every one in the shape
 * of {@link behindADotLedSegment} when `path` itself has no segment that
 * begins with a dot. `reads` is the URL standard's reading, written here
 * from where the pieces were put and not computed: `path`, `path` behind one
 * more slash, or `path` before a slash.
 */
export function dotLedSpellingsOf(
  path: string,
  leds: readonly string[] = DOT_LED_SEGMENTS,
): DotLedSpelling[] {
  const made: DotLedSpelling[] = [];
  for (const led of leds) {
    const put = (around: (segment: string) => string, reads: string) =>
      made.push({ spelling: around(led), control: around(led.slice(1)), reads });
    put((segment) => `/a/${segment}/../..${path}`, path);
    put((segment) => `/a/${segment}/.././..${path}`, path);
    put((segment) => `//${segment}/..${path}`, `/${path}`);
    for (let at = path.indexOf("/", 1); at !== -1; at = path.indexOf("/", at + 1))
      put((segment) => `${path.slice(0, at)}/${segment}/..${path.slice(at)}`, path);
    put((segment) => `${path}/${segment}/..`, `${path}/`);
    put((segment) => `${path}/${segment}/../.`, `${path}/`);
  }
  return made;
}

/**
 * A walk from `place` up `levels` directories and down to `to`, behind a
 * dot segment that stands behind `led`, and the same walk with no leading
 * dot on that segment. The root is walked from one segment below it, so the
 * first segment does not begin with a dot.
 */
export function dotLedWalk(
  place: string,
  levels: number,
  to: string,
  led: string,
): { spelling: string; control: string } {
  const walk = (segment: string) =>
    `${place === "/" ? `/a/${segment}/../..` : `${place}/${segment}/..`}${"/..".repeat(levels)}/${to}`;
  return { spelling: walk(led), control: walk(led.slice(1)) };
}

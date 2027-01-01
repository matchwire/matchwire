#!/usr/bin/env node
// Neighbour-unit scan (docs/decisions/0180) — the offline half of the fence
// that catches a DIFFERENT issue number describing the SAME phenomenon.
//
// The claims LOOP.md §Parallel drivers names are keyed on one issue number or
// one branch: the issue claim and the ADR-0075 build claim. Neither fires when
// two drivers hold two numbers for one repair; the collision that showed it is
// in ADR-0180.
//
// The scan is split three ways because only two thirds of it can be mechanised:
//
//   population  → the caller, with `gh`: the open issues whose status is in
//                 the category `started` (ADR-0180).
//                 `pnpm check` never reads remote state
//                 (check-specs-archive.mjs takes the same stance, ADR-0112).
//   ranking     → this file. Deterministic, offline, pure — which is what lets
//                 the first recorded collision replay as a fixture
//                 (neighbor-scan.test.mjs).
//   probe       → the agent fetches `gh pr list --state open --json
//                 number,url,headRefName,files`; this file intersects it with
//                 the paths the unit plans to touch. Same split one level down —
//                 fetching needs a credential, intersecting does not. It exists
//                 because the RANKING cannot see a drive-by repair at all: it
//                 rides under somebody else's title, and such a collision
//                 scored zero (ADR-0180).
//   evidence    → the spec's `## Neighbour-unit scan` section, policed by
//                 `checkScanSection`. The guard asks only that a section
//                 exists and that every record carries its evidence lines and
//                 exactly one known `verdict:`. The record's instant, the
//                 tool's fixed sentences and its own counts are pasted output
//                 for the judge and review to read, not something the guard
//                 re-derives (ADR-0180).
//
// Titles only, deliberately. The one real example's description was rewritten
// after it shipped, so a detector that needs a description cannot be validated
// against it; its title is unchanged (ADR-0180).
//
// TWO seats, and the second one is a different TARGET rather than a different
// moment. The draft seat points the ranking at the unit's OWN issue; a build
// once filed a duplicate of an issue that sat IN the population, and the
// ranking scored it zero against the unit's own issue but 3, first, against
// the issue about to be filed (ADR-0180). So the filing seat ranks against the
// content about to be filed, and the record says which seat it ran from in a
// `target:` line.
//
// The input names its `repositories`, and every row carries its canonical key
// `github:<repositoryId>:<issueId>:<number>` with its URL. The check here is
// offline: it proves that keys, URLs and repositories agree with each other,
// not that the issue exists.
//
// Recall belongs to ENUMERATION, not to the score. The population runs a few
// dozen issues, and every one of them is listed.
// The score only orders the list and annotates it, so there is no threshold and
// no automatic stop; a false positive costs one line in a spec.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { githubIssueUrl, githubPrUrl, githubUnit } from "./github-unit.ts";

/** The spec section this scan writes, and the guard reads. */
export const SCAN_HEADING = "## Neighbour-unit scan";

/** Non-spec files living in specs/ root — same exclusion as specs:check. */
export const EXCLUDED_FILES = new Set(["README.md", "_template.md"]);

/**
 * A verdict the agent may record. `CLEAR` = no neighbour is the same
 * phenomenon; `OVERLAP` = adjacent work worth a link; `DUPLICATE` = the
 * same phenomenon under another number, which sends the unit back the way a
 * twin build claim does (the `unit` skill, step 6). The last two name the other
 * issue by its key and its URL.
 */
const CLEAR_LINE = /^verdict:[ \t]*CLEAR[ \t]*$/;
const ISSUE_VERDICT_LINE = /^verdict:[ \t]*(?:OVERLAP|DUPLICATE) (github:\S+) (\S+)[ \t]*$/;

/** Any top-level `verdict:` line, valid value or not. */
const ANY_VERDICT_LINE = /^verdict:/;

/**
 * The prettier-folded shape of the record's evidence keys. `specs/**.md` is
 * formatted by prettier (ADR-0061), and any of these placed directly under the
 * candidate list with no blank line is absorbed as a list item's lazy
 * continuation and comes back indented. That form is a VIOLATION rather than
 * an accepted spelling: accepting it would let the guard bless a section that
 * silently changes meaning the moment `pnpm format` runs. render() always
 * emits the blank line before each of them.
 */
const FOLDED_RECORD_LINE = /^[ \t]+(verdict|probed|filed):/;

/**
 * How far back of its own seat the `filed:` sweep reaches, in hours.
 *
 * SIX, and the number is the knee of a measured sweep rather than a
 * preference: 6h is the smallest window in which every seat reached the
 * already-filed twin of the first collision where every seat fired, and 8h
 * covers no more (ADR-0180 holds the measurement).
 *
 * What that margin is NOT is a design guarantee, and the honest reading is the
 * narrow one. The distance the draft seat covers — filing to seat — is QUEUE
 * WAITING TIME, which has no upper bound at all. So the draft seat reaches a
 * twin by luck. What the window is sized for is
 * the FILING seat, where the distance is the interval between two reactions to
 * ONE event and the writer holds it to a few hours. This is a net rather than a
 * fence, and the `reach:` line makes the line say so itself.
 */
export const FILED_WINDOW_HOURS = 6;

/**
 * What a verdict in this section is a verdict ABOUT, stated by the instrument
 * instead of left for the reader to infer: a container declares its own reach.
 * A draft once read a correctly computed `CLEAR` as "the surfaces do not
 * overlap" and spent a draft and a build on a repair already on `main`
 * (ADR-0180). The ranking cannot say that: a drive-by repair does not
 * appear in the title it rides under.
 *
 * The second sentence is the same declaration for the `filed:` line, whose
 * reach is narrower than a reader would guess from its name: it is keyed on
 * CREATION TIME inside one window, so it says nothing about a PR that carries
 * no issue, nothing about a drive-by diff, nothing about a sibling filed
 * before that window opened, and nothing about one filed after the seat ran.
 */
export const REACH_LINE = `reach: this verdict rests only on a ranking of title words — a low score is not evidence that the touched surfaces do not overlap (a drive-by repair does not appear in a title). Only the \`probed:\` lines can speak about overlapping surfaces. The \`filed:\` lines reach only the siblings filed in the ${FILED_WINDOW_HOURS} hours before the seat and do not reach an issue filed earlier, an issue filed after the seat, a PR that carries no issue, or a drive-by diff`;

/**
 * The two seats a scan is run from, and what each one aims the ranking at.
 * `subject` is what this run was pointed AT, `silent` is the other object it
 * therefore says nothing about. `unnamed` is the identity stand-in for a
 * target that has no number yet, the filing seat's whole point, since the
 * issue is not filed.
 */
export const SEATS = {
  draft: {
    label: "draft seat",
    subject: "this unit's own issue",
    silent: "the issues this unit is about to file",
    unnamed: null,
  },
  filing: {
    label: "filing seat",
    subject: "the content about to be filed",
    silent: "this unit's own issue",
    unnamed: "to be filed",
  },
};

/** Any top-level `probed:` line: the count line or a crossing line. */
const PROBED_LINE = /^probed:[ \t]*\S/;

/** Fail-open marker for the probe half, the sibling of SCAN-UNAVAILABLE. */
const PROBE_UNAVAILABLE_LINE = /^PROBE-UNAVAILABLE:[ \t]*\S/;

/** Any top-level `filed:` line. */
const ANY_FILED_LINE = /^filed:[ \t]*\S/;

/** Fail-open marker for the filed sweep, the sibling of PROBE-UNAVAILABLE. */
const FILED_UNAVAILABLE_LINE = /^FILED-UNAVAILABLE:[ \t]*\S/;

/** `scanned: <ISO-8601 UTC>` — the population was actually fetched. */
const SCANNED_LINE = /^scanned:[ \t]*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z\b/;

/** Fail-open marker: the population could not be read, the unit continued (ADR-0180). */
const UNAVAILABLE_LINE = /^SCAN-UNAVAILABLE:[ \t]*\S/;

/** What the caller runs for the probe; this file only intersects its output. */
const PROBE_COMMAND = "gh pr list --state open --json number,url,headRefName,files";

/** What the caller runs for the filed sweep. */
const FILED_COMMAND = "gh issue list --state all --json id,number,title,url,createdAt";

/** `gh issue list` prints the GraphQL node id, which is not the id in the key. */
const ISSUE_KEY_HELP =
  "`id` is `github:<repositoryId>:<issueId>:<number>` and `issueUrl` is the issue's URL (issueId is the numeric id from `gh api repos/<owner>/<repo>/issues/<number> --jq .id`, not the node id `gh issue list` prints)";

/** Population size past which the CLI narrows by recency. */
export const POOL_LIMIT = 30;

/** The recency window applied once POOL_LIMIT is exceeded. */
export const RECENT_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Alphanumeric runs; the katakana run is taken separately. */
const LATIN_RUN = /[A-Za-z0-9]+/g;

/**
 * Katakana letters plus the prolonged sound mark (U+30FC), full-width and
 * half-width, so `レーン` and `ﾚｰﾝ` (both "lane") are each one token. U+30FB (・) is excluded
 * on purpose — it separates words in a Japanese title, and swallowing it would
 * glue `ビジネス・アプリ` (business app) into a token that matches nothing.
 */
const KATAKANA_RUN = /[ァ-ヺーｦ-ﾟ]{2,}/g;

/** A katakana run of nothing but prolonged marks carries no meaning. */
const KATAKANA_LETTER = /[ァ-ヺｦ-ﾝ]/;

/**
 * Lowercased token set of `text`. A bare number is dropped: an issue or PR
 * number is not a subject. No IDF, no stopword dictionary, no kanji bigrams: at
 * ten candidates, enumeration carries recall and the score only has to sort.
 * Pure function; no I/O.
 */
export function tokenize(text) {
  const tokens = new Set();
  for (const [run] of `${text ?? ""}`.matchAll(LATIN_RUN)) {
    const token = run.toLowerCase();
    if (token.length < 2 || /^\d+$/.test(token)) continue;
    tokens.add(token);
  }
  for (const [run] of `${text ?? ""}`.matchAll(KATAKANA_RUN)) {
    if (KATAKANA_LETTER.test(run)) tokens.add(run);
  }
  return tokens;
}

/** `{ id, title, description? }` → its token set. `description` is optional. */
function tokensOf(issue) {
  return tokenize(`${issue.title ?? ""}\n${issue.description ?? ""}`);
}

/** Code-point order of the keys, so two runs print the same list. */
function byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Rank `pool` against `target` by shared-token count. Returns every candidate —
 * never a filtered top-N — as `{ ...candidate, score, shared }`, sorted by score
 * descending then id ascending. `shared` is code-point sorted, which puts latin
 * before katakana. Pure function; no I/O.
 */
export function rank(target, pool) {
  const targetTokens = tokensOf(target);
  return pool
    .filter((candidate) => candidate.id !== target.id)
    .map((candidate) => {
      const shared = [...tokensOf(candidate)].filter((token) => targetTokens.has(token)).sort();
      return { ...candidate, score: shared.length, shared };
    })
    .sort((a, b) => b.score - a.score || byId(a, b));
}

/** ISO-8601 UTC to second precision, or `unknown` when the field is absent. */
function atSecond(iso) {
  if (!iso) return "unknown";
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? "unknown" : `${parsed.toISOString().slice(0, 19)}Z`;
}

/**
 * Narrow an oversized population by recency. Below POOL_LIMIT this is the
 * identity; above it, candidates started within RECENT_DAYS of `scannedAt`
 * survive and the caller is told, so the narrowing is never silent. A candidate
 * carrying no readable `startedAt` SURVIVES rather than being evicted (the
 * `Number.isNaN(started) ? true` below), and that keep rule is the mechanism
 * behind one of the four measurements ADR-0180 rejects a creation-time
 * widening on.
 */
export function narrowPool(pool, scannedAt) {
  if (pool.length <= POOL_LIMIT) return { pool, dropped: 0 };
  const at = new Date(scannedAt).getTime();
  // An unreadable timestamp must not silently delete the whole population —
  // showing too many candidates is a nuisance, showing none is a false CLEAR.
  if (Number.isNaN(at)) return { pool, dropped: 0 };
  const floor = at - RECENT_DAYS * DAY_MS;
  const kept = pool.filter((candidate) => {
    const started = candidate.startedAt ? new Date(candidate.startedAt).getTime() : Number.NaN;
    return Number.isNaN(started) ? true : started >= floor;
  });
  return { pool: kept, dropped: pool.length - kept.length };
}

/** Collapse whitespace, so free text can never inject a top-level line. */
const oneLine = (text) => `${text}`.replace(/\s+/g, " ").trim();

const nativeUrl = (row) => (row?.issueUrl ? ` ${oneLine(row.issueUrl)}` : "");

/** The `owner/repo` of an issue whose key and URL agree, else `null`. */
function issueRepository(id, issueUrl) {
  try {
    return githubIssueUrl(issueUrl, githubUnit(id));
  } catch {
    return null;
  }
}

function validVerdict(line) {
  if (CLEAR_LINE.test(line)) return true;
  const match = ISSUE_VERDICT_LINE.exec(line);
  return match !== null && issueRepository(match[1], match[2]) !== null;
}

/**
 * Check that every row agrees with itself and with `repositories`, and return
 * the URL of each key. Syntax and agreement only: whether the key names the
 * issue at that URL is for the caller, who read both from GitHub.
 */
function validateScope(target, pool, filed, repositories) {
  if (
    !Array.isArray(repositories) ||
    repositories.length === 0 ||
    new Set(repositories).size !== repositories.length
  ) {
    throw inputError(
      '`repositories` is required — pass every repository this scan read, each once, as `["owner/repo"]`',
    );
  }
  for (const repository of repositories) {
    const url = `https://github.com/${repository}/issues/1`;
    if (issueRepository("github:1:1:1", url) !== repository) {
      throw inputError(`repositories has ${JSON.stringify(repository)} — write it as owner/repo`);
    }
  }
  const urls = new Map();
  for (const row of [target, ...pool, ...(Array.isArray(filed?.issues) ? filed.issues : [])]) {
    // The filing seat's target is not filed yet, so it has no key and no URL.
    if (row === target && !row?.id && !row?.issueUrl) continue;
    const agrees =
      repositories.includes(issueRepository(row?.id, row?.issueUrl)) &&
      (urls.get(row.id) ?? row.issueUrl) === row.issueUrl;
    if (!agrees) {
      throw inputError(
        `the issue row ${JSON.stringify({ id: row?.id, issueUrl: row?.issueUrl })} does not agree with itself or with \`repositories\` — ${ISSUE_KEY_HELP}`,
      );
    }
    urls.set(row.id, row.issueUrl);
  }
  return urls;
}

/** Refuse a probe row whose URL, number and repository do not agree. */
function checkProbeRow(pr, repositories) {
  let ref = null;
  try {
    ref = githubPrUrl(pr?.url);
  } catch {
    // Answered below, with the row and the command that prints a good one.
  }
  const agrees =
    ref !== null &&
    ref.number === pr.number &&
    repositories.includes(ref.repository) &&
    (pr.repository === undefined || oneLine(pr.repository) === ref.repository);
  if (agrees) return;
  throw inputError(
    `the probe.openPrs row ${JSON.stringify({ number: pr?.number, url: pr?.url, repository: pr?.repository })} does not agree with itself or with \`repositories\` — pass the output of \`${PROBE_COMMAND}\` unchanged`,
  );
}

function filePath(file) {
  return typeof file === "string" ? file : (file?.path ?? "");
}

/**
 * The file probe's lines: one count line saying how many open PRs were
 * compared and how many share a path with the paths to touch, then one line
 * per PR that does, in number order. A PR with no shared path is counted on
 * the first line and not listed, because those lines were read by nobody.
 *
 * The score is NOT a trigger here, by the maintainer's ruling (ADR-0180) rather
 * than as an implementation choice. In a Japanese title, kanji
 * compounds carry no word boundary, and the tokenizer above therefore scores
 * structurally unrelated pairs the same as related ones: the collision that
 * brought in the probe touched BOTH of its unit's files and scored ZERO. A
 * trigger keyed on the score does not fire here occasionally — it does not
 * fire.
 *
 * What the AGENT supplies is the population (`gh pr list --state open --json
 * number,url,headRefName,files`) and the paths it plans to touch; what this file
 * does is the intersection. That is ADR-0180's three-way split applied one
 * level down: fetching needs a credential, intersecting does not, and
 * `pnpm check` still reads no remote state (ADR-0112). It does not contradict the
 * rule that the clock is measured here rather than passed in — a clock is
 * readable offline and a PR list is not.
 *
 * `probe` is REQUIRED and has no default. A default would emit a fail-open
 * marker for the caller who ran no probe at all, which makes "record nothing"
 * the shortest path to a green section — the vacuity this whole guard exists
 * to refuse.
 */
export function probeLines(probe, repositories) {
  if (probe === undefined || probe === null) {
    throw inputError(
      `no probe was passed — pass \`{ touching: [...], openPrs: <the output of ${PROBE_COMMAND}> }\`, or \`{ unavailable: <reason> }\``,
    );
  }
  if (probe.unavailable) return [`PROBE-UNAVAILABLE: ${oneLine(probe.unavailable)}`];
  if (!Array.isArray(probe.touching) || probe.touching.length === 0) {
    throw inputError(
      "probe.touching is empty — pass an array of at least one path that you plan to touch (an empty set shares a path with nothing)",
    );
  }
  const touching = new Set(probe.touching);
  const openPrs = probe.openPrs ?? [];
  if (!Array.isArray(openPrs)) {
    throw inputError(
      `probe.openPrs is not an array — pass the output of \`${PROBE_COMMAND}\` unchanged`,
    );
  }
  // An empty list is a measured zero, not an instrument failure, so it is the
  // count line alone rather than `PROBE-UNAVAILABLE`, which claims `gh` could
  // not answer. This file cannot tell an honest empty population from an
  // omitted one, exactly as it cannot tell an honest `pool` from a truncated
  // one. Both are the agent's to fetch.
  for (const pr of openPrs) checkProbeRow(pr, repositories);
  const crossing = openPrs
    .map((pr) => ({
      number: pr.number,
      url: pr.url,
      branch: oneLine(pr.headRefName ?? ""),
      // `gh --json files` returns `{ path, additions, deletions }`; a plain
      // string list is accepted too so a hand-assembled probe is not a
      // different shape from the one the command prints.
      files: (pr.files ?? []).map((file) => filePath(file)),
    }))
    .sort((a, b) => a.number - b.number)
    .flatMap((pr) => {
      // Git permits newlines in paths. Flatten paths as well as branches so
      // `docs/a.md\nverdict: CLEAR` cannot add a second verdict to the rendered
      // scan.
      const crossed = pr.files
        .filter((path) => touching.has(path))
        .map(oneLine)
        .sort();
      if (crossed.length === 0) return [];
      const who = `#${pr.number} ${pr.url} (${pr.branch})`;
      return [`probed: ${who} — shared paths (${crossed.length}): ${crossed.join(", ")}`];
    });
  return [
    `probed: compared ${openPrs.length} open PRs — ${crossing.length} share a path with the paths to touch`,
    ...crossing,
  ];
}

function isOutOfWindow(created, floor, at) {
  return created <= floor || created > at;
}

function windowFloor(at, scannedAt, windowHours) {
  if (Number.isNaN(at)) {
    throw inputError(`the seat time cannot be read as ISO-8601: ${JSON.stringify(scannedAt)}`);
  }
  const windowMs = windowHours * 60 * 60 * 1000;
  const floor = at - windowMs;
  return floor;
}

function excludedIds(filed, target) {
  if (filed.excluding !== undefined && !Array.isArray(filed.excluding)) {
    throw inputError(
      "filed.excluding is not an array — pass an array of the ids that this session filed",
    );
  }
  const mine = new Set(
    [...(filed.excluding ?? []), target?.id].map((id) => oneLine(id ?? "")).filter(Boolean),
  );
  return mine;
}

/**
 * The `filed:` sweep: every sibling CREATED inside `windowHours` of this seat,
 * ranked for ORDER only. Pure function; no I/O.
 *
 * It touches neither `pool` nor `narrowPool` nor `rank`'s candidate set, and
 * that separation is the whole of why it exists. ADR-0180 turned down growing
 * the POOL by creation time on four measurements, and one of them is a property
 * of `narrowPool` rather than of the idea: a candidate with no `startedAt`
 * survives the narrowing, so every widened case evicted the same four long-lived
 * in-progress candidates and bought no new row. A separate line has no such
 * mechanism to run backwards through, which is why the same rejection says in
 * as many words that enumerating recent filings in a line of their own is a
 * different question from the one it settled.
 *
 * Ordering, never a filter. The score sorts and annotates; recall belongs to
 * the enumeration, exactly as it does for the pool. In one measured build, all 46 rows scored zero, so a line showing only scored rows would show nothing
 * there — the score-keyed trigger ADR-0180 ruled out, arriving one line over.
 *
 * The target's own issue and whatever the caller declares it filed in this
 * session are taken out and COUNTED. The filing seat needs that: it sits inside
 * its own burst, and measured across the 368 seats in `specs/` the filing seat's
 * median row count is 10 against draft's 3.
 */
function filedSweep(target, filed, scannedAt, { windowHours = FILED_WINDOW_HOURS } = {}) {
  const at = new Date(scannedAt).getTime();
  // A NaN timestamp would make both window comparisons false and let
  // filings from any year into a six-hour scan.
  const floor = windowFloor(at, scannedAt, windowHours);
  // Refused rather than spread: a non-array `excluding` reached the spread as a
  // TypeError with a stack trace where every other bad input here is exit 2.
  const mine = excludedIds(filed, target);
  let excluded = 0;
  let unreadable = 0;
  const inWindow = [];
  for (const issue of filed.issues) {
    // An unreadable instant is COUNTED rather than dropped in silence: it can be
    // placed on neither side of the window, and `new Date(undefined)` answers
    // NaN rather than a position, so treating one as in-window or out would be
    // reporting a number nobody measured.
    const created = issue?.createdAt ? new Date(issue.createdAt).getTime() : Number.NaN;
    if (Number.isNaN(created)) {
      unreadable += 1;
      continue;
    }
    if (isOutOfWindow(created, floor, at)) continue;
    if (mine.has(oneLine(issue?.id ?? ""))) {
      excluded += 1;
      continue;
    }
    inWindow.push(issue);
  }
  return { ranked: rank(target, inWindow), excluded, unreadable, windowHours };
}

/**
 * The sweep's lines: a HEADER carrying the swept cardinality, the exclusions and
 * every zero-scoring id, then one line per scoring candidate in score order. So
 * the line count is always `scored + 1`, and the ids are all on the record while
 * the reading cost tracks the interesting half rather than the queue's depth.
 *
 * `filed` is REQUIRED and has no default, the stance `probe` and `seat` already
 * take: a default would make "sweep nothing" the shortest path to a green
 * section. `{ unavailable }` is the fail-open shape for when GitHub cannot be
 * read.
 *
 * The residue is `probe`'s, one population over: this file cannot tell an honest
 * empty `issues` from an omitted one. Both are the agent's to fetch.
 */
export function filedLines(target, filed, scannedAt, options = {}) {
  if (filed === undefined || filed === null) {
    throw inputError(
      "no filed was passed — pass `{ issues: [{id, issueUrl, title, createdAt}], excluding?: [id] }`, or `{ unavailable: <reason> }`",
    );
  }
  if (filed.unavailable) return [`FILED-UNAVAILABLE: ${oneLine(filed.unavailable)}`];
  if (!Array.isArray(filed.issues)) {
    throw inputError(
      `filed.issues is not an array — read the issues created before the seat time with \`${FILED_COMMAND}\` and pass them as an array of \`{id, issueUrl, title, createdAt}\` (an empty array when there are none)`,
    );
  }
  const { ranked, excluded, unreadable, windowHours } = filedSweep(
    target,
    filed,
    scannedAt,
    options,
  );
  const scored = ranked.filter((candidate) => candidate.score > 0);
  const zero = ranked.filter((candidate) => candidate.score === 0);
  const unread = unreadable > 0 ? `, and ${unreadable} whose createdAt is unreadable` : "";
  const zeros =
    zero.length > 0
      ? `score 0 for ${zero.length}: ${zero.map((candidate) => `${oneLine(candidate.id)}${nativeUrl(candidate)}`).join(", ")}`
      : "score 0 for none";
  return [
    `filed: swept ${ranked.length} filed in the ${windowHours} hours before the seat (excluded ${excluded} of this session's own filings${unread}) — ${zeros}`,
    ...scored.map((candidate) => {
      // A newline in either the ID or the note could inject another verdict.
      const note = options.notes?.[candidate.id]
        ? ` — ${oneLine(options.notes[candidate.id])}`
        : "";
      return `filed: ${oneLine(candidate.id)} (${candidate.score}: ${candidate.shared.join(", ")}) created ${atSecond(candidate.createdAt)}${nativeUrl(candidate)}${note}`;
    }),
  ];
}

/**
 * An error the CLI answers with exit 2 and one line, rather than exit 1 and a
 * stack trace. Tagged rather than caught by message, and NARROW on purpose: a
 * blanket catch around render() would turn a real defect into the same tidy
 * refusal a bad input gets. Same shape `probe` and `scannedAt` already take.
 */
function inputError(message) {
  return Object.assign(new Error(message), { neighborScanInput: true });
}

/**
 * The record's own declaration of what it was aimed at. Throws rather than
 * defaulting on every input it cannot state honestly.
 *
 * `seat` has NO default for the reason `probe` has none: a default would make
 * "say nothing about the target" the shortest path to a green section, and the
 * target is the very thing this record exists to pin down.
 *
 * An empty title is refused because it is the one NEW way to buy a false
 * `CLEAR`. The draft seat takes its title from the issue, but the filing seat's
 * comes off the caller's hand, and `rank()` over an empty token set scores
 * every candidate zero — a section that reads exactly like a clean one.
 */
function targetLine(target, seat) {
  // `Object.hasOwn`, never a truthy lookup: `SEATS["toString"]` is
  // `Object.prototype.toString` and passes a `!spec` check, which rendered
  // `target: undefined / … targeted only undefined, …` at exit 0
  // — measured by a judge. `__proto__` also switched the id check off, because
  // `spec.unnamed` came back `undefined` rather than `null`.
  const spec = Object.hasOwn(SEATS, seat) ? SEATS[seat] : undefined;
  if (!spec) {
    throw inputError(
      `unknown seat ${JSON.stringify(seat)} — use draft / filing (the filing seat targets the content about to be filed, docs/decisions/0180)`,
    );
  }
  const title = oneLine(target?.title ?? "");
  if (title === "") {
    throw inputError(
      "target.title is empty — with an empty title every candidate scores 0, which gives a false CLEAR that reads like a section that swept nothing. Pass the title of the target",
    );
  }
  const id = oneLine(target?.id ?? "");
  if (id === "" && spec.unnamed === null) {
    throw inputError(
      `target.id is empty — the ${spec.label} names its target by this unit's own issue. Pass its key as target.id and its URL as target.issueUrl`,
    );
  }
  const identity = `${id === "" ? spec.unnamed : id}${nativeUrl(target)} "${title}"`;
  return `target: ${spec.label} / ${identity} — this seat targeted only ${spec.subject}, and says nothing about ${spec.silent}`;
}

/**
 * The verdict as printed: the key gains the URL of the row it names. Refused
 * here rather than trusted, so what a CLI caller passes round-trips through the
 * guard and not only the default verdict does.
 */
function resolveVerdict(verdict, urls) {
  if (verdict === "CLEAR") return verdict;
  const url = urls.get(/^(?:OVERLAP|DUPLICATE) (\S+)$/.exec(verdict)?.[1]);
  if (url === undefined) {
    throw inputError(
      `unknown verdict ${JSON.stringify(verdict)} — use CLEAR / OVERLAP <key> / DUPLICATE <key>, where <key> is the \`id\` of a row in this input`,
    );
  }
  return `${verdict} ${url}`;
}

/**
 * Render the spec section. The returned string is exactly what the guard reads
 * — neighbor-scan.test.mjs round-trips render() through
 * checkScanSection() so an output the guard would reject cannot exist.
 *
 * `notes` maps a candidate id to the agent's one-line judgement; `verdict`
 * defaults to `CLEAR` so the bare render is already a valid section.
 */
export function render(
  target,
  pool,
  scannedAt,
  { seat, notes = {}, verdict = "CLEAR", probe, filed, repositories } = {},
) {
  const urls = validateScope(target, pool, filed, repositories);
  const ruling = resolveVerdict(verdict, urls);
  // Before anything renders: an unknown seat or an unnameable target is a
  // throw, never a section that quietly omits its own declaration.
  const declared = targetLine(target, seat);
  const { pool: effective, dropped } = narrowPool(pool, scannedAt);
  const ranked = rank(target, effective);
  const lines = [SCAN_HEADING, ""];
  lines.push(
    `scanned: ${atSecond(scannedAt)} / pool: GitHub ${repositories.join(", ")} / ${ranked.length} candidates`,
  );
  if (dropped > 0) {
    lines.push(
      `narrowed: the population exceeded ${POOL_LIMIT}, so it was narrowed to the candidates whose startedAt is within ${RECENT_DAYS} days (${dropped} excluded)`,
    );
  }
  // Its own block rather than a line welded under `scanned:`: every other
  // top-level key here is preceded by a blank line because prettier folds one
  // that is not, and the guard treats the folded form as a violation.
  lines.push("", declared);
  const candidates = ranked.map((candidate) => {
    const shared = candidate.shared.length > 0 ? `: ${candidate.shared.join(", ")}` : "";
    // A newline in a note or in the ID would inject top-level lines into the
    // section. `?.` as well as the destructuring default: that default only
    // fires on `undefined`, and an explicit `"notes": null` in the stdin
    // would otherwise throw here.
    const note = notes?.[candidate.id] ? ` — ${oneLine(notes[candidate.id])}` : "";
    return `- ${oneLine(candidate.id)} (${candidate.score}${shared}) started ${atSecond(candidate.startedAt)}${nativeUrl(candidate)}${note}`;
  });
  // Emitted only when there ARE candidates: an unconditional blank line would
  // leave two in a row on an empty population, which prettier collapses — the
  // one shape that turns `pnpm format:check` red on the tool's own output.
  if (candidates.length > 0) lines.push("", ...candidates);
  // Each of these blank lines is load-bearing, not cosmetic: without one
  // prettier folds the line after it into the last list item (see
  // FOLDED_RECORD_LINE). The probe sits between the candidates and the verdict
  // because it is the evidence the verdict is read against, and the filed sweep
  // sits between the pool and the probe because it is a second POPULATION
  // rather than a second reading of this one.
  lines.push("", ...filedLines(target, filed, scannedAt, { notes }));
  lines.push("", ...probeLines(probe, repositories));
  lines.push("", `verdict: ${ruling}`, "", REACH_LINE, "");
  return lines.join("\n");
}

/**
 * Blank out fenced code blocks, preserving line count. A spec that DOCUMENTS
 * the section format quotes it inside a ```markdown fence, and reading that as
 * the record would accept a spec whose only scan is an illustration. Measured:
 * the first run of this guard flagged its own spec's example instead of its
 * real section.
 */
function maskFences(lines) {
  let fence = null;
  return lines.map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null) {
      if (marker) fence = marker;
      return marker ? "" : line;
    }
    // CommonMark: the closer must use the same character and be AT LEAST as
    // long as the opener. Comparing only the first character would let a ```
    // line inside a ```` block close it, leaving the rest of the file unmasked.
    const isClosingFence = marker && marker[0] === fence[0] && marker.length >= fence.length;
    if (isClosingFence) fence = null;
    return "";
  });
}

/**
 * Every `## Neighbour-unit scan` block in `text`. All of them, not just the
 * first: a second heading of the same name would otherwise terminate the first
 * section and never be checked, so a well-formed record followed by a garbage
 * one would pass.
 */
function scanSections(text) {
  const lines = maskFences(text.split(/\r\n|\r|\n/));
  const sections = [];
  for (let start = 0; start < lines.length; start++) {
    if (lines[start].trim() !== SCAN_HEADING) continue;
    let end = lines.length;
    for (let index = start + 1; index < lines.length; index++) {
      if (/^##\s/.test(lines[index])) {
        end = index;
        break;
      }
    }
    sections.push(lines.slice(start + 1, end));
  }
  return sections;
}

function checkScannedPerSection(sections, violations) {
  for (const lines of sections) {
    if (lines.some((line) => SCANNED_LINE.test(line) || UNAVAILABLE_LINE.test(line))) continue;
    violations.push({
      rule: "missing-scanned",
      message:
        "a section has neither a `scanned: <ISO-8601 UTC>` line nor a `SCAN-UNAVAILABLE: <reason> <ISO-8601 UTC>` line — record in every section the time the population was read, or the reason it could not be read",
    });
  }
}

function checkFoldedLines(section, violations) {
  for (const key of new Set(section.map((line) => FOLDED_RECORD_LINE.exec(line)?.[1]))) {
    if (key === undefined) continue;
    violations.push({
      rule: `folded-${key}`,
      message: `\`${key}:\` is folded into the candidate list (it starts with whitespace) — put a blank line before it. Prettier absorbed it as a lazy continuation, and left like this the section changes meaning`,
    });
  }
}

function checkUnknownVerdicts(verdicts, violations) {
  for (const line of verdicts) {
    if (!validVerdict(line)) {
      violations.push({
        rule: "unknown-verdict",
        message: `\`${line.trim()}\` is not a known verdict — use \`CLEAR\`, \`OVERLAP <key> <issue-url>\` or \`DUPLICATE <key> <issue-url>\``,
      });
    }
  }
}

function checkFiledLines(record, violations) {
  if (record.filed.length === 0 && record.filedUnavailable.length === 0) {
    violations.push({
      rule: "missing-filed",
      message: `the record \`${record.raw}\` has no \`filed:\` line — read the issues created in the ${FILED_WINDOW_HOURS} hours before the seat with \`${FILED_COMMAND}\` and paste the output of \`pnpm exec mw-neighbor-scan\` as printed (separate lines that enter neither the pool nor the ranking, docs/decisions/0180). Use \`FILED-UNAVAILABLE: <reason>\` only when they cannot be read`,
    });
  }
}

/**
 * Check one spec's scan section. Returns `{ rule, message }[]` — empty when the
 * section is well-formed. Accepts a whole spec file or a bare render() output.
 */
export function checkScanSection(text) {
  const sections = scanSections(text);
  if (sections.length === 0) {
    return [
      {
        rule: "missing-section",
        message: `no \`${SCAN_HEADING}\` section — run the neighbour-unit scan at the top of draft with \`pnpm exec mw-neighbor-scan < input.json\` and paste its output (the \`unit\` skill, step 2). A section under any other heading is not read`,
      },
    ];
  }
  const violations = [];
  const section = sections.flat();
  // Per SECTION, because every other check here is per RECORD and a section
  // with no record has none to run: a bare `verdict: CLEAR` under a second
  // heading builds no record, so no per-record check would ever reach it.
  checkScannedPerSection(sections, violations);
  checkFoldedLines(section, violations);
  // Spelling is checked over the whole section (a `verdict:` outside any
  // record still has to be one of the known forms); the COUNT is per record,
  // below, with the other halves.
  checkUnknownVerdicts(
    section.filter((line) => ANY_VERDICT_LINE.test(line)),
    violations,
  );
  // Judged PER RECORD, never per section: pooling would let one seat's
  // evidence answer for another seat's silence.
  for (const record of scanRecords(text)) {
    checkFiledLines(record, violations);
    // Exactly one ruling per seat.
    if (record.verdict.length === 0) {
      violations.push({
        rule: "missing-verdict",
        message: `the record \`${record.raw}\` has no \`verdict:\` line — write the verdict as \`CLEAR\`, \`OVERLAP <key> <issue-url>\` or \`DUPLICATE <key> <issue-url>\` (running the scan is not enough). One verdict per seat; one per section is not enough`,
      });
    } else if (record.verdict.length > 1) {
      violations.push({
        rule: "extra-verdict",
        message: `the record \`${record.raw}\` has ${record.verdict.length} \`verdict:\` lines — a reader cannot tell which one is the verdict. One verdict per seat`,
      });
    }
    if (record.probed.length > 0 || record.probeUnavailable.length > 0) continue;
    violations.push({
      rule: "missing-probe",
      message: `the record \`${record.raw}\` has no probe of the open PRs — make one call to \`${PROBE_COMMAND}\` and paste the \`probed:\` lines the scan prints for the paths you plan to touch (the score does not decide whether to probe). Use \`PROBE-UNAVAILABLE: <reason>\` only when \`gh\` cannot be used`,
    });
  }
  return violations;
}

/**
 * Every record a spec's scan sections carry: one per `scanned:` /
 * `SCAN-UNAVAILABLE:` line, holding the evidence lines that follow it up to
 * the next record. Pure function; no I/O. Both seats normally write under ONE
 * heading, so the grouping is per RECORD rather than per section.
 */
export function scanRecords(text) {
  const records = [];
  for (const section of scanSections(text)) {
    let current = null;
    for (const line of section) {
      const kind = SCANNED_LINE.test(line)
        ? "scanned"
        : UNAVAILABLE_LINE.test(line)
          ? "unavailable"
          : null;
      if (kind !== null) {
        current = {
          kind,
          raw: line.trim(),
          probed: [],
          probeUnavailable: [],
          verdict: [],
          filed: [],
          filedUnavailable: [],
        };
        records.push(current);
        continue;
      }
      // Candidate lines before the section's first record belong to no scan.
      if (current === null) continue;
      if (PROBED_LINE.test(line)) {
        current.probed.push(line.trim());
        continue;
      }
      if (ANY_VERDICT_LINE.test(line)) {
        current.verdict.push(line.trim());
        continue;
      }
      if (PROBE_UNAVAILABLE_LINE.test(line)) {
        current.probeUnavailable.push(line.trim());
        continue;
      }
      if (ANY_FILED_LINE.test(line)) {
        current.filed.push(line.trim());
        continue;
      }
      if (FILED_UNAVAILABLE_LINE.test(line)) current.filedUnavailable.push(line.trim());
    }
  }
  return records;
}

/**
 * Walk `specs/` root and check every spec's scan section. A readdir walk, not a
 * grep: completeness has to belong to the walk, or a file simply never gets
 * asked. Returns `{ violations, checked }`; `violations` carry `file`.
 */
export function checkSpecsScan(root) {
  const specsDir = join(root, "specs");
  if (!existsSync(specsDir)) return { violations: [], checked: 0 };
  const files = readdirSync(specsDir)
    .filter((name) => name.endsWith(".md") && !EXCLUDED_FILES.has(name))
    .filter((name) => statSync(join(specsDir, name)).isFile())
    .sort();
  const violations = [];
  for (const file of files) {
    const text = readFileSync(join(specsDir, file), "utf8");
    for (const violation of checkScanSection(text)) violations.push({ file, ...violation });
  }
  return { violations, checked: files.length };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdin();
  if (raw.trim() === "") {
    process.stderr.write(
      `usage: pnpm exec mw-neighbor-scan < input.json
  {"repositories":["owner/repo"],"seat":"draft|filing","target":{"id","issueUrl","title","description?"},"pool":[{"id","issueUrl","title","startedAt"}],"probe":{"touching":["path"],"openPrs":<gh output>},"filed":{"issues":[{"id","issueUrl","title","createdAt"}],"excluding?":[id]},"notes?":{id:"judgement"},"verdict?":"CLEAR | OVERLAP <id> | DUPLICATE <id>"}
  in every row, ${ISSUE_KEY_HELP}; the filing seat's target has neither
  pool = the open issues whose status is in the category started, such as In progress (ADR-0180)
  probe.openPrs = the output of \`${PROBE_COMMAND}\`, unchanged; with several repositories, concatenate their outputs
  filed.issues = the issues created in the ${FILED_WINDOW_HOURS} hours before the seat, from \`${FILED_COMMAND}\` (they enter neither the pool nor the ranking)
  this script measures the record time when it runs — the input cannot pass one
`,
    );
    process.exit(2);
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`neighbor-scan: stdin cannot be read as JSON — ${error.message}\n`);
    process.exit(2);
  }
  // Refused rather than ignored. A hand-guessed wall clock once rode through
  // this field as the record, and a green `pnpm check` confirmed it
  // (ADR-0180). Ignoring the field silently would leave the caller believing
  // the value they passed is what got recorded.
  if (input.scannedAt !== undefined) {
    process.stderr.write(
      "neighbor-scan: `scannedAt` is not accepted — this script measures the record time itself when it runs. Remove it from the input and run again (ADR-0180)\n",
    );
    process.exit(2);
  }
  // Refused rather than defaulted, for the reason probeLines() states: a
  // default fail-open marker would make "run no probe" the shortest path to a
  // green section.
  if (input.probe == null) {
    process.stderr.write(
      `neighbor-scan: \`probe\` is required — make one call to \`${PROBE_COMMAND}\`, pass its output as \`probe.openPrs\` and the paths you plan to touch as \`probe.touching\`. The score does not decide whether to probe (ADR-0180). Use \`"probe": {"unavailable": "<reason>"}\` only when \`gh\` cannot be used\n`,
    );
    process.exit(2);
  }
  // Refused rather than defaulted, the same shape as `probe` above: a default
  // seat would let the filing run that never happened be spelled exactly like
  // the draft run that did.
  if (input.seat === undefined || !Object.hasOwn(SEATS, input.seat)) {
    process.stderr.write(
      'neighbor-scan: `seat` is required — pass `"seat":"draft"` or `"filing"`. `filing` is run directly before an issue is filed: its `target` is the content about to be filed (not this unit\'s own issue) and its `probe.touching` is the paths that content is based on (ADR-0180)\n',
    );
    process.exit(2);
  }
  // Refused rather than defaulted, the same shape as `probe` above: with a
  // default, sweeping no filings at all would be the shortest path to a green
  // section, and the sweep is the whole of what this line adds.
  if (input.filed == null) {
    process.stderr.write(
      `neighbor-scan: \`filed\` is required — read the issues created in the ${FILED_WINDOW_HOURS} hours before the seat time with \`${FILED_COMMAND}\` and pass them as \`"filed": {"issues": [{"id","issueUrl","title","createdAt"}], "excluding": ["an id that this session filed"]}\`; ${ISSUE_KEY_HELP}. This set enters neither the pool nor the ranking (ADR-0180). Use \`"filed": {"unavailable": "<reason>"}\` only when \`gh\` cannot be used\n`,
    );
    process.exit(2);
  }
  const scannedAt = new Date().toISOString();
  const pool = input.pool ?? [];
  // The WHOLE rendering path inside the try, not only render(): with
  // `narrowPool` outside it, the one defect a JSON stdin can express (a
  // non-array `pool`) threw before the catch could be judged, and the test
  // meant to pin the catch's narrowness passed either way — vacuous, measured.
  try {
    const { dropped } = narrowPool(pool, scannedAt);
    if (dropped > 0) {
      process.stderr.write(
        `neighbor-scan: the population of ${pool.length} exceeds ${POOL_LIMIT} — narrowed to the candidates whose startedAt is within ${RECENT_DAYS} days, ${dropped} excluded\n`,
      );
    }
    process.stdout.write(render(input.target, pool, scannedAt, input));
  } catch (error) {
    // Only the refusals this file raises deliberately; anything else is a
    // defect and keeps its stack trace. A blanket catch here once left every
    // test green, so the narrowness has a test of its own (a non-array `pool`
    // must still exit 1 with its stack).
    if (!error?.neighborScanInput) throw error;
    process.stderr.write(`neighbor-scan: ${error.message}\n`);
    process.exit(2);
  }
}

// Realpath both sides: through the pnpm shim an unrealpathed compare exited 0, doing nothing.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await main();
}

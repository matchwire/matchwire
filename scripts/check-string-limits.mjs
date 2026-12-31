// Boundary string-ceiling sweep (ADR-0153) — the exit-code gate
// `pnpm strings:check` / CI runs.
//
// Every boundary `z.string()` / `z.email()` / `z.url()` must state a length
// ceiling: an unbounded boundary string is an invitation to store arbitrarily
// large input (storage/index bloat, prompt-budget blowups, UI states no
// design accounts for). This sweep scans the boundary directories for those
// zod literals and fails when one has neither a same-statement bound
// (`.max(…)` or `.length(…)` chained on it) nor an explicit escape.
//
// Escapes are explicit, never heuristic (the ADR-0140 discipline):
// `// unbounded-string: <reason>` on the same or the immediately preceding
// line — the reason is mandatory (a pattern-bounded regex, an opaque token
// whose length another layer bounds, …).
//
// Pre-existing debt is frozen in a shrink-only count baseline
// (`scripts/string-limits-baseline.json`):
// a file may never grow past its budget, `--update-baseline` only shrinks
// (except the one bootstrap run that measures the initial debt), and a new
// file cannot be added to the baseline outside bootstrap.
//
// The sweep runs against a LIVE tree (sibling tests in the node --test lane
// create and remove on-tree fixtures), so a file that vanishes between
// enumeration and read is a skip, never a crash — see scripts/sweep-fs.mjs.
//
// Deterministic. The bracket-aware `.max(` scan below is this file's own, but
// the question "is this text code here?" is not: that goes to JavaScript's own
// parser through `scripts/js-source-view.mjs` (ADR-0190), which is also where
// this sweep's refusals live and where they are shared with every other
// instrument reading the same source (ADR-0197).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { UnreadableSourceError, commentView, neutralizeNonCode } from "./js-source-view.mjs";
import { readFileIfPresent, statIfPresent } from "./sweep-fs.mjs";

// MW_STRINGS_CHECK_ROOT is a test-only seam so the CLI's exit-code contract
// can be exercised against a fixture repo (the MW_DATES_CHECK_ROOT shape);
// CI never sets it.
const REPO_ROOT =
  process.env.MW_STRINGS_CHECK_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Boundary directories, relative to the repo root: the packages whose zod
 * literals face user, AI, or import input. connectors/rag/evals start
 * outside the sweep — widen here (plus a baseline refresh) when they grow
 * boundary schemas.
 */
export const BOUNDARY_ROOTS = [
  "packages/schema/src",
  "packages/mcp/src",
  "packages/agent/src",
  "packages/jobs/src",
  "apps/web/app",
];

const BASELINE_FILE = "string-limits-baseline.json";

// `// unbounded-string: <reason>` — the reason is mandatory, same or previous
// line. The line-comment prefix is part of the contract and the match runs
// against the view where ONLY comments survive, so the token has to sit inside
// a real comment: a string, a template, jsx prose and a shebang all blank away
// before the match ever runs. A block comment that spells the `//` inside
// itself — `/* // unbounded-string: … */` — does exempt, because it IS a
// comment; only the bare `/* unbounded-string: … */` form is refused. Both are
// measured in this file's guard.
const UNBOUNDED_STRING_RE = /\/\/\s*unbounded-string:\s*\S/;

/** The zod string-literal openers this sweep judges. */
const ZOD_STRING_RE = /\bz\s*\.\s*(?:string|email|url)\s*\(\s*\)/g;

/** Chained calls that bound the literal's length. */
const BOUNDING_CALL_RE = /^(?:max|length)$/;

/** The extensions the walk below reads, and what `extensionsRead` reports. */
export const SWEPT_EXTENSION_RE = /\.(?:tsx|mts|cts|ts)$/;

function walk(root, out = []) {
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return out;
  }
  for (const entry of entries.sort()) {
    const path = join(root, entry);
    const stats = statIfPresent(path);
    if (stats === null) continue;
    if (stats.isDirectory()) {
      // Test scaffolding is not a boundary: fixtures legitimately build
      // unbounded strings.
      if (entry === "node_modules" || entry === "testing" || entry === "dist") continue;
      walk(path, out);
      continue;
    }
    const isUnscannedFile =
      !SWEPT_EXTENSION_RE.test(entry) || entry.endsWith(".d.ts") || /\.test\.|\.spec\./.test(entry);
    if (isUnscannedFile) continue;
    out.push(path);
  }
  return out;
}

function isClosingBracket(char) {
  return char === ")" || char === "]" || char === "}";
}

/**
 * True when the statement starting right after a zod string literal chains a
 * bounding call. The scan is bracket-aware: `.max(` counts only at depth 0
 * (directly chained), and the statement ends at a `;` or `,` at depth 0 or
 * when the enclosing bracket closes — so a neighbouring field's `.max(`
 * never vouches for this literal.
 */
export function statementHasBound(text, from) {
  let depth = 0;
  for (let index = from; index < text.length; index++) {
    const char = text[index];
    if (char === "(" || char === "[" || char === "{") {
      depth += 1;
      continue;
    }
    if (isClosingBracket(char)) {
      depth -= 1;
      if (depth < 0) return false;
      continue;
    }
    if (depth > 0) continue;
    if (char === ";" || char === ",") return false;
    if (char !== ".") continue;
    const method = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(text.slice(index + 1));
    if (method !== null && BOUNDING_CALL_RE.test(method[1])) return true;
  }
  return false;
}

/**
 * Scan one file's text; returns 1-based line numbers of unbounded literals.
 *
 * `path` is not decoration: the shared view reads the ScriptKind off the
 * extension, and a defaulted one turns hundreds of ordinary files into syntax
 * errors. It throws `UnreadableSourceError` for a source it refuses, which
 * `runCheck` files as a violation rather than swallowing.
 */
export function scanSource(text, path) {
  return scanFile(text, path).findings;
}

/**
 * The same scan, plus how many boundary zod literals the file CONTAINS —
 * bounded, escaped or not.
 *
 * The count shares this function's views rather than re-reading the file: a
 * third parse per file cost +44% on the sweep for a number the first two
 * already hold. It exists because a sweep whose findings are `[]` because it
 * read nothing looks identical to one that read everything and found nothing
 * wrong, and this is the number that tells them apart.
 */
function scanFile(text, path) {
  const lines = text.split("\n");
  const lineStarts = [0];
  for (const line of lines) {
    lineStarts.push((lineStarts.at(-1) ?? 0) + line.length + 1);
  }
  const lineOf = (offset) => {
    let low = 0;
    let high = lineStarts.length - 2;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (lineStarts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  const code = neutralizeNonCode(text, { path });
  // The escape view keeps ONLY comments: `// unbounded-string:` must be a
  // genuine comment, never text smuggled into a string, a template, jsx prose
  // or a shebang.
  const escapeLines = commentView(text, { path }).split("\n");
  const findings = [];
  let literalCount = 0;
  for (const match of code.matchAll(ZOD_STRING_RE)) {
    literalCount += 1;
    const lineIndex = lineOf(match.index);
    const sameLine = escapeLines[lineIndex] ?? "";
    const previousLine = escapeLines[lineIndex - 1] ?? "";
    if (UNBOUNDED_STRING_RE.test(sameLine) || UNBOUNDED_STRING_RE.test(previousLine)) continue;
    if (statementHasBound(code, match.index + match[0].length)) continue;
    findings.push(lineIndex + 1);
  }
  return { findings, literals: literalCount };
}

function loadBaseline(root) {
  try {
    return JSON.parse(readFileSync(join(root, "scripts", BASELINE_FILE), "utf8"));
  } catch {
    return null;
  }
}

function recordOverBudgetViolations(perFile, baseline, violations) {
  for (const [file, findings] of [...perFile].sort(([a], [b]) => a.localeCompare(b))) {
    const budget = baseline[file] ?? 0;
    if (findings.length > budget) {
      violations.push({
        file,
        lines: findings,
        count: findings.length,
        budget,
        message:
          `${findings.length} unbounded boundary z.string()/z.email()/z.url() call(s), over the baseline ` +
          `of ${budget} — chain .max(<constant>) or write ` +
          "`// unbounded-string: <reason>` (ADR-0153)",
      });
    }
  }
}

function shrinkBudgets(source, perFile, baseline, next) {
  for (const file of source) {
    const current = perFile.get(file)?.length ?? 0;
    const budget = baseline[file] ?? current;
    if (current > 0) next[file] = Math.min(current, budget);
  }
}

export function runCheck(root, { updateBaseline = false } = {}) {
  const perFile = new Map();
  const refusals = [];
  // What the sweep actually JUDGED, per declared root — the paths, not a count.
  // A verdict of "no new unbounded strings" passes exactly as happily over a
  // root that contributed nothing, so the scope has to be reportable rather
  // than assumed; and it is recorded AFTER the scan, because a counter
  // incremented before it vouches for enumeration rather than for judgement
  // (measured: skipping a whole root's scan left every lane green).
  const filesPerRoot = new Map();
  const extensionsRead = new Set();
  let literalsFound = 0;
  for (const boundaryRoot of BOUNDARY_ROOTS) {
    for (const file of walk(join(root, boundaryRoot))) {
      const text = readFileIfPresent(file);
      if (text === null) continue;
      const relative = file.slice(root.length + 1).replaceAll("\\", "/");
      // Read off the PATH, never off `SWEPT_EXTENSION_RE`: derived from the
      // regex, narrowing that regex changed the walk and the report together
      // and the pin saw nothing (measured — dropping `.mts`/`.cts` was green on
      // all three lanes).
      extensionsRead.add(relative.slice(relative.lastIndexOf(".")));
      const judged = () =>
        filesPerRoot.set(boundaryRoot, [...(filesPerRoot.get(boundaryRoot) ?? []), relative]);
      let scanned;
      try {
        scanned = scanFile(text, relative);
      } catch (error) {
        // ONLY this class. A blanket catch here would turn a defect in the
        // sweep into a tidy per-file violation, which is the shape ADR-0190
        // moved fail-closed to avoid.
        if (!(error instanceof UnreadableSourceError)) throw error;
        // A refusal is never budgeted away: it stays out of `perFile`, so
        // `--update-baseline` cannot record it and the baseline cannot excuse
        // it. A file this sweep could not read is a file whose ceilings
        // nobody checked.
        refusals.push({
          file: relative,
          lines: [error.line],
          count: 1,
          budget: 0,
          message: error.message,
        });
        // A refusal IS a judgement — it goes into `violations` — so the file
        // counts as judged.
        judged();
        continue;
      }
      judged();
      literalsFound += scanned.literals;
      if (scanned.findings.length === 0) continue;
      perFile.set(relative, scanned.findings);
    }
  }

  const loaded = loadBaseline(root);
  const hadBaseline = loaded !== null;
  const bootstrapping = updateBaseline && !hadBaseline;
  const baseline = bootstrapping
    ? Object.fromEntries([...perFile].map(([file, findings]) => [file, findings.length]))
    : (loaded ?? {});

  const violations = [...refusals].sort((a, b) => a.file.localeCompare(b.file));
  recordOverBudgetViolations(perFile, baseline, violations);

  let baselineUpdated = false;
  if (updateBaseline) {
    // Shrink-only: existing entries drop to current counts (never grow),
    // files now at 0 fall out, and no file is ever ADDED outside the
    // bootstrap — a new debt file stays an error you cannot update away.
    const next = {};
    const source = bootstrapping ? [...perFile.keys()].sort() : Object.keys(baseline).sort();
    shrinkBudgets(source, perFile, baseline, next);
    writeFileSync(join(root, "scripts", BASELINE_FILE), `${JSON.stringify(next, null, 2)}\n`);
    baselineUpdated = true;
  }

  return {
    perFile,
    refusals,
    violations,
    baselineUpdated,
    bootstrapping,
    filesPerRoot,
    extensionsRead,
    literalsFound,
  };
}

function main(argv) {
  const updateBaseline = argv.includes("--update-baseline");
  const unknown = argv.filter((arg) => arg !== "--update-baseline");
  if (unknown.length > 0) {
    process.stderr.write(`unknown argument(s): ${unknown.join(" ")}\n`);
    process.exit(2);
  }
  const { perFile, violations, baselineUpdated, bootstrapping } = runCheck(REPO_ROOT, {
    updateBaseline,
  });
  if (baselineUpdated) {
    process.stdout.write(
      bootstrapping
        ? `strings:check baseline bootstrapped (${perFile.size} file(s) measured)\n`
        : "strings:check baseline shrunk to current counts\n",
    );
  }
  if (violations.length === 0) {
    const total = [...perFile.values()].reduce((sum, findings) => sum + findings.length, 0);
    process.stdout.write(
      `strings:check ok — no new unbounded boundary string (existing debt ${total}, within the baseline)\n`,
    );
    process.exit(0);
  }
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  for (const violation of violations) {
    process.stderr.write(
      `${prefix}${violation.file}:${violation.lines.join(",")} — ${violation.message}\n`,
    );
  }
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));

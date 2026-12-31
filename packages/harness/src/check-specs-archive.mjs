#!/usr/bin/env node
// Specs-archive guard (ADR-0112) — the exit-code gate `pnpm specs:check`
// / CI runs.
//
// A shipped spec moves to specs/archive/ (ADR-0112). This gate fails the
// PR when a spec DIRECTLY under specs/
// (specs/archive/ is out of scope) carries a terminal frontmatter status
// (`shipped` / `done`), no interpretable `status:` at all (an evasion would
// otherwise just omit the frontmatter), a status outside the known vocabulary
// (an unknown word like `in progress` would otherwise slip every status rule),
// or shares its filename with a spec already in specs/archive/ (a split-PR
// squash can cancel the root add against the `git mv`, so the root copy's
// deletion never reaches main — the archived copy is the canon).
//
// One residue class stays out of mechanical reach: a merged issue's spec left
// non-terminal in specs/ root with NO archive copy. Detecting it needs the
// external fact "was the issue actually merged?", which this gate deliberately
// refuses to query (see below). That class is carried by process backstops
// instead: the shipping PR itself moves the spec (the `unit` skill's step 9) and review's code-vs-spec drift check.
//
// Every violation fails: there is no list of tolerated specs, so one terminal
// spec in specs/ root is already red.
//
// Deterministic and dependency-free (node: built-ins only) — deliberately NOT
// a "was the issue actually merged?" oracle: GitHub lookups are
// network/token-dependent and misfire on stacked partial merges (see ADR-0112,
// Alternatives). Frontmatter is the whole contract.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-root.mjs";

// MW_SPECS_CHECK_ROOT is a test-only seam so the CLI's exit-code / ::error::
// contract can be exercised against a fixture repo; CI never sets it. The
// default is the caller's repository (`repoRoot()`: the cwd, or MW_REPO_ROOT),
// never this file's parent — under `@matchwire/harness` that parent is no
// repository.
const REPO_ROOT = process.env.MW_SPECS_CHECK_ROOT ?? repoRoot();

// Paths are repo-root-relative with posix separators.
const SPECS_DIR = "specs";

// Statuses that mean "this spec's work has shipped — it belongs in
// specs/archive/". `done` remains a terminal alias until existing specs are
// normalized, after which this set can shrink.
const TERMINAL_STATUSES = ["shipped", "done"];

// The whole status vocabulary a root spec may carry (compared
// case-insensitively). Anything outside is an `unknown-status` violation —
// without this allowlist a typo'd or invented word passes every rule.
const KNOWN_STATUSES = ["draft", "ready", "implementing", ...TERMINAL_STATUSES];

// Non-spec files living in specs/ root.
const EXCLUDED_FILES = new Set(["README.md", "_template.md"]);

/**
 * Parse the frontmatter `status:` of a spec. Naive line parsing of the leading
 * `---` block; a trailing
 * `# comment` on the value is ignored. Returns the status string, or null when
 * there is no interpretable `status:` (no frontmatter, no status line, or an
 * empty value).
 */
export function parseSpecStatus(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!block) return null;
  for (const line of block[1].split(/\r?\n/)) {
    const kv = /^status:(.*)$/.exec(line);
    if (!kv) continue;
    const value = kv[1].split("#")[0].trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

/**
 * Run the gate against `root`. Returns { violations, checked }.
 * Violations are { file, rule: "terminal-status" | "missing-status" |
 * "unknown-status" | "duplicate-of-archive", message } with `file` the bare
 * filename under specs/.
 */
export function checkSpecsArchive(root) {
  const specsDir = join(root, SPECS_DIR);
  const files = readdirSync(specsDir)
    .filter((name) => name.endsWith(".md") && !EXCLUDED_FILES.has(name))
    .filter((name) => statSync(join(specsDir, name)).isFile())
    .sort();
  const archiveDir = join(specsDir, "archive");
  const archived = new Set(existsSync(archiveDir) ? readdirSync(archiveDir) : []);

  const violations = [];
  for (const file of files) {
    if (archived.has(file)) {
      violations.push({
        file,
        rule: "duplicate-of-archive",
        message:
          "a spec of the same name also exists in specs/archive/ (a violation whatever the status) — if the archived copy is the canonical one, `git rm` the copy in the root; otherwise remove the duplicate",
      });
    }
    const status = parseSpecStatus(readFileSync(join(specsDir, file), "utf8"));
    if (status === null) {
      violations.push({
        file,
        rule: "missing-status",
        message:
          "the frontmatter `status:` cannot be read — add a status or move the spec to specs/archive/ (a spec without frontmatter does not pass this gate)",
      });
    } else if (TERMINAL_STATUSES.includes(status.toLowerCase())) {
      violations.push({
        file,
        rule: "terminal-status",
        message: `a spec with the terminal status \`${status}\` is still in the specs/ root — the PR that ships it moves it to specs/archive/ with \`git mv\` (matchwire/matchwire ADR-0112)`,
      });
    } else if (!KNOWN_STATUSES.includes(status.toLowerCase())) {
      violations.push({
        file,
        rule: "unknown-status",
        message: `status \`${status}\` is not one of the known statuses (${KNOWN_STATUSES.join(" / ")}) — correct it to a known status or move the spec to specs/archive/ (an unknown status does not pass this gate)`,
      });
    }
  }

  return { violations, checked: files.length };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    console.error("usage: mw-check-specs-archive");
    process.exit(2);
  }
  if (!existsSync(join(REPO_ROOT, SPECS_DIR))) {
    console.error(
      `mw-check-specs-archive: no ${SPECS_DIR}/ under ${REPO_ROOT} — run from the repository root, or name it in MW_REPO_ROOT`,
    );
    process.exit(1);
  }
  const { violations, checked } = checkSpecsArchive(REPO_ROOT);
  if (violations.length === 0) {
    console.log(`specs:check ok — checked ${checked} spec(s) in the specs/ root; no terminal spec`);
    process.exit(0);
  }
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  for (const v of violations.sort((a, b) => a.file.localeCompare(b.file))) {
    console.error(`${prefix}${SPECS_DIR}/${v.file} [${v.rule}] ${v.message}`);
  }
  console.error(`specs:check — ${violations.length} violation(s)`);
  process.exit(1);
}

// realpath both sides (the test-lanes.mjs idiom): through the bin shim argv[1]
// is the symlinked path while import.meta.url is resolved, and a bare equality
// would skip main() and exit 0 — a silent green from a gate.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}

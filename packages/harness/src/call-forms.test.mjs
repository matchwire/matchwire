// The harness-member commands this repository's own procedures write, held to
// the manifest, and the bin form run as written. A skill or LOOP.md names a
// member in one of two forms (README §Call forms): by path,
// `node packages/harness/src/<file>`, which runs in a tree that holds the
// package source, and through the bin, `pnpm exec mw-<bin>`, which runs only
// where a package depending on the harness was installed — at this
// repository's root it is `Command not found`, because the root depends on no
// workspace package (ADR-0062). A procedure read here that spells the bin
// form alone therefore names a command nobody at this root can run.
//
// The suite reads every tracked `harness/.apm/skills/*/SKILL.md` and both loop files with
// the Markdown parser and takes the code spans and fenced blocks. Each path form
// it finds must name a bin target of the manifest; each bin form is spawned
// through real `pnpm exec` in a consumer-shaped temporary tree and must reach
// the member's `main` — the refusal bin-shims-fixture.mjs's `judge` reads from
// an empty root. That every bin target itself reaches its `main` is
// bin-shims.test.mjs's. Placeholders (`mw-<name>`, `<name>.mjs`) are not
// spellings; the deployed copies are held equal to their sources by
// `pnpm agents:check`.
//
// The population is what git tracks, asked of git's index and never of the
// directory: a `.DS_Store`, an empty directory or a personal skill nobody
// added sits on one machine only, and a suite that listed the directory would
// be red there and nowhere else. A skill source not yet `git add`ed is
// therefore not read until it is staged. What an untracked entry under a
// deployed directory means is the drift gate's rule, not this suite's.
//
// A bin behind a path segment is no spelling (`feature/mw-…`, `specs/mw-…`)
// with one exception, the two segments pnpm itself writes: a bin named behind
// `node_modules/.bin/` is a command, and one no `pnpm exec` introduces.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { frontmatter } from "micromark-extension-frontmatter";
import { EXPECTED, judge, shimTree } from "./bin-shims-fixture.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
// A child handed stdin and awaited synchronously ends on its own timeout: no
// test time limit reaches a body blocked in a sync child (docs/decisions/0178).
const CHILD_TIMEOUT_MS = 150_000;
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const PATH_FORM = /\bnode\s+packages\/harness\/src\/([\w-]+(?:\.[\w-]+)+)/g;
const BIN_FORM = /\bpnpm\s+exec\s+(mw-[a-z0-9-]+)/g;
// A bin's name standing as a word of its own: not a path segment
// (`feature/mw-…`), not the tail of a longer name.
const BIN_NAME = /(?<![\w/.-])mw-[a-z0-9]+(?:-[a-z0-9]+)*(?![\w-])/g;
// The one path that is a command: the directory pnpm links a package's bins
// into, wherever the `node_modules` stands.
const BIN_PATH = /(?<![\w-])node_modules\/\.bin\/(mw-[a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/g;

/** The text of every code span and fenced block of a Markdown document. */
function codeOf(markdown) {
  const tree = fromMarkdown(markdown, {
    extensions: [frontmatter(["yaml"])],
    mdastExtensions: [frontmatterFromMarkdown(["yaml"])],
  });
  const found = [];
  const walk = (node) => {
    if (node.type === "inlineCode" || node.type === "code") found.push(node.value);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return found;
}

/**
 * The member spellings a document's code holds: path-form files, bin-form
 * names, and `bare` — every `mw-…` word that no `pnpm exec` introduces, and
 * every one named by its path into `node_modules/.bin/`.
 */
function spellings(markdown) {
  const files = new Set();
  const bins = new Set();
  const bare = new Set();
  for (const code of codeOf(markdown)) {
    for (const [, file] of code.matchAll(PATH_FORM)) files.add(file);
    for (const [, bin] of code.matchAll(BIN_FORM)) bins.add(bin);
    for (const match of code.matchAll(BIN_NAME)) {
      if (!/\bpnpm\s+exec\s+$/.test(code.slice(0, match.index))) bare.add(match[0]);
    }
    for (const [, bin] of code.matchAll(BIN_PATH)) bare.add(bin);
  }
  return { files: [...files].sort(), bins: [...bins].sort(), bare: [...bare].sort() };
}

/** The bin whose manifest target is `./src/<file>`, or undefined. */
const binOf = (file, bin = manifest.bin) =>
  Object.keys(bin).find((name) => bin[name] === `./src/${file}`);

/**
 * What is wrong with the spellings of `documents` (`{ name, text }`), one line
 * each: a path that is no bin target of the manifest, a bin the manifest does
 * not declare, a document that spells a bin form without the path form of the
 * same member, and a bin named as a command without `pnpm exec` directly
 * before it (bare, behind a flag, or by its path into `node_modules/.bin/`) —
 * a form neither tree is shown to run.
 */
function problems(documents, bin = manifest.bin) {
  const out = [];
  for (const { name, text } of documents) {
    const { files, bins, bare } = spellings(text);
    for (const spelled of bare) {
      if (bin[spelled] !== undefined) {
        out.push(`${name}: names ${spelled} without pnpm exec directly before it`);
      }
    }
    for (const file of files) {
      if (binOf(file, bin) === undefined) {
        out.push(`${name}: packages/harness/src/${file} is no bin target of the manifest`);
      }
    }
    for (const spelled of bins) {
      if (bin[spelled] === undefined) {
        out.push(`${name}: ${spelled} is no bin of the manifest`);
      } else if (!files.some((file) => binOf(file, bin) === spelled)) {
        out.push(`${name}: spells pnpm exec ${spelled} without the path form of that member`);
      }
    }
  }
  return out;
}

// The three variables a git hook sets to name its own repository are dropped,
// so git answers for the directory it is run in; any other that bends the
// reading leaves an assertion red, never a quiet second population.
const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...GIT_ENV } = process.env;

/**
 * The directories `<under>/<dir>/SKILL.md` that the repository at `root`
 * tracks and the working tree still holds, sorted. `root` is the repository's
 * own root: git is kept from climbing to one above it, and a `root` git cannot
 * answer for is an assertion failure, never an empty list.
 */
function trackedSkillDirs(root, under) {
  const listed = spawnSync("git", ["ls-files", "-z", "--", `:(glob)${under}/*/SKILL.md`], {
    cwd: root,
    encoding: "utf8",
    env: { ...GIT_ENV, GIT_CEILING_DIRECTORIES: dirname(resolve(root)) },
  });
  assert.equal(listed.error, undefined, `git ls-files in ${root}: ${listed.error?.message}`);
  assert.equal(listed.status, 0, `git ls-files in ${root}: ${listed.stderr}`);
  return listed.stdout
    .split("\0")
    .filter((path) => path !== "" && existsSync(join(root, path))) // deleted in the working tree
    .map((path) => path.slice(under.length + 1, -"/SKILL.md".length))
    .sort();
}

const SKILLS = "harness/.apm/skills";

const INSTALLED_LOOP = ".agents/skills/loop-issues/references/LOOP.md";
const LOOP_REFERENCE = `${SKILLS}/loop-issues/references/LOOP.md`;
const ISSUES_REFERENCE = `${SKILLS}/loop-issues/references/ISSUES.md`;

/** Check the installed manual, its source and the tracker guide along with every tracked skill. */
function procedures(root = ROOT) {
  const read = [];
  const documents = [];
  for (const dir of trackedSkillDirs(root, SKILLS)) {
    const name = `${SKILLS}/${dir}/SKILL.md`;
    documents.push({ name, text: readFileSync(join(root, name), "utf8") });
    read.push(dir);
  }
  for (const name of [ISSUES_REFERENCE, INSTALLED_LOOP, LOOP_REFERENCE]) {
    documents.push({ name, text: readFileSync(join(root, name), "utf8") });
  }
  return { read, documents };
}

const emptyRoot = (t) => {
  const root = mkdtempSync(join(tmpdir(), "mw-harness-call-forms-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test("the walk reads every tracked skill and LOOP.md, and a document without a member spelling contributes nothing", () => {
  const { read, documents } = procedures();
  // An independent count of the same population: apm deploys one directory
  // per skill source, and both are committed.
  assert.deepEqual(read, trackedSkillDirs(ROOT, ".claude/skills"));
  assert.ok(read.length > 0, "no tracked skill was found");
  assert.ok(read.includes("next") && read.includes("unit"), read.join(","));
  assert.equal(documents.length, read.length + 3);
  const rootManual = spawnSync("git", ["ls-files", "--", "LOOP.md"], {
    cwd: ROOT,
    encoding: "utf8",
    env: GIT_ENV,
  });
  assert.equal(rootManual.status, 0, rootManual.stderr);
  assert.equal(rootManual.stdout, "", "Keep the manual inside its skill");
  assert.equal(documents.at(-2).name, INSTALLED_LOOP);
  assert.equal(documents.at(-1).name, LOOP_REFERENCE);
  const silent = { name: "silent.md", text: "---\nname: silent\n---\n\nRun `pnpm check`.\n" };
  assert.deepEqual(spellings(silent.text), { files: [], bins: [], bare: [] });
  assert.deepEqual(problems([silent]), []);
});

test("the walk reads what git tracks: a stray file, an empty directory and an untracked skill or view on one machine are not its population", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mw-harness-call-forms-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args) => {
    const run = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  };
  put("harness/.apm/skills/kept/SKILL.md", "---\nname: kept\n---\n\nRun `pnpm check`.\n");
  put(".claude/skills/kept/SKILL.md", "---\nname: kept\n---\n");
  put(ISSUES_REFERENCE, "# Issues\n");
  put(INSTALLED_LOOP, "# Loop\n");
  put(LOOP_REFERENCE, "Run `mw-watch-pr 1`.\n");
  git("init", "--quiet");
  git("add", "--", "harness", ".claude", ".agents");
  // What one machine holds and the index does not.
  put("harness/.apm/skills/.DS_Store", "");
  mkdirSync(join(root, "harness", ".apm", "skills", "zz-empty"));
  put("harness/.apm/skills/zz-mine/SKILL.md", "---\nname: zz-mine\n---\n\n`mw-watch-pr 1`\n");
  put(".claude/skills/.DS_Store", "");
  put(".claude/skills/zz-personal/SKILL.md", "---\nname: zz-personal\n---\n");
  const { read, documents } = procedures(root);
  assert.deepEqual(read, ["kept"]);
  assert.deepEqual(
    documents.map(({ name }) => name),
    ["harness/.apm/skills/kept/SKILL.md", ISSUES_REFERENCE, INSTALLED_LOOP, LOOP_REFERENCE],
  );
  assert.deepEqual(problems(documents), [
    `${LOOP_REFERENCE}: names mw-watch-pr without pnpm exec directly before it`,
  ]);
  assert.deepEqual(trackedSkillDirs(root, ".claude/skills"), ["kept"]);
  // A tracked skill deleted in the working tree is not read either.
  put("harness/.apm/skills/gone/SKILL.md", "---\nname: gone\n---\n");
  git("add", "--", "harness/.apm/skills/gone/SKILL.md");
  assert.deepEqual(procedures(root).read, ["gone", "kept"]);
  rmSync(join(root, "harness", ".apm", "skills", "gone"), { recursive: true });
  assert.deepEqual(procedures(root).read, ["kept"]);
});

test("a root git cannot answer for fails the walk by name, never as an empty population", (t) => {
  const root = emptyRoot(t);
  writeFileSync(join(root, "LOOP.md"), "# Loop\n");
  assert.throws(() => procedures(root), /git ls-files in .*mw-harness-call-forms-root-/);
  // Nor does a checkout above the root lend it a population.
  const nested = join(root, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "LOOP.md"), "# Loop\n");
  const init = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8", env: GIT_ENV });
  assert.equal(init.status, 0, init.stderr);
  assert.throws(() => procedures(nested), /git ls-files in /);
});

test("spellings come from code spans and fenced blocks only, and a placeholder is not a spelling", () => {
  const text = [
    "---",
    "name: pnpm exec mw-front-matter",
    "---",
    "",
    "Prose: pnpm exec mw-in-prose and node packages/harness/src/in-prose.mjs.",
    "Span `REPO=<o>/<r> node packages/harness/src/watch-pr.mjs <n>` and `pnpm exec mw-watch-pr <n>`.",
    "Placeholders `pnpm exec mw-<name>` and `node packages/harness/src/<name>.mjs`.",
    "Another read: `git show origin/main:packages/harness/src/sync-main-checkout.mjs`.",
    "",
    "```sh",
    "node packages/harness/src/review-prepare.ts",
    "pnpm exec mw-unit-activity github:10:100:1",
    "```",
    "",
  ].join("\n");
  assert.deepEqual(spellings(text), {
    files: ["review-prepare.ts", "watch-pr.mjs"],
    bins: ["mw-unit-activity", "mw-watch-pr"],
    bare: [],
  });
  assert.deepEqual(
    spellings("`mw-watch-pr 1`, `pnpm -s exec mw-new-adr`, `feature/mw-example`, `mw-<n>-<slug>`")
      .bare,
    ["mw-new-adr", "mw-watch-pr"],
  );
  // The path into pnpm's bin directory is a spelling; any other path segment is not.
  assert.deepEqual(
    spellings(
      "`./node_modules/.bin/mw-watch-pr 1`, `node_modules/.bin/mw-new-adr`, `apps/web/node_modules/.bin/mw-next`, `node_modules/.bin/mw-<name>`, `specs/mw-watch-pr`, `node_modules/mw-unit-activity`, `my-node_modules/.bin/mw-retitle`",
    ).bare,
    ["mw-new-adr", "mw-next", "mw-watch-pr"],
  );
});

test("a path that is no bin target, a bin the manifest lacks, and a bin form without its path form are each red by name", () => {
  const doc = (text) => [{ name: "planted.md", text }];
  assert.deepEqual(problems(doc("`node packages/harness/src/no-such.mjs`")), [
    "planted.md: packages/harness/src/no-such.mjs is no bin target of the manifest",
  ]);
  // A module of the package that is not a bin has no `main` to reach.
  assert.ok(existsSync(join(ROOT, "packages", "harness", "src", "repo-root.mjs")));
  assert.deepEqual(problems(doc("`node packages/harness/src/repo-root.mjs`")), [
    "planted.md: packages/harness/src/repo-root.mjs is no bin target of the manifest",
  ]);
  assert.deepEqual(problems(doc("`pnpm exec mw-no-such`")), [
    "planted.md: mw-no-such is no bin of the manifest",
  ]);
  assert.deepEqual(problems(doc("`pnpm exec mw-unit-activity <key>`")), [
    "planted.md: spells pnpm exec mw-unit-activity without the path form of that member",
  ]);
  assert.deepEqual(problems(doc("`node packages/harness/src/watch-pr.mjs` or `mw-watch-pr 1`")), [
    "planted.md: names mw-watch-pr without pnpm exec directly before it",
  ]);
  assert.deepEqual(problems(doc("Branch `feature/mw-watch-pr` and `mw-not-a-bin`.")), []);
  // A bin named by its path into `node_modules/.bin/` is the same form: at
  // this root that shim does not exist.
  assert.deepEqual(problems(doc("`./node_modules/.bin/mw-watch-pr 1`")), [
    "planted.md: names mw-watch-pr without pnpm exec directly before it",
  ]);
  assert.deepEqual(problems(doc("`node_modules/.bin/mw-watch-pr`")), [
    "planted.md: names mw-watch-pr without pnpm exec directly before it",
  ]);
  assert.deepEqual(problems(doc("`pnpm exec node_modules/.bin/mw-watch-pr`")), [
    "planted.md: names mw-watch-pr without pnpm exec directly before it",
  ]);
  assert.deepEqual(problems(doc("`node_modules/.bin/mw-not-a-bin`")), []);
  assert.deepEqual(
    problems(doc("`node packages/harness/src/watch-pr.mjs` or `pnpm exec mw-watch-pr`")),
    [],
  );
  // The path form of ANOTHER member does not cover it.
  assert.deepEqual(
    problems(doc("`pnpm exec mw-unit-activity` or `node packages/harness/src/watch-pr.mjs`")),
    ["planted.md: spells pnpm exec mw-unit-activity without the path form of that member"],
  );
  assert.deepEqual(
    problems(doc("`node packages/harness/src/unit-activity.mjs` or `pnpm exec mw-unit-activity`")),
    [],
  );
});

test("this tree's procedures: every spelling names a member and the bin form never stands alone", () => {
  const { documents } = procedures();
  assert.deepEqual(problems(documents), []);
});

test("every bin-form spelling, run through pnpm exec in a tree that installed the package, reaches the same main", (t) => {
  const { documents } = procedures();
  const bins = [...new Set(documents.flatMap(({ text }) => spellings(text).bins))].sort();
  assert.ok(bins.length > 0, "no bin-form spelling was found");
  const tree = shimTree();
  t.after(() => rmSync(tree.root, { recursive: true, force: true }));
  const root = emptyRoot(t);
  // A consumer's shape: its own manifest, the package under node_modules/, and
  // the bin where pnpm looks a command up. No workspace file sits above it.
  writeFileSync(
    join(tree.root, "package.json"),
    `${JSON.stringify({ name: "call-forms-consumer", version: "0.0.0", private: true })}\n`,
  );
  mkdirSync(join(tree.root, "node_modules", ".bin"));
  // Every link is laid before the first run: pnpm exec may link the installed
  // package's other bins itself, and a link laid after that run meets EEXIST.
  for (const name of bins) {
    assert.notEqual(manifest.bin[name], undefined, `${name} is no bin of the manifest`);
    symlinkSync(tree.bins[name], join(tree.root, "node_modules", ".bin", name));
  }
  for (const name of bins) {
    const run = spawnSync("pnpm", ["exec", name], {
      cwd: tree.root,
      encoding: "utf8",
      input: "",
      timeout: CHILD_TIMEOUT_MS,
      env: { ...process.env, MW_REPO_ROOT: root },
    });
    assert.equal(run.error, undefined, `pnpm exec ${name}: ${run.error?.message}`);
    assert.doesNotMatch(run.stderr, /not found/i, `pnpm did not resolve ${name}`);
    judge(`pnpm exec ${name}`, run, EXPECTED[name]);
  }
});

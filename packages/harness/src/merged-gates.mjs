#!/usr/bin/env node
// The gate two in-flight branches will face TOGETHER, run before either merges.
//
// It stands the merged commit up as a throwaway tree with the helpers below
// rather than four git commands typed by hand: the temp-path canonicalization,
// the refusal to prune a shared checkout and the signal-time teardown net each
// came from a failure, and a hand-typed probe would repeat all three.
//
// The merged tree gets a real install of its own dependencies, from its own
// lockfile, inside itself — see `prepare` for the two measurements that
// retired a symlinked `node_modules`.
//
// The distinction the whole tool exists to hold: A TEXT CONFLICT IS NOT A RED
// GATE. `git merge-tree` reports the first and is silent about the second, so
// its silence is evidence about the text and about nothing else — two branches
// can edit different lines and still ship two opposite requirements over one
// list. That is why the conflict exit code here is its OWN number: a caller
// that folds it into the gate's red learns "resolve the conflict" from a
// message that says "the gate failed", and a caller that folds it into green
// learns nothing at all. The same line separates a gate that ran red from a
// gate that never ran: dependencies pnpm refused to prepare, a binary that did
// not start, a gate that a signal ended, a run that somebody interrupted, a ref
// that did not resolve — each is exit 2, "nothing was judged", and never the
// counterpart's red.
//
// And every counterpart is measured before the tool answers. A conflict or a
// not-run on one counterpart is that counterpart's row, not the end of the run:
// stopping there would drop the green rows already measured and leave the red
// of a counterpart further down the list unseen. The exit code is the heaviest
// row — red 1, then not-run 2, then conflict 3, then green 0 — and a conflict's
// row names the next step, so a reader of exit 3 learns what to do from the
// report itself.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Exit codes. Distinct by design — see the header. */
export const EXIT = Object.freeze({ green: 0, gateFailed: 1, precondition: 2, conflict: 3 });

/**
 * How the merged tree's dependencies are prepared — the exact pnpm arguments,
 * printed into the report word for word so a reader of a PR body can see which
 * refusals were delegated to pnpm on that run.
 */
export const PREPARE = Object.freeze([
  "install",
  "--frozen-lockfile",
  "--offline",
  "--ignore-scripts",
]);

/**
 * The next step when pnpm refuses. Offline, a version that pnpm's policy would
 * refuse can read as missing metadata, so the online install is what decides.
 * Installing either branch's lockfile is not that install: see `prepare`.
 */
const PREPARE_REMEDY =
  "read pnpm's error above. A lockfile out of step with its manifests is fixed in the lockfile. Metadata or a package missing offline (ERR_PNPM_NO_OFFLINE_*), or a version refused offline, is settled by installing this merged tree once online: `git worktree add --detach <dir> <the merged commit above>`, then in <dir> `pnpm install --frozen-lockfile --ignore-scripts`, then `git worktree remove <dir>` and rerun. A version that the online install refuses too is fixed in the lockfile. A successful install covers this merged lockfile only: repeat it when either branch changes the lockfile";

/** How much of pnpm's output a refusal carries into stderr. */
export const PREPARE_TAIL_LINES = 40;

/** A precondition failure: exit 2, not 1 — the tree was never judged. */
export class PreconditionError extends Error {
  constructor(message, remedy) {
    super(message);
    this.remedy = remedy;
  }
}

/**
 * A text conflict: no tree was built, so no gate was judged.
 *
 * Separate from `PreconditionError` because the remedy is the counterpart's,
 * not this checkout's — nothing about the invoking worktree is wrong.
 */
export class ConflictError extends Error {
  constructor(ours, theirs, detail) {
    super(`${ours} and ${theirs} conflict in the text — no tree was built, so nothing was judged`);
    this.detail = detail;
  }
}

const git = (root, args) =>
  spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });

/** Resolve a caller-supplied ref through local git only. */
function resolveRef(root, ref) {
  const sha = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).stdout.trim();
  return sha.length > 0 ? sha : null;
}

/**
 * Materialize one commit as a detached worktree outside the repository.
 *
 * The path is CANONICALIZED, and that is load-bearing rather than tidy. A
 * script that guards its CLI branch by comparing `process.argv[1]` with
 * `fileURLToPath(import.meta.url)`, as some gates under `scripts/` do, skips that
 * branch when the two spell the same file differently, and a gate that never ran
 * exits 0. On macOS the system temp directory is reached through a symlink, so
 * handing over the uncanonical path turns a red tree green. Measured, not
 * theorized: the first fixture run this way reported gates passing on a tree
 * carrying a planted violation.
 *
 * `treesRoot` is named by the caller for the same reason `invokingRoot` is: the
 * ambient answer (`tmpdir()`) is right in production and wrong under test, and a
 * caller that owns the directory can audit exactly what it created. It has no
 * default, so no call site can reach the shared namespace by omission.
 */
export function materialize(invokingRoot, sha, treesRoot) {
  const path = realpathSync(mkdtempSync(join(treesRoot, "mw-merged-gates-")));
  const created = git(invokingRoot, ["worktree", "add", "--detach", "--quiet", path, sha]);
  if (created.status !== 0) {
    // The directory exists before the ref does, so a refused add would leave an
    // empty tree behind that no teardown path knows about.
    rmSync(path, { recursive: true, force: true });
    throw new PreconditionError(
      `git worktree add failed for ${sha}: ${(created.stderr || "").trim()}`,
      "check that the ref resolves in this checkout",
    );
  }
  return path;
}

/**
 * Remove a materialized tree. Returns whether the tree and its registration
 * are gone. A signal can stop git halfway, and git refuses to go on once the
 * tree's `.git` file is deleted, so the rest of the directory is deleted here
 * and git is asked again for the registration.
 *
 * No `git worktree prune` here. Prune is repo-wide, and the invoking worktree
 * is shared: on a machine running several agents it would drop a SIBLING's
 * registration. `remove --force` already drops this one.
 */
export function dematerialize(invokingRoot, path) {
  const remove = () => git(invokingRoot, ["worktree", "remove", "--force", path]).status === 0;
  if (remove()) return true;
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    return false;
  }
  return remove();
}

/** Trees materialized right now, torn down by the process-wide safety net. */
const LIVE = new Map();

/** The runs in progress, and the first signal that arrived during them. */
const RUNS = { active: 0, signal: null };

let netInstalled = false;

/**
 * Install the process-wide teardown once, however many runs a process makes.
 * A signal during a run is only noted: the run stops at its next `checkpoint`,
 * removes its tree and still reports what it measured.
 */
export function installSafetyNet() {
  if (netInstalled) return;
  netInstalled = true;
  const cleanup = () => {
    for (const [path, invokingRoot] of LIVE) dematerialize(invokingRoot, path);
    LIVE.clear();
  };
  process.on("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (RUNS.active > 0) {
        RUNS.signal ??= signal;
        return;
      }
      cleanup();
      process.exit(2);
    });
  }
}

/** Give Node one turn: the steps are synchronous, and a waiting signal is delivered only between them. */
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** The precondition a noted signal leaves unmet, or null when none arrived. */
const interruption = () =>
  RUNS.signal === null
    ? null
    : new PreconditionError(
        `interrupted by ${RUNS.signal}, so nothing was judged`,
        "run the tool again to measure this counterpart",
      );

/** Stop here when the run was interrupted. */
async function checkpoint() {
  await turn();
  const interrupted = interruption();
  if (interrupted) throw interrupted;
}

/**
 * Variables that must never reach a gate: they change what its exit code means.
 *
 * `NODE_TEST_CONTEXT` is set by node's own test runner in the children it
 * spawns. A `node --test` that inherits it switches to the child reporter and
 * **exits 0 while its tests fail** — measured, and it turned a fixture run
 * green on a tree carrying a planted violation. Anything that runs gates from
 * inside a test process inherits it by default.
 */
export const SCRUBBED_GATE_ENV = Object.freeze(["NODE_TEST_CONTEXT"]);

/** The environment a gate runs in: inherited, minus what would distort its verdict. */
export function gateEnv(base) {
  const env = { ...base, FORCE_COLOR: "0" };
  for (const name of SCRUBBED_GATE_ENV) delete env[name];
  return env;
}

/**
 * The repository the caller is standing in — cwd's toplevel, not this file's.
 *
 * The arguments are two refs, and a ref means nothing except relative to the
 * repository the caller named by standing in it; resolving them against the
 * script's home would judge a different repository than the one the operator
 * is looking at.
 */
export function invokingRootFrom(cwd) {
  const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (toplevel.status !== 0) {
    throw new PreconditionError(`${cwd} is not inside a git worktree`, USAGE);
  }
  return toplevel.stdout.trim();
}

/**
 * The exit code one thrown error earns, and so the row a counterpart is filed
 * under: the CLI and the per-counterpart loop share this one mapping.
 */
export function exitFor(error) {
  if (error instanceof ConflictError) return EXIT.conflict;
  if (error instanceof PreconditionError) return EXIT.precondition;
  return null;
}

const USAGE = `merged-gates — run one gate on the tree two branches would produce.

  mw-merged-gates <ours> '<gate command>' '<theirs> [<theirs> …]'

Refs resolve through local git only; nothing is discovered over the network.
A counterpart is the branch of a unit in flight, never an update pull request's
(\`renovate/*\`): its gates would run the updated dependency's code here
(ADR-0209).
The merged tree's dependencies are installed inside it from its own lockfile
(\`pnpm ${PREPARE.join(" ")}\`), so a gate may be a pnpm
package script or a turbo run; a gate that needs built workspace packages names
turbo (\`pnpm exec turbo run typecheck --filter=<pkg>\`), which builds them in
the tree. The gate command is split on whitespace, so it carries no quoted
argument; a quote in it is refused rather than torn in two. It runs without a
shell, so an operator (\`&&\`, \`||\`, \`|\`, \`;\`, \`>\`) is refused too: run the
tool once for each gate, or name a package.json script that joins them and is
committed on one of the two branches.
Every counterpart is measured before the tool answers: a conflict or a gate
that never ran is that counterpart's row, and the counterparts after it still
run. The report goes to stdout and ends in a summary line; the exit code is its
heaviest row. Exit 1 = the gate failed on at least one merged tree; else 2 = a
gate was not judged on at least one (dependencies pnpm could not prepare in the
merged tree, a gate binary that never started, a gate that a signal ended, a
run interrupted by SIGINT, SIGTERM or SIGHUP, a counterpart ref that does not
resolve here — nothing measured is never green), and also usage or an \`ours\`
that does not resolve, which end the run on stderr before anything is measured;
else 3 = at least one counterpart conflicts in the text, and its row names the
next step (once it lands, rebase onto origin/main and run the same gate here);
else 0 = the gate is green on every merged tree.`;

/** Split a whitespace-joined argument back apart. Refs and argv words carry none. */
const words = (value) => (value ?? "").split(/\s+/).filter(Boolean);

/**
 * A shell operator where a shell would read one: at either end of a word, after
 * a file descriptor, or doubled anywhere. One inside a word is an argument
 * (`--test-name-pattern=A|B`), and refusing it would refuse a gate that runs.
 */
const SHELL_OPERATOR = /(?:^|\s)(?:[&|;]|\d*[<>])|[&|;<>](?:\s|$)|&&|\|\|/;

function gateCommand(gate) {
  if (/["']/.test(gate ?? "")) {
    throw new PreconditionError(
      "the gate command is split on whitespace, so a quoted argument would be torn in two — quotes are refused rather than mangled",
      USAGE,
    );
  }
  if (SHELL_OPERATOR.test(gate ?? "")) {
    throw new PreconditionError(
      "the gate command runs without a shell, so a shell operator would reach it as an argument and whatever follows would never run — run the tool once for each gate, or name a package.json script that joins them and is committed on one of the two branches",
      USAGE,
    );
  }
  const command = words(gate);
  if (command.length === 0) throw new PreconditionError("no gate command given", USAGE);
  return command;
}

export function parseArgs(argv) {
  const [ours, gate, theirs] = argv;
  if (typeof ours !== "string" || ours.trim() === "") {
    throw new PreconditionError("no `ours` ref given", USAGE);
  }
  // The split is on whitespace, so a quoted argument would be torn in
  // two and the tool would run a DIFFERENT gate than the one named while
  // reporting the name it was given. Refusing is the only answer that does not
  // put a fabricated exit code into a PR body.
  const command = gateCommand(gate);
  const counterparts = words(theirs);
  // The empty case is the one a caller reaches by accident — a population that
  // came back empty because nobody looked. Refusing is the only answer that
  // does not read as "measured, and clean".
  if (counterparts.length === 0) {
    throw new PreconditionError(
      "no counterpart refs given — nothing was measured, which is not the same as green",
      USAGE,
    );
  }
  return { ours: ours.trim(), command, counterparts };
}

/**
 * The commit two refs would produce, or a `ConflictError`.
 *
 * `--write-tree` still prints a tree on a conflicted merge, so the exit status
 * is the only thing that tells the two outcomes apart; reading stdout for
 * emptiness would call every conflict a clean merge.
 */
export function mergedCommit(invokingRoot, ours, theirs) {
  const merged = git(invokingRoot, ["merge-tree", "--write-tree", ours, theirs]);
  if (merged.status === 1) {
    // Exit 1 is not the conflict's alone: a ref that does not resolve here
    // earns it too. What separates them is the TREE — a conflicted merge still
    // prints one, and a merge that never started prints nothing. Reading the
    // status by itself files "that branch does not exist" as "resolve the text
    // first", which sends the operator to a conflict there is no way to find.
    const printed = merged.stdout.trim();
    if (printed === "") {
      throw new PreconditionError(
        `git merge-tree could not merge ${ours} and ${theirs} — no tree was printed: ${(merged.stderr || "").trim()}`,
        "fetch the counterpart's branch, or name a ref that resolves in this checkout",
      );
    }
    throw new ConflictError(ours, theirs, printed);
  }
  if (merged.status !== 0) {
    throw new PreconditionError(
      `git merge-tree failed for ${ours} and ${theirs}: ${(merged.stderr || "").trim()}`,
      "fetch the counterpart's branch, or name a ref that resolves in this checkout",
    );
  }
  const tree = merged.stdout.trim().split("\n")[0];
  // `-p ours -p theirs` and no signing flag: this commit is a scaffold for a
  // worktree, never something that reaches a branch.
  const built = git(invokingRoot, [
    "commit-tree",
    tree,
    "-p",
    ours,
    "-p",
    theirs,
    "-m",
    `merged-gates probe: ${ours} + ${theirs}`,
  ]);
  if (built.status !== 0) {
    throw new PreconditionError(
      `git commit-tree failed for ${tree}: ${(built.stderr || "").trim()}`,
      "check that the refs resolve in this checkout",
    );
  }
  return built.stdout.trim();
}

/** The last `count` lines of a block of output, indented as a quotation. */
const quotedTail = (text, count) =>
  text
    .trim()
    .split("\n")
    .slice(-count)
    .map((line) => `    | ${line}`)
    .join("\n");

/**
 * Install the merged tree's dependencies inside it, from its own lockfile.
 *
 * A REAL install, not a symlink to the invoking worktree's `node_modules`, for
 * two measured reasons. First, pnpm refuses to run a package script whose
 * `node_modules` is a symbolic link (`ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`), so
 * every `pnpm --filter <pkg> <script>` gate died before the gate started — and
 * was reported as the counterpart's red. Before refusing, pnpm walked its
 * install step THROUGH the link: the lender's `.modules.yaml` was rewritten,
 * and the repository's `prepare` (`lefthook install`) ran from inside the
 * merged tree against the shared git common dir. Second, the root
 * `node_modules` alone resolves nothing per package: pnpm's isolated layout
 * hands each package its externals as `<pkg>/node_modules/x →
 * ../../../node_modules/.pnpm/…` and its workspace siblings as
 * `<pkg>/node_modules/@scope/y → ../../../y`, so a gate run on the borrowed root
 * saw 1018 unresolved imports in one package — and what DID resolve was the
 * invoking checkout's source, never the counterpart's.
 *
 * Every flag delegates a refusal to pnpm instead of re-implementing it here.
 * `--frozen-lockfile`: a lockfile that disagrees with the manifests is pnpm's
 * own non-zero exit, never a silent re-resolution. `--offline`: a package the
 * store has never seen is the same, and the tool stays off the network. A store
 * that holds every package is not always enough: pnpm checks each lockfile it
 * has not verified against its release-age policy, and for a package whose
 * registry entry changed within the last day it needs the versions' publish
 * times, which an online install does not always leave in the cache. When both
 * branches moved the lockfile, the merged one is text nobody has verified,
 * whichever branch was installed before.
 * `--ignore-scripts`: the root `prepare` and every dependency's build script
 * stay out of the tree's surroundings. The lockfile is the merged tree's OWN,
 * so there is no second lockfile to compare against — a counterpart that moved
 * the lockfile is judged from its moved lockfile, which is the only one the
 * question is about.
 *
 * Returns `{ prepared, note }`, exactly one set. Throws `PreconditionError`
 * when pnpm refused or never started: nothing ran, so nothing was judged, and
 * the exit code says so rather than filing it as the counterpart's red.
 */
function prepare(treeRoot) {
  if (!existsSync(join(treeRoot, "pnpm-lock.yaml"))) {
    return { prepared: null, note: "no pnpm-lock.yaml in the merged tree — nothing prepared" };
  }
  const started = performance.now();
  const result = spawnSync("pnpm", PREPARE, {
    cwd: treeRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: gateEnv(process.env),
  });
  if (result.error) {
    throw new PreconditionError(
      `pnpm never started (${result.error.code ?? result.error.message}) — the merged tree's dependencies were not prepared, so nothing was judged`,
      "put the pinned pnpm on PATH (`mise install`)",
    );
  }
  if (result.status !== 0) {
    const status = result.status ?? `signal ${result.signal}`;
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    throw new PreconditionError(
      `pnpm ${PREPARE.join(" ")} exited ${status} in the merged tree — the dependencies could not be prepared, so nothing was judged:\n${quotedTail(output, PREPARE_TAIL_LINES)}`,
      PREPARE_REMEDY,
    );
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  return { prepared: `pnpm ${PREPARE.join(" ")} (${seconds}s)`, note: null };
}

/** Run the gate inside one merged tree; returns `{ ok, output }`. */
function runGate(command, treeRoot) {
  const [binary, ...args] = command;
  const result = spawnSync(binary === "node" ? process.execPath : binary, args, {
    cwd: treeRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: gateEnv(process.env),
  });
  // A binary that could not be started reports on `error` and leaves `status`
  // null, which is not 0 and therefore reads as the gate's own red. The same
  // distinction the conflict code exists for applies here: nothing ran, so
  // nothing was judged, and an unread `error` files the operator's typo as a
  // finding against the counterpart branch.
  if (result.error) {
    throw new PreconditionError(
      `the gate never started: ${binary} (${result.error.code ?? result.error.message})`,
      "check that the gate command's first word is a binary on PATH (a workspace binary is named through `pnpm exec`)",
    );
  }
  if (result.signal !== null) {
    throw new PreconditionError(
      `the gate was ended by ${result.signal} before it could answer, so nothing was judged`,
      "find what sent the signal (a memory limit, a time limit, another process), then run the tool again",
    );
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, output };
}

/** What one counterpart's row says about its gate. `ok` keeps meaning "ran, green". */
export const OUTCOME = Object.freeze({
  ok: "ok",
  fail: "fail",
  conflict: "conflict",
  notRun: "not-run",
});

/**
 * The exit code a whole report earns: its heaviest row. A red outranks a gate
 * that never ran, because a red is a finding and a not-run is only silence; a
 * not-run outranks a conflict, because the conflict's remedy is already known
 * (wait for the counterpart, then rebase) while a not-run asks this checkout to
 * repair something before anything can be judged.
 */
export function exitForOutcomes(outcomes) {
  if (outcomes.includes(OUTCOME.fail)) return EXIT.gateFailed;
  if (outcomes.includes(OUTCOME.notRun)) return EXIT.precondition;
  if (outcomes.includes(OUTCOME.conflict)) return EXIT.conflict;
  return EXIT.green;
}

/** The lines git printed about the conflict itself, never the tree OID or stage rows. */
const conflictLines = (detail) => {
  const lines = (detail ?? "").split("\n").filter((line) => line.startsWith("CONFLICT"));
  return lines.length > 0 ? lines : (detail ?? "").trim().split("\n").slice(1);
};

/**
 * One counterpart, measured. A conflict or an unmet precondition becomes that
 * counterpart's row and the caller moves on to the next one; any other error
 * is the tool's own defect and escapes, so it is never filed as "not run".
 *
 * A signal that arrived before the gate answered makes the row "interrupted",
 * whatever the step returned: Ctrl-C reaches the install and the gate too, and
 * the way each of them ends says nothing about the counterpart.
 */
async function probeOne({ invokingRoot, oursSha, theirs, command, treesRoot }) {
  let theirsSha = null;
  let commit = null;
  try {
    await checkpoint();
    theirsSha = resolveRef(invokingRoot, theirs);
    if (!theirsSha) {
      throw new PreconditionError(
        `git cannot resolve \`${theirs}\` to a commit`,
        "fetch the counterpart's branch, or name a ref that resolves in this checkout",
      );
    }
    commit = mergedCommit(invokingRoot, oursSha, theirsSha);
    const treeRoot = materialize(invokingRoot, commit, treesRoot);
    LIVE.set(treeRoot, invokingRoot);
    try {
      const { prepared, note } = prepare(treeRoot);
      await checkpoint();
      const { ok, output } = runGate(command, treeRoot);
      await checkpoint();
      const outcome = ok ? OUTCOME.ok : OUTCOME.fail;
      return { theirs, theirsSha, commit, outcome, ok, output, prepared, note };
    } finally {
      // A removal that did not finish stays on the map and is repeated at exit.
      if (dematerialize(invokingRoot, treeRoot)) LIVE.delete(treeRoot);
    }
  } catch (thrown) {
    if (exitFor(thrown) === null) throw thrown;
    await turn();
    const error = interruption() ?? thrown;
    const code = exitFor(error);
    const outcome = code === EXIT.conflict ? OUTCOME.conflict : OUTCOME.notRun;
    const probe = { theirs, theirsSha, commit, outcome, ok: false, prepared: null, note: null };
    probe.reason = error.message;
    if (outcome === OUTCOME.conflict) probe.conflicts = conflictLines(error.detail);
    else probe.remedy = error.remedy;
    return probe;
  }
}

/** The rows one probe adds to the report. */
function rowsFor(probe, command) {
  const gate = command.join(" ");
  const sha = probe.theirsSha ? ` (${probe.theirsSha.slice(0, 9)})` : "";
  const merged = probe.commit ? `merged ${probe.commit.slice(0, 9)}` : "no merged tree";
  const rows = ["", `## ${probe.theirs}${sha} — ${merged}`];
  switch (probe.outcome) {
    case OUTCOME.conflict:
      rows.push(`  CONFLICT ${gate} — not run: the text conflicts, so no tree was built`);
      rows.push(...probe.conflicts.map((line) => `    | ${line}`));
      rows.push(
        `  next: once ${probe.theirs} lands, rebase this branch onto origin/main and run the same gate in this worktree: ${gate}`,
      );
      return rows;
    case OUTCOME.notRun:
      rows.push(`  NOT RUN ${gate} — ${probe.reason}`);
      rows.push(`  fix: ${probe.remedy}`);
      return rows;
    default:
      rows.push(`  ${probe.ok ? "ok" : "FAIL"} ${gate}`);
      if (probe.prepared) rows.push(`  prepared: ${probe.prepared}`);
      if (probe.note) rows.push(`  note: ${probe.note}`);
      if (!probe.ok) rows.push(probe.output.replace(/^/gm, "    | "));
      return rows;
  }
}

/**
 * Judge `ours` against EVERY counterpart, then answer once. Returns the exit
 * code and the report.
 *
 * A conflict or a not-run on one counterpart is that counterpart's row, never
 * the end of the run: the counterparts after it are still measured, and the
 * ones before it keep their rows. The exit code is the heaviest row
 * (`exitForOutcomes`). Only an unresolvable `ours` ends the run early, because
 * then no counterpart can be measured at all.
 *
 * A signal ends the run early, but not without its report: the counterpart
 * being measured and the ones after it are "not run", and the rows before it
 * stay. A signal to this process alone is seen when the running install or gate
 * ends.
 *
 * Teardown sits in a `finally` per counterpart, and the live map is the second
 * safeguard, for a removal that a signal stopped halfway. Nothing
 * is lent to the tree, so there is nothing to unlink first: `git worktree
 * remove --force` takes the installed `node_modules` (hardlinks into the store
 * and symlinks within the tree) down with the tree, and the store itself is
 * never written by the removal.
 */
export async function runPairs(options) {
  installSafetyNet();
  RUNS.active += 1;
  try {
    return await measurePairs(options);
  } finally {
    // A signal during the last removal belongs to this run, which has its answer.
    await turn();
    RUNS.active -= 1;
    if (RUNS.active === 0) RUNS.signal = null;
  }
}

async function measurePairs({ invokingRoot, ours, counterparts, command, treesRoot }) {
  const oursSha = resolveRef(invokingRoot, ours);
  if (!oursSha) throw new PreconditionError(`git cannot resolve \`${ours}\` to a commit`, USAGE);

  const lines = [
    `merged-gates — ${ours} (${oursSha.slice(0, 9)}) against ${counterparts.length} counterpart(s)`,
    `gate: ${command.join(" ")}`,
  ];
  const probes = [];
  for (const theirs of counterparts) {
    const probe = await probeOne({ invokingRoot, oursSha, theirs, command, treesRoot });
    probes.push(probe);
    lines.push(...rowsFor(probe, command));
  }

  const outcomes = probes.map((probe) => probe.outcome);
  const count = (outcome) => outcomes.filter((each) => each === outcome).length;
  const exitCode = exitForOutcomes(outcomes);
  lines.push(
    "",
    `summary: ${count(OUTCOME.ok)} ok, ${count(OUTCOME.fail)} FAIL, ${count(OUTCOME.conflict)} CONFLICT, ${count(OUTCOME.notRun)} NOT RUN — exit ${exitCode}`,
  );
  return { exitCode, report: lines.join("\n"), probes };
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const { ours, command, counterparts } = parseArgs(process.argv.slice(2));
    const { exitCode, report } = await runPairs({
      invokingRoot: invokingRootFrom(process.cwd()),
      ours,
      counterparts,
      command,
      treesRoot: tmpdir(),
    });
    console.log(report);
    process.exitCode = exitCode;
  } catch (error) {
    // Only what ends the run before any counterpart is measured reaches here:
    // a usage error, or an `ours` that does not resolve. Every counterpart's
    // own outcome is a row in the report above.
    const code = exitFor(error);
    if (code === null) throw error;
    console.error(`merged-gates: ${error.message}\n\nfix: ${error.remedy}`);
    process.exitCode = code;
  }
}

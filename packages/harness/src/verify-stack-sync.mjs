#!/usr/bin/env node
// Post-sync layer-ref verification for native stacks (docs/decisions/0150).
// `gh stack sync` reports "✓ Rebased <layer> onto <parent>" off its own
// bookkeeping, and that ✓ has been printed while the sync converged a layer's
// ref onto its parent's commit, so GitHub auto-marked the diff-empty layer PR
// merged (ADR-0150).
// This script is the replacement for believing the ✓: it MEASURES each
// adjacent pair of refs after the sync and prints readable evidence.
//
// Usage: mw-verify-stack-sync <base> <layer1> [<layer2> …]
//   Refs in bottom→top order. Pass `origin/…` refs to measure the pushed
//   remote reality (sync pushes, so the remote is what CI and GitHub judge).
//
// Per adjacent pair (parent, layer), four measurements — all local git reads,
// no network and no `gh`, so a dead connection can never excuse skipping it:
//   1. both refs resolve (a ref that does not is named as "ref missing", never
//      left as a bare nonzero exit);
//   2. parent is an ancestor of layer (`git merge-base --is-ancestor`);
//   3. head(layer) !== head(parent) — the shape ADR-0150 records: refs converged;
//   4. `git diff parent layer` is NON-empty — a layer can keep a distinct
//      commit and still have been rebased to empty content.
//
// Exit 0 only when every pair passes, printing per layer
// `ahead by <N> commit(s), diff non-empty`. Any broken pair prints the layer,
// the broken check and the recovery instructions, and exits 1. Exit 2 = usage.
// Each git read names the exit codes that are an answer. On any other one, or
// on a git that was killed or never started, the script stops there: it exits 1
// with a line that names the command, and judges nothing from it.
// This script only measures and instructs — it never cherry-picks, moves refs
// or re-runs anything itself, because recovery rewrites history and that stays
// in the driver's hands.
import { spawnSync } from "node:child_process";

const refs = process.argv.slice(2);
if (refs.length < 2) {
  console.error(
    "usage: mw-verify-stack-sync <base> <layer1> [<layer2> …] " +
      "(refs bottom→top; pass origin/… to measure the pushed remote)",
  );
  process.exit(2);
}

const say = (line) => console.log(`verify-stack-sync: ${line}`);

/** One git read; returns { status, stdout }, or ends the run when git gave none of `answers`. */
function git(answers, args) {
  const read = spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (!answers.includes(read.status)) {
    const ending =
      read.status === null
        ? (read.signal ?? read.error?.code ?? "no exit code")
        : `exit ${read.status}`;
    say(`NG: \`git ${args.join(" ")}\` gave no answer (${ending}), so nothing was judged from it`);
    process.exit(1);
  }
  return { status: read.status, stdout: read.stdout.trim() };
}

const resolve = (ref) => {
  const read = git([0, 1], ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return read.status === 0 && read.stdout !== "" ? read.stdout : null;
};

let failureCount = 0;
const broken = (layer, check) => {
  failureCount += 1;
  say(`NG: ${layer}: ${check}`);
  say(
    `recovery: find the pre-sync SHA with git reflog ${layer}, then cherry-pick the lost commits onto that layer`,
  );
  say(
    "recovery: push again with gh stack sync, run this check again, and trust the ✓ only after reading exit 0",
  );
};

const heads = refs.map((ref) => resolve(ref));
for (const [index, ref] of refs.entries()) {
  if (heads[index] === null) {
    // Named, not silent: `git merge-base --is-ancestor` spends the same exit 1
    // on a missing ref as on a real non-ancestor, and reading that as a
    // conflict sends the driver hunting one that cannot be found.
    failureCount += 1;
    say(`NG: ref '${ref}' — ref missing, not a conflict (it does not resolve in this checkout)`);
  }
}

for (let i = 1; i < refs.length; i += 1) {
  const [parent, layer] = [refs[i - 1], refs[i]];
  const parentHead = heads[i - 1];
  if (parentHead === null || heads[i] === null) continue; // already named above
  if (git([0, 1], ["merge-base", "--is-ancestor", parent, layer]).status !== 0) {
    broken(
      layer,
      `${parent} is not an ancestor (the rebase after the sync cut the layer off from its parent)`,
    );
    continue;
  }
  if (heads[i] === heads[i - 1]) {
    // The accident ADR-0150 records: the layer ref converged onto its
    // parent's commit, so the layer's content exists nowhere on the stack.
    broken(
      layer,
      `same commit as ${parent} (the refs converged, which is how a layer's content is lost)`,
    );
    continue;
  }
  // `git diff --quiet` exits 1 exactly when the trees differ — the non-empty
  // answer this check wants — and 0 on identical trees, the failure here. The
  // `--` keeps a file that has a layer's name from making the ref ambiguous.
  if (git([0, 1], ["diff", "--quiet", parent, layer, "--"]).status === 0) {
    broken(
      layer,
      `the diff against ${parent} is empty (the commits exist but were rebased to no content)`,
    );
    continue;
  }
  const count = git([0], ["rev-list", "--count", `${parent}..${layer}`]).stdout;
  say(`${layer}: ahead by ${count} commit(s), diff non-empty`);
}

if (failureCount > 0) {
  say(`${failureCount} broken layer(s) — do not trust the sync's ✓`);
  process.exit(1);
}
say(`OK: all ${refs.length - 1} layer(s) advanced past their parent`);

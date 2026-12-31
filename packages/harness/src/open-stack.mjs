#!/usr/bin/env node
// `just open-stack [--hold] <branch1> <branch2> …` — open a multi-layer series
// as a native GitHub stack (docs/decisions/0150) without costing its upper
// layers their Railway PR environments.
//
// Why not `gh stack submit --open`: submit opens each upper layer on its
// parent branch, and Railway clones a PR environment whole only for a PR
// opened on the default branch. A layer opened on its parent gets no
// environment or one missing services, while a layer opened on the default
// branch and retargeted afterwards keeps every service (ADR-0150 holds the
// measurements). A missing environment is never re-cloned — not by a push, a
// ready-for-review, a reopen or deleting it — so the PR has to be opened on
// the default branch the first time.
//
// The order this script keeps:
//   1. push every layer (one push);
//   2. open each layer as a DRAFT PR on the default branch, bottom to top — a
//      draft cannot be merged while it points at the wrong base, the review
//      workflow skips drafts, and Railway clones drafts; `--hold` labels a
//      newly opened bottom layer `do-not-merge` while it is still a draft;
//   3. wait until Railway has recorded a deployment for every layer's
//      environment — Railway deploys only after the clone finishes — unless
//      the repository has no Railway preview;
//   4. retarget each upper layer onto its parent (an `edited` event: no CI
//      re-run, and the merge-ref tree is unchanged because the parent is an
//      ancestor of the layer);
//   5. `gh stack link --open` the PRs, which forms the stack and marks every
//      layer ready (a draft layer silently blocks the stack's merge).
// A layer whose environment never appears is named, and the stack is formed
// anyway: previews are excluded from the merge decision (ADR-0007), so a slow
// Railway must not hold a unit.
//
// REST does the opening and retargeting: GraphQL's secondary rate limit was
// observed refusing PR creation while the REST quota was untouched. Re-running
// is safe: a layer that already has an open PR keeps it, and is retargeted
// only if it is not yet on its parent.
import { execFileSync } from "node:child_process";
import process from "node:process";
import { loadHarnessConfig } from "./harness-config.mjs";
import { repoRoot } from "./repo-root.mjs";

// Railway names a PR environment `<name>-pr-<n>` and records its deployments
// under the GitHub environment `<project> / <name>-pr-<n>`. GitHub keeps the
// environments of closed PRs, so the repository's own list says which names it
// uses. The group is the name without its number.
const PREVIEW_ENVIRONMENT = /^(.+ \/ .+-pr-)\d+$/;
const ENVIRONMENTS_PER_PAGE = 100;
const HOLD_LABEL = "do-not-merge";
// Probe clones were recorded 13 s to 3 min after their PRs opened; five minutes
// covers a queue of layers without letting a dead Railway stall a unit.
const WAIT_MS = Number(process.env.MW_OPEN_STACK_WAIT_MS ?? 300_000);
const POLL_MS = Number(process.env.MW_OPEN_STACK_POLL_MS ?? 5_000);

const say = (line) => console.log(`open-stack: ${line}`);
const refs = (numbers) => numbers.map((n) => `#${n}`).join(" ");

function fail(reason) {
  console.error(`open-stack: ${reason}`);
  process.exit(1);
}

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

const api = (path, fields = [], method = "GET") =>
  JSON.parse(
    run("gh", ["api", "-X", method, path, ...fields.flatMap((field) => ["-f", field])]) || "null",
  );

const args = process.argv.slice(2);
const hold = args[0] === "--hold";
const branches = hold ? args.slice(1) : args;
if (branches.length < 2 || branches.some((branch) => branch.startsWith("-"))) {
  console.error("usage: mw-open-stack [--hold] <branch1> <branch2> [<branch3> …]");
  console.error("       (layers bottom→top; the bottom layer merges into the default branch)");
  process.exit(2);
}

// `REPO`/`GH_REPO` first; with neither, the consumer's `harness.config.mjs`
// `repository` — read only then, so a run with the env set never
// opens the file; with neither of those, `gh repo view`.
let repo =
  process.env.REPO || process.env.GH_REPO || (await loadHarnessConfig(repoRoot())).repository;
let trunk;
try {
  if (!repo)
    repo = run("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
  trunk = api(`repos/${repo}`).default_branch;
} catch {
  fail("cannot resolve the repository (set REPO=<owner>/<repo>)");
}
if (!repo || !trunk) fail("the repository payload carried no name or default branch");
const owner = repo.split("/")[0];

// 1. One push for every layer, so CI sees the series once.
try {
  run("git", ["push", "--atomic", "-u", "origin", ...branches]);
} catch {
  fail("git push failed — nothing was opened");
}

// 2. Open the layers bottom to top, every one on the default branch.
const pulls = [];
const bases = [];
for (const [index, branch] of branches.entries()) {
  let existing;
  try {
    existing = api(
      `repos/${repo}/pulls?state=open&per_page=1&head=${encodeURIComponent(`${owner}:${branch}`)}`,
    );
  } catch {
    fail(`cannot list open PRs for ${branch} — layers opened so far: ${refs(pulls) || "none"}`);
  }
  if (Array.isArray(existing) && existing.length > 0) {
    say(`${branch}: keeps open PR #${existing[0].number}`);
    pulls.push(existing[0].number);
    bases.push(existing[0].base?.ref);
    continue;
  }
  // The newest commit's subject and body, the PR's starting title and body.
  const subject = run("git", ["log", "-1", "--format=%s", branch]);
  const body = run("git", ["log", "-1", "--format=%b", branch]);
  const stackedOn = index === 0 ? "" : `Stacked on #${pulls[index - 1]}.`;
  const prBody = [stackedOn, body].filter((part) => part !== "").join("\n\n");
  let number;
  try {
    const fields = [`title=${subject}`, `head=${branch}`, `base=${trunk}`, `body=${prBody}`];
    number = JSON.parse(
      run("gh", [
        "api",
        "-X",
        "POST",
        `repos/${repo}/pulls`,
        "-F",
        "draft=true",
        ...fields.flatMap((f) => ["-f", f]),
      ]),
    ).number;
  } catch {
    fail(`opening ${branch} failed — layers opened so far: ${refs(pulls) || "none"}`);
  }
  if (!Number.isInteger(number)) fail(`no PR number came back for ${branch}`);
  if (hold && index === 0) {
    try {
      api(`repos/${repo}/issues/${number}/labels`, [`labels[]=${HOLD_LABEL}`], "POST");
    } catch {
      fail(
        `could not label #${number} ${HOLD_LABEL} — it is still a draft; close it or label it by hand`,
      );
    }
  }
  say(`${branch}: opened draft #${number} on ${trunk}`);
  pulls.push(number);
  bases.push(trunk);
}

// 3. Wait for Railway to have cloned every layer's environment.
/** The repository's preview names without their number, or undefined when the list cannot be read. */
const readPreviewNames = () => {
  try {
    for (let page = 1; ; page += 1) {
      const { environments } = api(
        `repos/${repo}/environments?per_page=${ENVIRONMENTS_PER_PAGE}&page=${page}`,
      );
      const names = environments.flatMap(({ name }) => PREVIEW_ENVIRONMENT.exec(name)?.[1] ?? []);
      if (names.length > 0 || environments.length < ENVIRONMENTS_PER_PAGE)
        return [...new Set(names)];
    }
  } catch {
    return undefined; // a failed read is "not known yet", never "no previews"
  }
};
const hasDeployment = (environment) => {
  try {
    const query = `repos/${repo}/deployments?per_page=1&environment=${encodeURIComponent(environment)}`;
    const deployments = api(query);
    return Array.isArray(deployments) && deployments.length > 0;
  } catch {
    return false; // a failed read is "not yet", never "ready"
  }
};
const deadline = Date.now() + WAIT_MS;
let waiting = [...pulls];
let previewNames;
while (waiting.length > 0) {
  previewNames ??= readPreviewNames();
  if (previewNames?.length === 0) break;
  waiting = waiting.filter((pr) => !previewNames?.some((name) => hasDeployment(`${name}${pr}`)));
  if (waiting.length === 0 || Date.now() >= deadline) break;
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}
if (previewNames?.length === 0) {
  say(`${repo} has no Railway preview — stacking without a wait`);
} else if (waiting.length === 0) {
  say(`Railway cloned an environment for every layer (${refs(pulls)})`);
} else {
  say(
    `no Railway environment after ${Math.round(WAIT_MS / 1000)} s for ${refs(waiting)} — stacking anyway; ` +
      "previews do not gate the merge",
  );
}

// 4. Retarget each upper layer onto its parent — including one a failed
//    earlier run left on the default branch.
for (const [index, number] of pulls.entries()) {
  if (index === 0 || bases[index] === branches[index - 1]) continue;
  try {
    api(`repos/${repo}/pulls/${number}`, [`base=${branches[index - 1]}`], "PATCH");
  } catch {
    fail(
      `retargeting #${number} onto ${branches[index - 1]} failed — the PRs are open as drafts: ${refs(pulls)}`,
    );
  }
}

// 5. Form the stack and mark every layer ready.
try {
  run("gh", ["stack", "link", "--open", ...pulls.map(String)]);
} catch {
  fail(
    `gh stack link failed — the PRs are open as drafts on their parents: ${refs(pulls)}. ` +
      "If one has auto-merge enabled, run gh pr merge <n> --disable-auto and start this again",
  );
}
say(`stacked ${pulls.map((n) => `#${n}`).join(" ← ")} (bottom → top)`);

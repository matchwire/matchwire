#!/usr/bin/env node
// Deploy the agent skills and lifecycle hooks with `apm install`, and check
// that the committed copies are what the package deploys. The source is the
// `harness/` apm package (`harness/.apm/skills`, `harness/.apm/hooks`); the
// root `apm.yml` depends on it by local path, and apm writes every copy:
// `.claude/skills`, `.agents/skills`, `.claude/hooks/harness`,
// `.codex/hooks/harness`, the hooks in `.claude/settings.json` and
// `.codex/hooks.json`, and `apm.lock.yaml`. All of it is committed, so a
// session that never installs still has its skills and hooks (ADR-0053). A
// consumer repository runs the same command over its own `apm.yml`, whose
// dependency line pins `matchwire/matchwire/harness` to a release tag
// (ADR-0250).
//
//   mw-sync-agents            the AGENTS.md budget, then `apm install` over a
//                             tree and a lock without the files deployed
//                             before, then `apm audit --ci --no-drift`: exit 0
//                             means that the deployed files match the lock and
//                             that every skill of the root's own `.apm/` is
//                             deployed. A file that apm did not deploy, in the
//                             folder of such a skill, stops the run before it
//                             removes anything, because apm would skip the
//                             skill and still exit 0
//   mw-sync-agents --check    the AGENTS.md budget, then `apm install
//                             --frozen`, a comparison of the deployed places
//                             before and after it, the stray-file reading
//                             (a file apm deploys from a package or from the
//                             root's own `.apm/`, one under a skill the
//                             skills CLI records in `skills-lock.json`, or a
//                             tracked file that is gone from the disk, is no
//                             stray), the look for a skill of the root's own
//                             `.apm/` that the lock does not list as deployed,
//                             and `apm audit --ci --no-drift` — the
//                             drift gate of `pnpm check` (agents:check), CI
//                             and the stop hook; the audit skips its replay,
//                             whose guard watches every file under the deploy
//                             roots (nested worktrees too), because the checks
//                             before it stay red on the same breaks
//
// apm runs at the version `apm.lock.yaml` records, the one home of that pin
// (ADR-0040): `apm` on PATH when its `--version` names it, otherwise
// `uvx --offline --from apm-cli==<version> apm`. With neither, the default run
// stops naming the install, and `--check` stops red in CI but outside it runs
// the budget alone and says why on one line — `pnpm check` fetches no
// tool but the pinned SAST binary (ADR-0112, ADR-0039), and a machine without
// apm still checks everything else.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { annotate, checkInstructionBudget, withoutDeployedHooks } from "./agent-views.mjs";
import { loadHarnessConfig } from "./harness-config.mjs";
import { repoRoot } from "./repo-root.mjs";

// The repository is the caller's (the cwd, or MW_REPO_ROOT), never this file's
// parent — under `@matchwire/harness` that parent is no repository.
const root = repoRoot();
const cliArgs = process.argv.slice(2);
const isUsageError = cliArgs.length > 1 || (cliArgs.length === 1 && cliArgs[0] !== "--check");
if (isUsageError) {
  console.error("usage: mw-sync-agents [--check]");
  process.exit(2);
}
const checkMode = cliArgs[0] === "--check";
const ci = process.env.GITHUB_ACTIONS === "true";
if (!existsSync(join(root, "apm.yml"))) {
  console.error(
    `mw-sync-agents: no apm.yml under ${root} — run from the repository root, or name it in MW_REPO_ROOT`,
  );
  process.exit(1);
}
// The consumer's values, or the public defaults when there is no
// harness.config.mjs.
const { agentsMdByteBudget, agentsMdPointers } = (await loadHarnessConfig(root)).agentViews;

// --- AGENTS.md instruction budget gate (ADR-0003) ---------------------------
// Runs in BOTH modes, before apm (sync success = gate passed, same shape as
// the drift gate): the root instruction file must stay under the byte budget
// and keep its configured pointers — see checkInstructionBudget in
// agent-views.mjs.
const { errors, report } = checkInstructionBudget(readFileSync(join(root, "AGENTS.md"), "utf8"), {
  byteBudget: agentsMdByteBudget,
  pointers: agentsMdPointers,
});
process.stdout.write(`${report}\n`);
if (errors.length > 0) {
  for (const message of errors) console.error(annotate("error", message, ci));
  process.exit(1);
}

/** True when a repository-relative path from the lock stays inside the root. */
const insideRoot = (path) => {
  const relativePath = relative(root, resolve(root, path));
  return relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath);
};

const quiet = (command, args) =>
  spawnSync(command, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// --- apm, at the version the lock records ------------------------------------
// The lock is read by the real parser (ADR-0190). `yaml` is this package's own
// dependency, loaded here so the budget above runs on a tree with no install.
const APM_LOCK = "apm.lock.yaml";
const SYNC_HINT = "Run 'pnpm agents:sync' and commit the result.";
const lockPath = join(root, APM_LOCK);
const LOCAL_ROWS = ["local_deployed_files", "local_deployed_file_hashes"];
let lock;
let lockText;
let parseDocument;
/** The lock's text without its rows for the root's own files, every other byte kept. */
const withoutLocalRows = (text) => {
  const rows = parseDocument(text).contents?.items ?? [];
  const starts = rows.map(({ key }) => key.range[0]);
  const kept = rows.map(({ key }, i) =>
    LOCAL_ROWS.includes(key.value) ? "" : text.slice(starts[i], starts[i + 1]),
  );
  return text.slice(0, starts[0]) + kept.join("");
};
// The default run takes those rows out of the lock before `apm install` and
// keeps the whole lock here, in this worktree's git directory, until the
// install has ended. A run that was killed in between leaves the rows' files on
// the disk with nothing that lists them, and apm refuses to write over such a
// file. So the next run puts the lock back first, unless something has written
// the lock since: what a killed run leaves is the start of one of the two texts
// that this command writes, or the whole of it.
const savedLockPath = () => {
  const run = quiet("git", ["rev-parse", "--git-path", "mw-sync-agents.apm.lock.yaml"]);
  if (run.error !== undefined || run.status !== 0) throw new Error("git rev-parse failed");
  return resolve(root, run.stdout.trimEnd());
};
let savedLock;
try {
  const yaml = await import("yaml");
  parseDocument = yaml.parseDocument;
  lockText = readFileSync(lockPath, "utf8");
  if (!checkMode) {
    savedLock = savedLockPath();
    if (existsSync(savedLock)) {
      const saved = readFileSync(savedLock, "utf8");
      if ([saved, withoutLocalRows(saved)].some((text) => text.startsWith(lockText))) {
        writeFileSync(lockPath, saved);
        lockText = saved;
      }
      rmSync(savedLock);
    }
  }
  lock = yaml.parse(lockText);
} catch (error) {
  console.error(annotate("error", `${APM_LOCK}: ${error.message}`, ci));
  process.exit(1);
}
const apmVersion = lock?.apm_version;
if (typeof apmVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(apmVersion)) {
  console.error(
    annotate("error", `${APM_LOCK}: expected \`apm_version\` to be an exact x.y.z version`, ci),
  );
  process.exit(1);
}
// apm records what it deploys from a package in that dependency's
// `deployed_files`, and what it deploys from the root's own `.apm/` — a
// consumer's override of a package skill, or a skill of its own (ADR-0250) —
// in the lock's top-level `local_deployed_files`, dropping an overridden file
// from the package's list. Both are apm's deployed files.
const localDeployedFiles = lock.local_deployed_files;
if (
  localDeployedFiles !== undefined &&
  !(Array.isArray(localDeployedFiles) && localDeployedFiles.every((p) => typeof p === "string"))
) {
  console.error(
    annotate("error", `${APM_LOCK}: expected \`local_deployed_files\` to be a list of paths`, ci),
  );
  process.exit(1);
}
const packageFilesIn = ({ dependencies }) =>
  (dependencies ?? []).flatMap((dependency) =>
    Array.isArray(dependency?.deployed_files) ? dependency.deployed_files : [],
  );
const deployedFiles = [...packageFilesIn(lock), ...(localDeployedFiles ?? [])];

// The place where apm puts a skill for each target of `apm.yml`.
const SKILL_DIRS = { claude: ".claude/skills", codex: ".agents/skills" };
/** The places that a lock deploys skills to, by its targets or by its lists. */
const skillDirsOf = (written) => {
  const files = [...packageFilesIn(written), ...(written.local_deployed_files ?? [])];
  return Object.entries(SKILL_DIRS)
    .filter(
      ([target, dir]) =>
        written.manifest_targets?.includes(target) ||
        files.some((path) => path.startsWith(`${dir}/`)),
    )
    .map(([, dir]) => dir);
};

// The skills of the root's own `.apm/`, by the test that apm itself uses: the
// name of the deployed folder, which apm rewrites to the form that a skill's
// name must have, to the name of the source folder.
const OWN_SKILLS = ".apm/skills";
const deployedName = (name) =>
  name
    .replace(/[_ ]/g, "-")
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
const ownSources = (
  existsSync(join(root, OWN_SKILLS)) ? readdirSync(join(root, OWN_SKILLS)) : []
).filter((name) => existsSync(join(root, OWN_SKILLS, name, "SKILL.md")));
const ownSkills = new Map(ownSources.map((name) => [deployedName(name), name]));
/** The source folders that share a deployed name. apm writes them all into one, without an error. */
const sameNamed = ownSources
  .filter((name) =>
    ownSources.some((other) => other !== name && deployedName(other) === deployedName(name)),
  )
  .map((name) => `${OWN_SKILLS}/${name}`);
/** The `SKILL.md` of each own skill that a lock does not list as the root's. */
const undeployedOwnSkills = (written) =>
  skillDirsOf(written)
    .flatMap((dir) => [...ownSkills.keys()].map((name) => `${dir}/${name}/SKILL.md`))
    .filter((path) => !written.local_deployed_files?.includes(path));

/** The argv prefix that runs apm at `apmVersion`, or undefined when nothing here can. */
const findApm = () => {
  const onPath = quiet("apm", ["--version"]);
  const named = new RegExp(`(^|\\s)v?${apmVersion.replaceAll(".", "\\.")}(\\s|$)`, "m");
  if (onPath.status === 0 && named.test(onPath.stdout)) return ["apm"];
  const uvx = ["uvx", "--offline", "--from", `apm-cli==${apmVersion}`, "apm"];
  if (quiet(uvx[0], [...uvx.slice(1), "--version"]).status === 0) return uvx;
  return undefined;
};
const apm = findApm();
const installHint =
  `apm-cli ${apmVersion} (the version ${APM_LOCK} records) is not on this machine: ` +
  `install it with \`pip install --user apm-cli==${apmVersion}\`, or cache it once for uvx ` +
  `with \`uvx --from apm-cli==${apmVersion} apm --version\``;
/**
 * Run apm; true on exit 0. A `live` run shows apm's output as it goes; any
 * other keeps it, and shows it only for a red, so a green stop hook stays
 * quiet.
 */
const runApm = (args, { live = false } = {}) => {
  const run = spawnSync(apm[0], [...apm.slice(1), ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: live ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  const ok = run.error === undefined && run.status === 0;
  if (!live && !ok) process.stderr.write(`${run.stdout ?? ""}${run.stderr ?? ""}`);
  return ok;
};

// Reads each deployed file against the lock's hash of it.
const AUDIT = ["audit", "--ci", "--no-drift"];

// The places apm writes, and every file git would ship from them: tracked,
// plus untracked and not ignored (an OS's `.DS_Store` is neither).
const SKILL_AND_HOOK_DIRS = [".claude/skills", ".agents/skills", ".claude/hooks", ".codex/hooks"];
const DEPLOYED_PLACES = [
  ...SKILL_AND_HOOK_DIRS,
  ".claude/settings.json",
  ".claude/apm-hooks.json",
  ".codex/hooks.json",
  ".codex/apm-hooks.json",
  APM_LOCK,
  ".gitignore",
];
const shippable = (paths) => {
  const run = quiet("git", [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ...paths,
  ]);
  if (run.error !== undefined || run.status !== 0) {
    console.error(annotate("error", "mw-sync-agents: git ls-files failed in the repository", ci));
    process.exit(1);
  }
  return [...new Set(run.stdout.split("\0").filter((path) => path !== ""))].sort();
};
/** Path → bytes for every shippable file of the deployed places (absent files as null). */
const snapshot = () =>
  new Map(
    shippable(DEPLOYED_PLACES).map((path) => {
      try {
        return [path, readFileSync(join(root, path)).toString("base64")];
      } catch {
        return [path, null];
      }
    }),
  );

// A file git ignores inside a package directory (a `.DS_Store`) enters apm's
// content hash and its deployed list, yet never ships: a lock written over it
// is red everywhere else. Every local package apm.yml names is read for one,
// on the paths that run apm only.
const refuseIgnoredInPackages = () => {
  const localPackages = (lock.dependencies ?? [])
    .map((dependency) => dependency?.local_path)
    .filter((path) => typeof path === "string" && insideRoot(path));
  if (localPackages.length === 0) return;
  const run = quiet("git", [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
    "--",
    ...localPackages,
  ]);
  if (run.error !== undefined || run.status !== 0) {
    console.error(annotate("error", "mw-sync-agents: git ls-files failed in the repository", ci));
    process.exit(1);
  }
  const ignored = run.stdout.split("\0").filter((path) => path !== "");
  if (ignored.length > 0) {
    console.error(
      annotate(
        "error",
        `mw-sync-agents: remove the files git ignores inside the package before apm reads it: ${ignored.join(", ")}`,
        ci,
      ),
    );
    process.exit(1);
  }
};

// The skills CLI (`npx skills`) installs a skill to `.agents/skills/<name>`,
// links `.claude/skills/<name>` to it, and records the name under
// `skills-lock.json`'s `skills`; its content is that tool's to pin, not apm's.
// A name that is not one path segment stops the check: `a/b` would leave the
// subtree `.claude/skills/a/b/` of another skill out of the walk, and an empty
// name, `.` or `..` names no skill the CLI could have installed.
const SKILLS_LOCK = "skills-lock.json";
const readSkillsCliPlaces = () => {
  const path = join(root, SKILLS_LOCK);
  if (!existsSync(path)) return [];
  const refuse = (message) => {
    console.error(annotate("error", `${SKILLS_LOCK}: ${message}`, ci));
    process.exit(1);
  };
  let skills;
  try {
    skills = JSON.parse(readFileSync(path, "utf8"))?.skills;
  } catch (error) {
    refuse(error.message);
  }
  if (skills === null || typeof skills !== "object" || Array.isArray(skills))
    refuse("expected `skills` to be an object keyed by skill name");
  const names = Object.keys(skills);
  for (const name of names) {
    if (name === "" || name === "." || name === ".." || /[/\\]/.test(name))
      refuse(`the skill name ${JSON.stringify(name)} is not one path segment`);
  }
  return names.flatMap((name) => [`.claude/skills/${name}`, `.agents/skills/${name}`]);
};

// APM requires the licenses it carried into each skill even on a fresh
// checkout. Git check-ignore omits tracked files, including missing ones.
const restoreIgnoredLicenses = () => {
  for (const dependency of lock.dependencies ?? []) {
    if (
      dependency.host !== "github.com" ||
      dependency.repo_url !== "matchwire/matchwire" ||
      dependency.virtual_path !== "harness" ||
      !Array.isArray(dependency.carried_licenses)
    )
      continue;
    const paths = new Map();
    for (const path of dependency.deployed_files ?? []) {
      const skill = /^\.(agents|claude)\/skills\/([a-z0-9-]+)\/LICENSE$/.exec(path)?.[2];
      if (!skill || localDeployedFiles?.includes(path)) continue;
      const carried = dependency.carried_licenses.find(
        (entry) => entry.source === "LICENSE" && entry.path === `.apm/skills/${skill}/LICENSE`,
      );
      if (carried) paths.set(path, carried.hash);
    }
    if (paths.size === 0) continue;
    const ignored = quiet("git", ["check-ignore", "--", ...paths.keys()]);
    if (ignored.status === 1) continue;
    if (ignored.status !== 0) throw new Error(`git check-ignore failed: ${ignored.stderr}`);
    const license = readFileSync(new URL("../LICENSE", import.meta.url));
    const hash = `sha256:${createHash("sha256").update(license).digest("hex")}`;
    for (const path of ignored.stdout.trimEnd().split("\n")) {
      if (paths.get(path) !== hash || dependency.deployed_file_hashes?.[path] !== hash)
        throw new Error(`installed harness LICENSE does not match ${APM_LOCK} for ${path}`);
      let absolute = root;
      for (const part of path.split("/")) {
        absolute = join(absolute, part);
        if (lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error(`refusing a symlink at ${absolute}`);
      }
      if (!existsSync(absolute)) writeFileSync(absolute, license, { flag: "wx" });
    }
  }
};

// --- --check: frozen install, before/after, strays, audit --------------------
// The frozen install runs in the working tree, so a red check may leave apm's
// rewrite of a merged hook file behind; `pnpm agents:sync` is the repair.
if (checkMode) {
  if (apm === undefined) {
    if (ci) {
      console.error(annotate("error", `mw-sync-agents --check: ${installHint}.`, ci));
      process.exit(1);
    }
    process.stdout.write(
      `mw-sync-agents --check: skipped the apm half (apm-cli ${apmVersion} is not on this machine; CI runs it).\n`,
    );
    process.exit(0);
  }
  refuseIgnoredInPackages();
  const skillsCliPlaces = readSkillsCliPlaces();
  try {
    restoreIgnoredLicenses();
  } catch (error) {
    console.error(annotate("error", `mw-sync-agents: ${error.message}`, ci));
    process.exit(1);
  }
  const drift = [];
  const before = snapshot();
  if (!runApm(["install", "--frozen"]))
    drift.push("`apm install --frozen` failed (its output is above)");
  // --frozen refuses rather than rewrites, so a change here is a file it had
  // to create or replace: the committed copies were not what it deploys.
  const after = snapshot();
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) !== after.get(path))
      drift.push(`changed by \`apm install --frozen\`: ${path}`);
  }
  // A file under the skill and hook places that no package deploys passes
  // both --frozen and the audit, so it is read here, by the lock's own lists —
  // a package's and the root `.apm/`'s. A skill the skills CLI installed is
  // not apm's to list: its place is read from `skills-lock.json` instead. Git
  // still names a tracked file whose deletion nobody has staged; that file is
  // removed already, so only what is on the disk (a broken link too) counts.
  const listed = new Set(deployedFiles.map((path) => path.replace(/\/+$/, "")));
  const inSkillsCliPlace = (path) =>
    skillsCliPlaces.some((place) => path === place || path.startsWith(`${place}/`));
  const onDisk = (path) => lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined;
  for (const path of shippable(SKILL_AND_HOOK_DIRS)) {
    if (!listed.has(path) && !inSkillsCliPlace(path) && onDisk(path))
      drift.push(`unexpected (no package deploys it — remove it): ${path}`);
  }
  // The audit and --frozen judge a tree by the lock, so they pass a lock that
  // lost a skill together with its files.
  for (const path of undeployedOwnSkills(lock))
    drift.push(`not deployed (a skill of this repository's ${OWN_SKILLS}): ${path}`);
  for (const path of sameNamed)
    drift.push(`shares its deployed name with another folder (rename one): ${path}`);
  // Ignore changes to modification times and sizes during audit replay. Other worktrees
  // and concurrent installs can update those files. The frozen hashes, hooks, file
  // comparisons and content checks still detect changes to installed content.
  if (!runApm(AUDIT)) drift.push("`apm audit --ci --no-drift` failed (its output is above)");
  if (drift.length > 0) {
    console.error(
      annotate("error", `The deployed skills and hooks are stale or hand-edited. ${SYNC_HINT}`, ci),
    );
    for (const line of drift) console.error(`  ${line}`);
    process.exit(1);
  }
  const files = [...listed].filter((path) => {
    const absolute = join(root, path);
    return existsSync(absolute) && statSync(absolute).isFile();
  });
  process.stdout.write(`Checked ${files.length} deployed files — in sync with ${APM_LOCK}.\n`);
  process.exit(0);
}

// --- default: redeploy every listed file, then install -----------------------
// apm keeps a deployed file that was edited by hand and only warns, so every
// file the lock lists is removed first and the install writes it back. The
// merged hook files are not on that list: apm adds its entries to them beside
// any of the repository's own, and an entry edited by hand is kept as the
// repository's and its own added again, so each hook would run twice. Its
// record files are removed, and from the merged files every hook whose command
// runs a deployed script — the package's, by the lock — is taken out; the
// repository's own hooks and keys stay.
//
// The lock's rows for the root's own files go with the files. apm cleans up a
// root file that has no source any more, and in a project it does not ask
// whether a package now deploys to the same path: with the rows left in, a
// deleted override made one install record a wrong hash for the package's file
// and the next one delete that file, both with exit 0. apm writes the rows
// again from what `.apm/` holds. An install that fails gets the rows back, and
// one that succeeds is audited, because its exit code alone does not say that
// the files match the lock.
//
// Without those rows, apm takes the folder of an own skill for somebody else's
// when it holds any file that differs from the source: it skips the skill,
// exits 0 and writes a lock without it, which the audit then passes. So the
// folders are read before anything is removed. What is certainly nobody's work
// goes with the listed files, and anything else stops the run. The lock that
// apm wrote is read at the end too, for a skip with another cause.
if (apm === undefined) {
  console.error(annotate("error", `mw-sync-agents: ${installHint}.`, ci));
  process.exit(1);
}
refuseIgnoredInPackages();
if (sameNamed.length > 0) {
  console.error(
    annotate(
      "error",
      "mw-sync-agents: apm rewrites the name of a skill's folder into a valid one. These share the " +
        "rewritten name, so apm would write them into one folder and report no error. No file was removed. " +
        `Rename or remove one, then run the command again: ${sameNamed.join(", ")}`,
      ci,
    ),
  );
  process.exit(1);
}
// The merged files are read and judged before anything is removed, so a
// malformed one stops the run with the tree as it was.
const MERGED_HOOK_FILES = [".claude/settings.json", ".codex/hooks.json"];
const HOOK_RECORDS = [".claude/apm-hooks.json", ".codex/apm-hooks.json"];
const merged = [];
for (const path of MERGED_HOOK_FILES) {
  const absolute = join(root, path);
  if (!existsSync(absolute)) continue;
  let settings;
  try {
    settings = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    console.error(annotate("error", `mw-sync-agents: ${path}: ${error.message}`, ci));
    process.exit(1);
  }
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
    console.error(annotate("error", `mw-sync-agents: ${path} is not a JSON object`, ci));
    process.exit(1);
  }
  merged.push({ absolute, settings });
}
// The folders of the skills that the lock or `.apm/` calls the root's own. One
// that a package's rows name is apm's already, and apm writes into it.
const packageFiles = new Set(packageFilesIn(lock));
const ownSkillFolders = new Set(
  [
    ...(localDeployedFiles ?? []),
    ...skillDirsOf(lock).flatMap((dir) => [...ownSkills.keys()].map((name) => `${dir}/${name}`)),
  ]
    .map((path) => /^\.(?:claude|agents)\/skills\/[^/]+/.exec(path)?.[0])
    .filter((folder) => folder !== undefined && !packageFiles.has(folder)),
);
// A folder's own row is no file, so a file or a link in its place is unlisted.
const listedFiles = new Set(deployedFiles.filter((path) => !ownSkillFolders.has(path)));
const carriedLicenses = new Set(
  (lock.dependencies ?? []).flatMap((dependency) =>
    (dependency?.carried_licenses ?? []).map(({ hash }) => hash),
  ),
);
/**
 * True for a file that is certainly nobody's work: macOS's `.DS_Store`, a
 * license that apm carried into the folder for a package, or a copy of the
 * file's own source, which a killed run leaves. A source behind a link is no
 * proof of a copy, because the link can lead back to this very file.
 */
const isLeftover = (path) => {
  const [name, ...inside] = path.split("/").slice(2);
  if (inside.at(-1) === ".DS_Store") return true;
  try {
    const bytes = readFileSync(join(root, path));
    const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (inside.join("/") === "LICENSE" && carriedLicenses.has(hash)) return true;
    const source = join(realpathSync(root), OWN_SKILLS, ownSkills.get(name) ?? name, ...inside);
    return realpathSync(source) === source && bytes.equals(readFileSync(source));
  } catch {
    // Unreadable, or without a source: nothing says what it is.
    return false;
  }
};
const leftovers = [];
const inTheWay = new Set();
/** Sort what lies at `path` and below it. No link is followed, a listed one included. */
const sortFiles = (path) => {
  try {
    const entry = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (entry === undefined) return;
    if (entry.isDirectory()) {
      for (const name of readdirSync(join(root, path))) sortFiles(`${path}/${name}`);
    } else if (!entry.isFile()) inTheWay.add(path);
    else if (!listedFiles.has(path)) {
      if (isLeftover(path)) leftovers.push(path);
      else inTheWay.add(path);
    }
  } catch {
    inTheWay.add(path);
  }
};
const isLink = (path) => {
  try {
    return lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    // Below a file or a folder that cannot be read, so nothing is reached here.
    return false;
  }
};
/** The first folder above `path` that is a link. */
const linkAbove = (path) =>
  path
    .split("/")
    .slice(0, -1)
    .map((_, i, parts) => parts.slice(0, i + 1).join("/"))
    .find(isLink);
// apm deploys through no link, whichever file it is, but it says so only after
// this command has removed or rewritten what lies behind the link.
const changed = [
  ...deployedFiles.filter(insideRoot),
  ...[...MERGED_HOOK_FILES, ...HOOK_RECORDS].filter((path) => existsSync(join(root, path))),
];
for (const path of changed) {
  const link = linkAbove(path);
  if (link !== undefined) inTheWay.add(link);
}
// It deploys no source behind a link either, and says nothing about it.
for (const name of ownSkills.values()) {
  const source = `${OWN_SKILLS}/${name}/SKILL.md`;
  const link = linkAbove(source) ?? (isLink(source) ? source : undefined);
  if (link !== undefined) inTheWay.add(link);
}
for (const folder of ownSkillFolders) {
  const link = linkAbove(folder);
  if (link === undefined) sortFiles(folder);
  else inTheWay.add(link);
}
if (inTheWay.size > 0) {
  console.error(
    annotate(
      "error",
      "mw-sync-agents: apm deploys no skill, and reports no error, into a folder that holds a file " +
        `it did not deploy, and it follows no link, in ${OWN_SKILLS} either. No file was removed. ` +
        `Move or delete these, then run the command again: ${[...inTheWay].join(", ")}`,
      ci,
    ),
  );
  process.exit(1);
}
if (leftovers.length > 0) {
  process.stdout.write(
    `mw-sync-agents: removing leftover files that ${APM_LOCK} does not list: ${leftovers.join(", ")}\n`,
  );
}
const strippedLock = withoutLocalRows(lockText);
if (strippedLock !== lockText) {
  // Before anything is removed. The rename makes the saved lock whole or absent.
  writeFileSync(`${savedLock}.tmp`, lockText);
  renameSync(`${savedLock}.tmp`, savedLock);
}
for (const path of [...deployedFiles, ...leftovers]) {
  if (!insideRoot(path)) continue;
  const absolute = join(root, path);
  if (existsSync(absolute) && statSync(absolute).isFile()) rmSync(absolute);
}
const deployedHookFiles = deployedFiles.filter(
  (path) => /^\.(claude|codex)\/hooks\/./.test(path) && insideRoot(path),
);
for (const record of HOOK_RECORDS) {
  rmSync(join(root, record), { force: true });
}
for (const { absolute, settings } of merged) {
  const kept = withoutDeployedHooks(settings, deployedHookFiles);
  if (kept === undefined) rmSync(absolute);
  else writeFileSync(absolute, `${JSON.stringify(kept, null, 2)}\n`);
}
if (strippedLock !== lockText) writeFileSync(lockPath, strippedLock);
const installed = runApm(["install"], { live: true });
// A lock that apm has written itself is apm's to keep.
if (!installed && readFileSync(lockPath, "utf8") === strippedLock)
  writeFileSync(lockPath, lockText);
rmSync(savedLock, { force: true });
if (!installed) {
  console.error(
    annotate("error", "mw-sync-agents: `apm install` failed (its output is above).", ci),
  );
  process.exit(1);
}
if (!runApm(AUDIT)) {
  console.error(
    annotate(
      "error",
      `mw-sync-agents: \`apm install\` exited 0, but the deployed files do not match ${APM_LOCK} ` +
        "(the audit's output is above). Do not commit this state. One more run can finish it. " +
        "If that run fails with the same report, running the command again will not repair it.",
      ci,
    ),
  );
  process.exit(1);
}
const undeployed = undeployedOwnSkills(parseDocument(readFileSync(lockPath, "utf8")).toJS());
if (undeployed.length > 0) {
  console.error(
    annotate(
      "error",
      `mw-sync-agents: \`apm install\` exited 0, but it did not deploy these skills of ${OWN_SKILLS} ` +
        `(its output is above): ${undeployed.join(", ")}. Do not commit this state.`,
      ci,
    ),
  );
  process.exit(1);
}

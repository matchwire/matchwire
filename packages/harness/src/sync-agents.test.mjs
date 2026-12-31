// `mw-sync-agents`' own reading of the deploy places: which files it counts as
// apm's (a package's `deployed_files` and the root `.apm/`'s
// `local_deployed_files`), which places it leaves to the skills CLI
// (`skills-lock.json`), which files and lock rows the default run removes
// before `apm install`, and what its exit code says after it. The command runs
// whole, against a fixture repository, with a stand-in `apm` first on PATH that
// names the lock's version and writes nothing: what apm itself guards
// (`--frozen`'s hashes, the audit) is not this file's subject, and needs no
// install here. A test that is about what apm does to the lock passes its own
// stand-in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { gitFixtureEnv } from "./git-fixture-env.mjs";

const SYNC_CLI = fileURLToPath(new URL("./sync-agents.mjs", import.meta.url));
const APM_VERSION = "9.9.9";
const UNEXPECTED = "unexpected (no package deploys it — remove it): ";

/**
 * A git repository carrying an AGENTS.md the budget passes, an apm.yml, the
 * given lock and files, and a `bin/apm` that answers `--version` with the
 * lock's version and runs `apm`, a shell text, on anything else. Returns
 * `run(args)` and `setApm(text)`, which replaces that shell text.
 */
const fixture = (t, { lock, files = {}, links = {}, apm = "exit 0" }) => {
  const dir = mkdtempSync(join(tmpdir(), "sync-agents-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  const setApm = (text) => {
    writeFileSync(
      join(bin, "apm"),
      `#!/bin/sh\nif [ "$1" = --version ]; then echo "apm ${APM_VERSION}"; exit 0; fi\n${text}\n`,
    );
    chmodSync(join(bin, "apm"), 0o755);
  };
  setApm(apm);
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  write("AGENTS.md", "# AGENTS.md\n\nSee docs/domain-conventions.md and docs/product-canon.md.\n");
  write("apm.yml", "name: fixture\nversion: 0.0.0\n");
  write("apm.lock.yaml", stringify({ lockfile_version: "4", apm_version: APM_VERSION, ...lock }));
  for (const [path, text] of Object.entries(files)) write(path, text);
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    symlinkSync(target, join(repo, path));
  }
  // This machine's git config (hooks, signing) and CI's GITHUB_ACTIONS stay out.
  const { GITHUB_ACTIONS: _ambient, ...inherited } = process.env;
  const env = gitFixtureEnv({
    ...inherited,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    MW_REPO_ROOT: repo,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
  });
  const init = spawnSync("git", ["init", "-q", "-b", "main", "."], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  assert.equal(init.status, 0, init.stderr);
  const run = (args, cli = SYNC_CLI) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: repo, encoding: "utf8", env });
  return { repo, bin, run, write, env, setApm };
};

const unexpected = (stderr) =>
  stderr
    .split("\n")
    .filter((line) => line.includes(UNEXPECTED))
    .map((line) => line.slice(line.indexOf(UNEXPECTED) + UNEXPECTED.length))
    .sort();

// A consumer that overrides the package's `unit` and adds `pr` from its own
// `.apm/skills/`: apm lists both under `local_deployed_files` and drops `unit`
// from the package's `deployed_files`.
const CONSUMER_LOCK = {
  dependencies: [
    {
      repo_url: "matchwire/matchwire",
      deployed_files: [".claude/skills/next", ".claude/skills/next/SKILL.md"],
    },
  ],
  local_deployed_files: [
    ".agents/skills/pr",
    ".agents/skills/pr/SKILL.md",
    ".claude/skills/pr",
    ".claude/skills/pr/SKILL.md",
    ".claude/skills/unit",
    ".claude/skills/unit/SKILL.md",
  ],
};
const CONSUMER_FILES = {
  ".agents/skills/pr/SKILL.md": "pr\n",
  ".claude/skills/next/SKILL.md": "next\n",
  ".claude/skills/pr/SKILL.md": "pr\n",
  ".claude/skills/unit/SKILL.md": "unit, overridden\n",
};

const LICENSE = "package license\n";
const HASH = `sha256:${createHash("sha256").update(LICENSE).digest("hex")}`;
const licensePath = (name) => `.agents/skills/${name}/LICENSE`;
const harness = (...names) => ({
  host: "github.com",
  repo_url: "matchwire/matchwire",
  virtual_path: "harness",
  deployed_files: names.map(licensePath),
  deployed_file_hashes: Object.fromEntries(names.map((name) => [licensePath(name), HASH])),
  carried_licenses: names.map((name) => ({
    path: `.apm/skills/${name}/LICENSE`,
    source: "LICENSE",
    hash: HASH,
  })),
});

// Run from the published layout so the license lives beside dist/.
const installed = (t, lock) => {
  const { repo, run, write, env } = fixture(t, {
    lock,
    files: { ".gitignore": "LICENSE\n!.agents/skills/visible/LICENSE\n" },
  });
  const pkg = join(repo, "node_modules/@matchwire/harness");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  for (const file of ["sync-agents", "agent-views", "repo-root", "harness-config"]) {
    copyFileSync(join(dirname(SYNC_CLI), `${file}.mjs`), join(pkg, "dist", `${file}.mjs`));
  }
  symlinkSync(join(dirname(SYNC_CLI), "../node_modules"), join(pkg, "node_modules"));
  const license = join(pkg, "LICENSE");
  writeFileSync(license, LICENSE);
  const check = () => run(["--check"], join(pkg, "dist/sync-agents.mjs"));
  return { repo, check, license, env, write };
};

test("--check restores only missing ignored harness licenses listed in both records", (t) => {
  const shared = harness(
    "review",
    "visible",
    "tracked",
    "other-source",
    "edited",
    "local",
    "unlisted",
  );
  shared.carried_licenses[3].source = "NOTICE";
  shared.carried_licenses.pop();
  const lock = {
    dependencies: [shared, { ...harness("other"), virtual_path: "other" }],
    local_deployed_files: [licensePath("local")],
  };
  const { repo, check, env, write } = installed(t, lock);
  for (const path of [...shared.deployed_files, licensePath("other")])
    mkdirSync(dirname(join(repo, path)), { recursive: true });
  const tracked = licensePath("tracked");
  write(tracked, LICENSE);
  const add = spawnSync("git", ["add", "-f", tracked], { cwd: repo, env });
  assert.equal(add.status, 0);
  rmSync(join(repo, tracked));
  write(licensePath("edited"), "edit");
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(repo, licensePath("review")), "utf8"), LICENSE);
  assert.equal(readFileSync(join(repo, licensePath("edited")), "utf8"), "edit");
  for (const name of ["visible", "tracked", "unlisted", "other-source", "other", "local"])
    assert.ok(!existsSync(join(repo, licensePath(name))), name);
});

test("--check refuses a missing license, mismatched hashes and symlinks", (t) => {
  const path = licensePath("review");
  const shared = harness("review");
  const { repo, check, license, write } = installed(t, { dependencies: [shared] });
  const destination = join(repo, path);
  mkdirSync(dirname(destination), { recursive: true });
  const refused = () => {
    const result = check();
    assert.equal(result.status, 1, result.stdout);
    assert.ok(!existsSync(destination));
  };
  rmSync(license);
  refused();
  writeFileSync(license, "different");
  refused();
  writeFileSync(license, LICENSE);
  for (const field of ["carried_licenses", "deployed_file_hashes"]) {
    const changed = harness("review");
    if (field === "carried_licenses") changed.carried_licenses[0].hash = "wrong";
    else changed.deployed_file_hashes[path] = "wrong";
    write("apm.lock.yaml", stringify({ apm_version: APM_VERSION, dependencies: [changed] }));
    refused();
    write(path, LICENSE);
    assert.equal(check().status, 1);
    rmSync(destination);
  }
  write("apm.lock.yaml", stringify({ apm_version: APM_VERSION, dependencies: [shared] }));
  symlinkSync(license, destination);
  assert.equal(check().status, 1);
  assert.equal(readFileSync(license, "utf8"), LICENSE);
  rmSync(dirname(destination), { recursive: true });
  symlinkSync(repo, dirname(destination));
  refused();
});

test("--check counts the root .apm/'s local_deployed_files as deployed, and still names a stray", (t) => {
  const { run, write } = fixture(t, { lock: CONSUMER_LOCK, files: CONSUMER_FILES });
  const green = run(["--check"]);
  assert.equal(green.status, 0, green.stderr);
  assert.match(green.stdout, /^Checked 4 deployed files/m);

  write(".claude/skills/stray/SKILL.md", "stray\n");
  const red = run(["--check"]);
  assert.equal(red.status, 1, red.stdout);
  assert.deepEqual(unexpected(red.stderr), [".claude/skills/stray/SKILL.md"]);
});

test("the default run removes the local_deployed_files before apm install, as it does a package's", (t) => {
  const { repo, run } = fixture(t, {
    lock: CONSUMER_LOCK,
    files: { ...CONSUMER_FILES, ".claude/skills/own/SKILL.md": "not apm's\n" },
  });
  const synced = run([]);
  assert.equal(synced.status, 0, synced.stderr);
  // The stand-in apm writes nothing back, so what was removed stays absent.
  for (const path of Object.keys(CONSUMER_FILES)) {
    assert.equal(existsSync(join(repo, path)), false, `${path} should have been removed`);
  }
  assert.equal(existsSync(join(repo, ".claude/skills/own/SKILL.md")), true);
});

test("--check leaves the places skills-lock.json names to the skills CLI, and only those", (t) => {
  const { run, write } = fixture(t, {
    lock: { dependencies: [] },
    files: {
      "skills-lock.json": `${JSON.stringify({ version: 1, skills: { hallmark: {} } })}\n`,
      ".agents/skills/hallmark/SKILL.md": "hallmark\n",
      ".agents/skills/hallmark/references/a.md": "a\n",
    },
    links: { ".claude/skills/hallmark": "../../.agents/skills/hallmark" },
  });
  const green = run(["--check"]);
  assert.equal(green.status, 0, green.stderr);

  write(".agents/skills/other/SKILL.md", "other\n");
  write(".claude/skills/hallmarkx/SKILL.md", "a sibling sharing the prefix\n");
  const red = run(["--check"]);
  assert.equal(red.status, 1, red.stdout);
  assert.deepEqual(unexpected(red.stderr), [
    ".agents/skills/other/SKILL.md",
    ".claude/skills/hallmarkx/SKILL.md",
  ]);
});

test("--check stops on a skills-lock.json name that is not one path segment, and on a malformed local_deployed_files", async (t) => {
  // `a/b` is the name that, unrefused, hides a stray: the walk would leave
  // `.claude/skills/a/b/` out, and the run below would exit 0.
  for (const name of ["", "../x", "a/b"]) {
    await t.test(`skill name ${JSON.stringify(name)}`, (tt) => {
      const { run } = fixture(tt, {
        lock: { dependencies: [] },
        files: {
          "skills-lock.json": JSON.stringify({ version: 1, skills: { [name]: {} } }),
          ".claude/skills/a/b/SKILL.md": "stray\n",
        },
      });
      const red = run(["--check"]);
      assert.equal(red.status, 1, red.stdout);
      assert.ok(
        red.stderr.includes(`skills-lock.json: the skill name ${JSON.stringify(name)} `),
        red.stderr,
      );
    });
  }
  await t.test("local_deployed_files as a string", (tt) => {
    const { run } = fixture(tt, {
      lock: { dependencies: [], local_deployed_files: ".claude/skills/pr/SKILL.md" },
    });
    const red = run(["--check"]);
    assert.equal(red.status, 1, red.stdout);
    assert.match(red.stderr, /apm\.lock\.yaml: expected `local_deployed_files` to be a list/);
  });
});

// --- the default run against an apm that keeps a lock -------------------------
// A model of what apm 0.40.1 does in a project to a skill that the package and
// the root's `.apm/` both hold. The root's skill wins. A root row with no
// source left is cleaned up without asking whether the package now writes the
// same path: the first install takes the package's text for an edited
// override, keeps the row and records the override's hash for the package's
// file; the next one knows the text as its own and deletes the file. A folder
// that holds a file, that no row lists and that differs from the source is
// somebody else's, so apm skips the skill and still exits 0. The audit and
// `--frozen` compare the listed hashes with the disk.
const MODEL_APM = `
import { createHash } from "node:crypto";
import {
  existsSync, globSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { parse, stringify } from ${JSON.stringify(import.meta.resolve("yaml"))};
const [receiptsPath, command, flag] = process.argv.slice(2);
const sha256 = (text) => "sha256:" + createHash("sha256").update(text).digest("hex");
const read = (path) => readFileSync(path, "utf8");
const lock = parse(read("apm.lock.yaml"));
const [dependency] = lock.dependencies;
if (command === "audit" || flag === "--frozen") {
  const hashes = { ...dependency.deployed_file_hashes, ...lock.local_deployed_file_hashes };
  const wrong = Object.keys(hashes).filter((p) => !existsSync(p) || sha256(read(p)) !== hashes[p]);
  for (const path of wrong) console.log("does not match: " + path);
  process.exit(wrong.length > 0 ? 1 : 0);
}
const filesIn = (dir) =>
  (existsSync(dir) ? readdirSync(dir, { recursive: true }) : []).map((name) => dir + "/" + name);
// It follows no link in a source.
const under = (from) =>
  Object.fromEntries(
    filesIn(from)
      .filter((p) => lstatSync(p).isFile())
      .map((p) => [".claude/skills" + p.slice(from.length), read(p)]),
  );
const folderOf = (path) => path.split("/").slice(0, 3).join("/");
const local = under(".apm/skills");
const overridden = new Set(Object.keys(local).map(folderOf));
const shipped = Object.fromEntries(
  Object.entries(under("package/skills")).filter(([path]) => !overridden.has(folderOf(path))),
);
const hashesOf = (files) =>
  Object.fromEntries(Object.entries(files).map(([path, text]) => [path, sha256(text)]));
const listed = new Set([
  ...Object.keys(dependency.deployed_file_hashes ?? {}),
  ...Object.keys(lock.local_deployed_file_hashes ?? {}),
]);
for (const files of [shipped, local]) {
  for (const dir of new Set(Object.keys(files).map(folderOf))) {
    if ([...listed].some((path) => folderOf(path) === dir)) continue;
    const held = filesIn(dir).filter((path) => !lstatSync(path).isDirectory());
    const source = Object.keys(files).filter((path) => folderOf(path) === dir);
    const same = held.length === source.length && held.every((p) => p in files && read(p) === files[p]);
    if (held.length === 0 || same) continue;
    console.log("files skipped -- local files exist, not managed by APM: " + dir);
    for (const path of source) delete files[path];
  }
}
const receipts = existsSync(receiptsPath) ? JSON.parse(read(receiptsPath)) : {};
for (const [path, text] of Object.entries({ ...shipped, ...local })) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const rows = hashesOf(local);
const shippedHashes = hashesOf(shipped);
for (const [path, old] of Object.entries(lock.local_deployed_file_hashes ?? {})) {
  if (path in local || !existsSync(path)) continue;
  if (receipts[path] === sha256(read(path))) {
    rmSync(path);
  } else {
    rows[path] = old;
    shippedHashes[path] = old;
  }
}
writeFileSync(receiptsPath, JSON.stringify(hashesOf({ ...shipped, ...local })));
// A skill's folder has a row of its own beside those of its files.
const withFolders = (paths) => [...new Set(paths.flatMap((path) => [folderOf(path), path]))];
dependency.deployed_files = withFolders(Object.keys(shipped));
dependency.deployed_file_hashes = shippedHashes;
dependency.carried_licenses = globSync("package/skills/*/LICENSE").map((path) => ({
  path, source: "LICENSE", hash: sha256(read(path)),
}));
delete lock.local_deployed_files;
delete lock.local_deployed_file_hashes;
if (Object.keys(rows).length > 0) {
  lock.local_deployed_files = withFolders(Object.keys(rows));
  lock.local_deployed_file_hashes = rows;
}
writeFileSync("apm.lock.yaml", stringify(lock));
`;

const UNIT = ".claude/skills/unit/SKILL.md";
const UNIT_LICENSE = ".claude/skills/unit/LICENSE";
const OWN_UNIT = ".apm/skills/unit/SKILL.md";

/**
 * A repository whose own `unit`, with a file more, replaces the package's. Git
 * ignores the license that only the package's skills carry.
 */
const overriding = (t) => {
  const made = fixture(t, {
    lock: { dependencies: [{ repo_url: "matchwire/matchwire" }] },
    files: {
      ".gitignore": "/.claude/skills/*/LICENSE\n.DS_Store\n",
      "package/skills/unit/LICENSE": LICENSE,
      "package/skills/next/LICENSE": LICENSE,
      [OWN_UNIT]: "unit, overridden\n",
      ".apm/skills/unit/NOTES.md": "only in the override\n",
      ".apm/skills/unit/deep/more.md": "unit, in a folder\n",
      ".apm/skills/pr/SKILL.md": "pr, the repository's own\n",
      "package/skills/unit/SKILL.md": "unit, the package's\n",
      "package/skills/next/SKILL.md": "next, the package's\n",
      "package/skills/next/deep/more.md": "next, in a folder\n",
    },
  });
  const { bin, repo, run, env } = made;
  writeFileSync(join(bin, "model.mjs"), MODEL_APM);
  const model = `exec "${process.execPath}" "${bin}/model.mjs" "${bin}/receipts.json" "$@"`;
  made.setApm(model);
  const first = run([]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(repo, UNIT), "utf8"), "unit, overridden\n");
  const add = spawnSync("git", ["add", "-A"], { cwd: repo, encoding: "utf8", env });
  assert.equal(add.status, 0, add.stderr);
  const lockText = () => readFileSync(join(repo, "apm.lock.yaml"), "utf8");
  return { ...made, model, lockText };
};

/** The deletion of the override has arrived: the package's text, and a green check. */
const assertPackageUnit = ({ repo, run }) => {
  assert.equal(readFileSync(join(repo, UNIT), "utf8"), "unit, the package's\n");
  assert.equal(existsSync(join(repo, ".claude/skills/unit/NOTES.md")), false);
  const check = run(["--check"]);
  assert.equal(check.status, 0, check.stderr);
};

test("one run deploys the package's skill after the repository deleted its own copy", (t) => {
  const made = overriding(t);
  rmSync(join(made.repo, ".apm/skills/unit"), { recursive: true });
  const synced = made.run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assertPackageUnit(made);
  const lock = made.lockText();
  const again = made.run([]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assertPackageUnit(made);
  assert.equal(made.lockText(), lock);
});

test("a run that is killed during the install does not exit 0, and the next one finishes", (t) => {
  const made = overriding(t);
  const before = made.lockText();
  rmSync(join(made.repo, ".apm/skills/unit"), { recursive: true });
  // The install takes the whole command down, before apm has written anything.
  made.setApm('kill -9 "$PPID"');
  const killed = made.run([]);
  assert.equal(killed.signal, "SIGKILL");
  assert.equal(killed.status, null);
  assert.equal(existsSync(join(made.repo, UNIT)), false);
  // Only the two rows of the root's own files are gone from the lock.
  const { local_deployed_files, local_deployed_file_hashes, ...rest } = parse(before);
  assert.ok(local_deployed_files.includes(UNIT) && UNIT in local_deployed_file_hashes);
  assert.deepEqual(parse(made.lockText()), rest);
  assert.ok(before.startsWith(made.lockText()), "every other byte is kept");
  made.setApm(made.model);
  assert.equal(made.run(["--check"]).status, 1, "the state in between is red");
  const synced = made.run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assertPackageUnit(made);
});

test("a run that is killed after apm wrote the own files is undone by the next one", async (t) => {
  const deployed = ".claude/skills/pr/SKILL.md";
  /** Killed with `pr` written and the lock not: the file is there, and no row lists it. */
  const killedWithFiles = (tt) => {
    const made = overriding(tt);
    made.setApm(`cp .apm/skills/pr/SKILL.md ${deployed}; kill -9 "$PPID"`);
    assert.equal(made.run([]).signal, "SIGKILL");
    assert.equal(existsSync(join(made.repo, deployed)), true);
    assert.equal(parse(made.lockText()).local_deployed_files, undefined);
    made.setApm(made.model);
    return made;
  };
  await t.test("the source changed since", (tt) => {
    const made = killedWithFiles(tt);
    made.write(".apm/skills/pr/SKILL.md", "pr, edited\n");
    const synced = made.run([]);
    assert.equal(synced.status, 0, synced.stdout + synced.stderr);
    assert.equal(readFileSync(join(made.repo, deployed), "utf8"), "pr, edited\n");
    assert.equal(made.run(["--check"]).status, 0);
  });
  await t.test("the source was deleted since", (tt) => {
    const made = killedWithFiles(tt);
    rmSync(join(made.repo, ".apm/skills/pr"), { recursive: true });
    const synced = made.run([]);
    assert.equal(synced.status, 0, synced.stdout + synced.stderr);
    assert.equal(existsSync(join(made.repo, deployed)), false);
    assert.equal(made.run(["--check"]).status, 0);
  });
  await t.test("the kill also cut the lock short", (tt) => {
    const made = killedWithFiles(tt);
    made.write("apm.lock.yaml", made.lockText().slice(0, 40));
    const synced = made.run([]);
    assert.equal(synced.status, 0, synced.stdout + synced.stderr);
    assert.equal(made.run(["--check"]).status, 0);
  });
  await t.test("an empty saved lock is dropped", (tt) => {
    const made = overriding(tt);
    const before = made.lockText();
    made.write(".git/mw-sync-agents.apm.lock.yaml", "");
    const synced = made.run([]);
    assert.equal(synced.status, 0, synced.stdout + synced.stderr);
    assert.equal(made.lockText(), before);
  });
  await t.test("a lock written since is not replaced", (tt) => {
    const made = killedWithFiles(tt);
    made.write("apm.lock.yaml", `${made.lockText()}written_since: true\n`);
    // An apm that deploys nothing, so the run is red for the own skills.
    made.setApm("exit 0");
    const synced = made.run([]);
    assert.equal(synced.status, 1);
    assert.match(synced.stderr, /did not deploy these skills/);
    assert.equal(parse(made.lockText()).written_since, true);
    assert.equal(parse(made.lockText()).local_deployed_files, undefined);
  });
});

// --- the folders of the repository's own skills --------------------------------
/** Every file under `dir` with its text, a link as the path that it names. */
const treeOf = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [
        path,
        lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(path, "utf8"),
      ]),
  );
const removeOwnUnit = ({ repo }) => rmSync(join(repo, ".apm/skills/unit"), { recursive: true });

test("one run deploys an own skill again after its removal was undone", (t) => {
  const made = overriding(t);
  const before = made.lockText();
  removeOwnUnit(made);
  assert.equal(made.run([]).status, 0);
  const undo = spawnSync("git", ["checkout", "--", "."], { cwd: made.repo, env: made.env });
  assert.equal(undo.status, 0);
  assert.equal(existsSync(join(made.repo, UNIT_LICENSE)), true, "git leaves the license behind");
  const synced = made.run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assert.ok(synced.stdout.includes(UNIT_LICENSE), synced.stdout);
  assert.equal(existsSync(join(made.repo, UNIT_LICENSE)), false);
  assert.equal(readFileSync(join(made.repo, UNIT), "utf8"), "unit, overridden\n");
  assert.equal(made.lockText(), before);
  assert.equal(made.run(["--check"]).status, 0);
});

test("a first deployment that a kill cut short does not stop the next run", (t) => {
  const made = overriding(t);
  made.write(".apm/skills/new/SKILL.md", "new\n");
  made.write(".apm/skills/new/NOTES.md", "not deployed yet\n");
  made.write(".claude/skills/new/SKILL.md", "new\n");
  const synced = made.run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assert.equal(existsSync(join(made.repo, ".claude/skills/new/NOTES.md")), true);
});

test("a .DS_Store in an own skill's folder is removed, named, and stops nothing", async (t) => {
  for (const removed of [false, true]) {
    await t.test(removed ? "the own version was removed" : "the own version is there", (tt) => {
      const made = overriding(tt);
      const stores = [".claude/skills/unit/.DS_Store", ".claude/skills/unit/deep/.DS_Store"];
      for (const path of stores) made.write(path, "macOS\n");
      if (removed) removeOwnUnit(made);
      const synced = made.run([]);
      assert.equal(synced.status, 0, synced.stdout + synced.stderr);
      for (const path of stores) {
        assert.ok(synced.stdout.includes(path), synced.stdout);
        assert.equal(existsSync(join(made.repo, path)), false);
      }
      const text = readFileSync(join(made.repo, UNIT), "utf8");
      assert.equal(text, removed ? "unit, the package's\n" : "unit, overridden\n");
    });
  }
});

test("anything else in an own skill's folder stops the run before it removes a file", async (t) => {
  const NOTES = ".claude/skills/unit/mine.txt";
  const FOLDER = ".claude/skills/unit";
  const link = (made, target, path) => symlinkSync(target, join(made.repo, path));
  /** Moves a file or a directory out of the repository and links to it from its old place. */
  const moveOut = (made, path) => {
    const outside = join(made.bin, "../outside");
    renameSync(join(made.repo, path), outside);
    link(made, outside, path);
  };
  const cases = {
    "a person's file": (made) => made.write(NOTES, "mine\n"),
    "a person's file, and the own version was removed": (made) => {
      made.write(NOTES, "mine\n");
      removeOwnUnit(made);
    },
    "a person's file where a new own skill goes": (made) => {
      made.write(".apm/skills/new/SKILL.md", "new\n");
      made.write(".claude/skills/new/mine.txt", "mine\n");
      return ".claude/skills/new/mine.txt";
    },
    "a person's file beside a .DS_Store": (made) => {
      made.write(NOTES, "mine\n");
      made.write(".claude/skills/unit/.DS_Store", "macOS\n");
    },
    "a person's dotfile": (made) => {
      made.write(".claude/skills/unit/.mine", "mine\n");
      return ".claude/skills/unit/.mine";
    },
    "a copy of a source that somebody edited": (made) => {
      made.write(".apm/skills/new/SKILL.md", "new\n");
      made.write(".claude/skills/new/SKILL.md", "my\n\n");
      return ".claude/skills/new/SKILL.md";
    },
    "a file that its source links to": (made) => {
      made.write(".apm/skills/new/SKILL.md", "new\n");
      made.write(".claude/skills/new/NOTES.md", "the only copy\n");
      link(made, "../../../.claude/skills/new/NOTES.md", ".apm/skills/new/NOTES.md");
      return ".claude/skills/new/NOTES.md";
    },
    "a link in place of an own skill's source folder": (made) => {
      made.write("shared/SKILL.md", "shared\n");
      link(made, "../../shared", ".apm/skills/My_New");
      return ".apm/skills/My_New";
    },
    "a link in place of an own skill's source": (made) => {
      made.write("shared.md", "shared\n");
      mkdirSync(join(made.repo, ".apm/skills/new"));
      link(made, "../../../shared.md", ".apm/skills/new/SKILL.md");
      return ".apm/skills/new/SKILL.md";
    },
    "a carried license in a deeper folder": (made) => {
      made.write(".claude/skills/unit/deep/LICENSE", LICENSE);
      return ".claude/skills/unit/deep/LICENSE";
    },
    "a license that no package carried": (made) => {
      made.write(UNIT_LICENSE, "another license\n");
      return UNIT_LICENSE;
    },
    "a file in place of the folder": (made) => {
      rmSync(join(made.repo, FOLDER), { recursive: true });
      made.write(FOLDER, "mine\n");
      return FOLDER;
    },
    "a link in place of the folder": (made) => {
      moveOut(made, FOLDER);
      return FOLDER;
    },
    "a link in place of the folder of a package's skill": (made) => {
      moveOut(made, ".claude/skills/next");
      return ".claude/skills/next";
    },
    "a link in place of the folder of every skill": (made) => {
      moveOut(made, ".claude/skills");
      return ".claude/skills";
    },
    "a link in place of .claude": (made) => {
      moveOut(made, ".claude");
      return ".claude";
    },
    "a link in place of a file that apm deployed": (made) => {
      moveOut(made, UNIT);
      return UNIT;
    },
    "a link inside the folder": (made) => link(made, made.bin, NOTES),
    "a link that names nothing": (made) => link(made, "nowhere", NOTES),
  };
  for (const [name, arrange] of Object.entries(cases)) {
    await t.test(name, (tt) => {
      const made = overriding(tt);
      const path = arrange(made) ?? NOTES;
      const all = join(made.repo, "..");
      const before = treeOf(all);
      const stopped = made.run([]);
      assert.equal(stopped.status, 1, stopped.stdout);
      assert.ok(stopped.stderr.trimEnd().endsWith(`: ${path}`), stopped.stderr);
      assert.deepEqual(treeOf(all), before);
      unlinkSync(join(made.repo, path));
      const synced = made.run([]);
      assert.equal(synced.status, 0, synced.stdout + synced.stderr);
      assert.equal(made.run(["--check"]).status, 0);
    });
  }
  // root reads everything, so there it is no obstacle to plant.
  const asRoot = process.getuid?.() === 0;
  await t.test("a file and a folder that cannot be read", { skip: asRoot }, (tt) => {
    const made = overriding(tt);
    made.write(NOTES, "mine\n");
    made.write(".claude/skills/unit/shut/mine.txt", "mine\n");
    const shut = [NOTES, ".claude/skills/unit/shut"];
    for (const path of shut) chmodSync(join(made.repo, path), 0o000);
    const stopped = made.run([]);
    chmodSync(join(made.repo, NOTES), 0o644);
    chmodSync(join(made.repo, shut[1]), 0o755);
    assert.equal(stopped.status, 1, stopped.stdout);
    for (const path of shut) assert.ok(stopped.stderr.includes(path), stopped.stderr);
    assert.equal(readFileSync(join(made.repo, UNIT), "utf8"), "unit, overridden\n");

    chmodSync(join(made.repo, FOLDER), 0o000);
    const shutOut = made.run([]);
    chmodSync(join(made.repo, FOLDER), 0o755);
    assert.equal(shutOut.status, 1, shutOut.stdout);
    assert.ok(shutOut.stderr.trimEnd().endsWith(`: ${FOLDER}`), shutOut.stderr);
  });
});

test("a link that no listed file lies behind stops the run too", async (t) => {
  const own = { ".apm/skills/pr/SKILL.md": "pr\n" };
  const cases = [
    [".claude/skills", "../../outside", { "pr/SKILL.md": "pr\n", "pr/.DS_Store": "macOS\n" }],
    [".codex", "../outside", { "hooks.json": '{"hooks":{}}\n' }],
    [".codex", "../outside", { "apm-hooks.json": "{}\n" }],
  ];
  for (const [path, target, behind] of cases) {
    await t.test(`${path}: ${Object.keys(behind)}`, (tt) => {
      const { repo, run } = fixture(tt, {
        lock: { manifest_targets: ["claude"] },
        files: own,
        links: { [path]: target },
      });
      const outside = join(repo, "../outside");
      for (const [name, text] of Object.entries(behind)) {
        mkdirSync(dirname(join(outside, name)), { recursive: true });
        writeFileSync(join(outside, name), text);
      }
      const before = treeOf(outside);
      const stopped = run([]);
      assert.equal(stopped.status, 1, stopped.stdout);
      assert.ok(stopped.stderr.trimEnd().endsWith(`: ${path}`), stopped.stderr);
      assert.deepEqual(treeOf(outside), before);
    });
  }
  await t.test(".codex, with no file behind it that the run changes", (tt) => {
    const { repo, run } = fixture(tt, {
      lock: { manifest_targets: ["claude"] },
      links: { ".codex": "../outside" },
    });
    mkdirSync(join(repo, "../outside"));
    const synced = run([]);
    assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  });
});

test("a folder that a package's rows name is left to apm, which writes into it", (t) => {
  const made = overriding(t);
  const mine = ".claude/skills/next/mine.txt";
  made.write(mine, "mine\n");
  made.write(".apm/skills/next/SKILL.md", "next, overridden\n");
  const synced = made.run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assert.equal(readFileSync(join(made.repo, mine), "utf8"), "mine\n");
  const text = readFileSync(join(made.repo, ".claude/skills/next/SKILL.md"), "utf8");
  assert.equal(text, "next, overridden\n");
});

test("a file in place of the folder of a package's skill is replaced", (t) => {
  const made = overriding(t);
  const folder = join(made.repo, ".claude/skills/next");
  rmSync(folder, { recursive: true });
  writeFileSync(folder, "");
  const synced = made.run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assert.equal(readFileSync(join(folder, "deep/more.md"), "utf8"), "next, in a folder\n");
});

test("a place that apm.yml leaves out is not read", (t) => {
  const deployed = ".agents/skills/pr/SKILL.md";
  const mine = ".claude/skills/pr/SKILL.md";
  const { repo, run } = fixture(t, {
    lock: { manifest_targets: ["codex"], local_deployed_files: [deployed] },
    files: { ".apm/skills/pr/SKILL.md": "pr\n", [deployed]: "pr\n", [mine]: "pr\n" },
    // It deploys for codex, and its lock stays the one that the fixture wrote.
    apm: `cp .apm/skills/pr/SKILL.md ${deployed}\ncp ../lock apm.lock.yaml`,
  });
  copyFileSync(join(repo, "apm.lock.yaml"), join(repo, "../lock"));
  const synced = run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assert.equal(readFileSync(join(repo, mine), "utf8"), "pr\n");
});

test("neither mode exits 0 while the lock does not list an own skill as deployed", (t) => {
  // An apm that exits 0 and changes nothing, its audit included. The package
  // deploys a skill of the same name, and no skill goes to `.agents/skills`.
  const pr = ".claude/skills/pr/SKILL.md";
  const row = { repo_url: "matchwire/matchwire", deployed_files: [pr] };
  const { run, write } = fixture(t, {
    lock: { dependencies: [row] },
    files: { ".apm/skills/pr/SKILL.md": "pr\n", [pr]: "pr\n" },
  });
  const checked = run(["--check"]);
  assert.equal(checked.status, 1, checked.stdout);
  assert.match(checked.stderr, /^ {2}not deployed \(.*\): \.claude\/skills\/pr\/SKILL\.md$/m);
  assert.doesNotMatch(checked.stderr, /\.agents/);
  const synced = run([]);
  assert.equal(synced.status, 1, synced.stdout);
  assert.match(synced.stderr, /did not deploy these skills .*: \.claude\/skills\/pr\/SKILL\.md\./);

  const lock = { apm_version: APM_VERSION, manifest_targets: ["claude"], dependencies: [] };
  write("apm.lock.yaml", stringify(lock));
  assert.equal(run([]).status, 1, "a lock that lists no skill at all");
  // apm rewrites the name of a source folder that is no valid name of a skill.
  const rewritten = ".claude/skills/my-own-skill/SKILL.md";
  const shortened = `.claude/skills/${"a".repeat(64)}/SKILL.md`;
  write(".apm/skills/_My  ownSkill!/SKILL.md", "mine\n");
  write(`.apm/skills/${"a".repeat(65)}/SKILL.md`, "long\n");
  for (const path of [pr, rewritten, shortened]) write(path, "deployed\n");
  write("apm.lock.yaml", stringify({ ...lock, local_deployed_files: [pr, rewritten, shortened] }));
  const green = run(["--check"]);
  assert.equal(green.status, 0, green.stderr);
  // Its leftover copy is found under that name too.
  write("apm.lock.yaml", stringify({ ...lock, local_deployed_files: [pr, shortened] }));
  write(rewritten, "mine\n");
  assert.ok(run([]).stdout.trimEnd().endsWith(`: ${rewritten}`));
});

test("two own skills that apm gives one name stop both modes before a file is removed", (t) => {
  const made = overriding(t);
  made.write(".apm/skills/my-skill/SKILL.md", "one\n");
  assert.equal(made.run([]).status, 0);
  made.write(".apm/skills/My_Skill/SKILL.md", "two\n");
  const before = treeOf(dirname(made.repo));
  for (const args of [[], ["--check"]]) {
    const stopped = made.run(args);
    assert.equal(stopped.status, 1, stopped.stdout);
    for (const name of ["My_Skill", "my-skill"])
      assert.match(stopped.stderr, new RegExp(`: .*\\.apm/skills/${name}(,|$)`, "m"));
    assert.deepEqual(treeOf(dirname(made.repo)), before);
  }
  rmSync(join(made.repo, ".apm/skills/My_Skill"), { recursive: true });
  const synced = made.run([]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
});

test("an install that fails or is killed exits 1 and gives the lock its text back", async (t) => {
  for (const apm of ["exit 1", 'kill -9 "$$"']) {
    await t.test(apm, (tt) => {
      const made = overriding(tt);
      const before = made.lockText();
      made.setApm(apm);
      const failed = made.run([]);
      assert.equal(failed.status, 1, failed.stdout);
      assert.match(failed.stderr, /`apm install` failed/);
      assert.equal(made.lockText(), before);
    });
  }
  await t.test("a lock that apm wrote before it failed stays apm's", (tt) => {
    const made = overriding(tt);
    made.setApm("echo 'apm_version: 9.9.9' > apm.lock.yaml; exit 1");
    assert.equal(made.run([]).status, 1);
    assert.equal(made.lockText(), "apm_version: 9.9.9\n");
  });
});

test("an install that exits 0 over files that do not match the lock is red, with the audit's report", (t) => {
  const { run, setApm } = fixture(t, {
    lock: { dependencies: [] },
    apm: '[ "$1" = audit ] || exit 0\necho "args: $*"\necho "hash drift: SKILL.md"\nexit 1',
  });
  const red = run([]);
  assert.equal(red.status, 1, red.stdout);
  assert.match(red.stderr, /^args: audit --ci --no-drift$/m);
  assert.match(red.stderr, /^hash drift: SKILL\.md$/m);
  assert.match(red.stderr, /the deployed files do not match apm\.lock\.yaml/);
  assert.match(red.stderr, /Do not commit this state\. One more run can finish it\./);
  assert.match(red.stderr, /running the command again will not repair it/);

  setApm('[ "$1" = audit ] && echo "all checks passed"\nexit 0');
  const green = run([]);
  assert.equal(green.status, 0, green.stderr);
  assert.doesNotMatch(green.stdout + green.stderr, /all checks passed/);
});

test("--check counts a tracked stray only while it is on the disk, a broken link included", (t) => {
  const stray = ".claude/skills/stray/SKILL.md";
  const link = ".claude/skills/link";
  const { repo, run, env } = fixture(t, {
    lock: { dependencies: [] },
    files: { [stray]: "stray\n" },
    links: { [link]: "nowhere" },
  });
  const add = spawnSync("git", ["add", "-A"], { cwd: repo, encoding: "utf8", env });
  assert.equal(add.status, 0, add.stderr);
  assert.deepEqual(unexpected(run(["--check"]).stderr), [link, stray]);
  rmSync(join(repo, stray));
  assert.deepEqual(unexpected(run(["--check"]).stderr), [link]);
  unlinkSync(join(repo, link));
  const green = run(["--check"]);
  assert.equal(green.status, 0, green.stderr);
});

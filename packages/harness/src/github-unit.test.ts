import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { githubOwnerId } from "./github-issue-identity.ts";
import {
  bindGitHubUnit,
  githubIssueUrl,
  githubUnit,
  prepareGitHubReservation,
  publishGitHubReservation,
  readGitHubReservation,
  conditionalGitHubRefUpdate,
  resumeGitHubReservation,
  githubReservationHistory,
  prepareGitHubTakeover,
  publishGitHubTakeover,
} from "./github-unit.ts";

const { claimPattern, unitBranchPattern, collectBranches } = await import(
  new URL("./unit-activity.mjs", import.meta.url).href
);
const key = "github:11:101:1",
  issueUrl = "https://github.com/org/repo/issues/1";
const repo = { id: 11, full_name: "org/repo" };
/** The commit that the answers of a faked origin name as `main`. */
const mainTip = "a".repeat(40);
const issue = {
  id: 101,
  number: 1,
  repository_url: "https://api.github.com/repos/org/repo",
  url: "https://api.github.com/repos/org/repo/issues/1",
  html_url: issueUrl,
  labels: [] as { name: string }[],
};
const pull = (number: number, head = "feature/gh-11-1-l2", headRepo = repo) => ({
  number,
  title: "native",
  state: "open",
  html_url: `https://github.com/org/repo/pull/${number}`,
  base: { repo },
  head: { ref: head, repo: headRepo },
});
const answers = () => ({
  "git remote get-url origin": "git@github.com:org/repo.git",
  "gh api repos/org/repo": JSON.stringify(repo),
  "gh api repos/org/repo/issues/1": JSON.stringify(issue),
  "gh api repos/org/repo/pulls?state=all&per_page=100 --paginate --slurp": JSON.stringify([
    [pull(4)],
    [
      pull(5),
      pull(6, "feature/gh-12-1"),
      pull(7, "feature/gh-11-1-l3", { id: 12, full_name: "fork/repo" }),
      pull(8, "feature/gh-11-10"),
    ],
  ]),
});

// This module is a package member, so `worktree-create.test.mjs` pins the in-package
// import graph it belongs to.

test("canonical writer identity, URL and qualified naming preserve repository and Issue IDs", () => {
  assert.equal(githubOwnerId(githubUnit(key)), key);
  assert.equal(githubUnit(key).stem, "gh-11-1");
  assert.equal(githubIssueUrl(issueUrl, githubUnit(key)), "org/repo");
  for (const bad of [
    "github:0:101:1",
    "github:11:9007199254740992:1",
    "github:011:101:1",
    "github:11:101:0",
  ])
    assert.throws(() => githubUnit(bad));
  for (const bad of [
    `${issueUrl}?x=1`,
    issueUrl.replace("/1", "/2"),
    issueUrl.replace("issues", "pull"),
    issueUrl.replace("github.com", "github.com.evil"),
  ])
    assert.throws(() => githubIssueUrl(bad, githubUnit(key)));
  const pattern = unitBranchPattern(key);
  for (const name of ["feature/gh-11-1", "feature/gh-11-1-l2"]) assert.ok(pattern.test(name));
  for (const name of ["feature/gh-12-1", "feature/gh-11-10", "feature/gh-11-1x"])
    assert.ok(!pattern.test(name));
  assert.ok(claimPattern(key).test(`chore: claim ${key} build [seat-r2]`));
  for (const subject of [
    `chore: claim github:11:102:1 build [seat]`,
    `chore: claim ${key} draft [seat]`,
    `chore: claim ${key} buildable`,
    `docs: chore: claim ${key} build`,
  ])
    assert.ok(!claimPattern(key).test(subject));
  assert.equal(
    collectBranches(
      [`refs/remotes/origin/feature/gh-11-1-l2\tabcd\t${new Date().toISOString()}`],
      key,
    ).length,
    1,
  );
});

test("native binding refuses identity, repository and origin mismatches and read failures", () => {
  const base = answers();
  const read = (data: Record<string, string>) => (command: string, args: string[]) => ({
    ok: Object.hasOwn(data, [command, ...args].join(" ")),
    stdout: data[[command, ...args].join(" ")],
  });
  assert.equal(bindGitHubUnit(key, issueUrl, read(base)).id, 101);
  assert.throws(() => bindGitHubUnit(key, issueUrl, read(base), "other/repo"), /REPO/);
  for (const changed of [
    { ...base, "gh api repos/org/repo": JSON.stringify({ ...repo, id: 12 }) },
    { ...base, "git remote get-url origin": "https://github.com/other/repo.git" },
    ...[
      { id: 102 },
      { number: 2 },
      { pull_request: {} },
      { repository_url: "https://api.github.com/repos/other/repo" },
      { url: "https://api.github.com/repos/org/repo/issues/2" },
    ].map((delta) => ({
      ...base,
      "gh api repos/org/repo/issues/1": JSON.stringify({ ...issue, ...delta }),
    })),
    { ...base, "gh api repos/org/repo/issues/1": "null" },
    {},
  ])
    assert.throws(() => bindGitHubUnit(key, issueUrl, read(changed)));
});

test("CLI binds before attribution, reads remote layers and withholds incomplete readings", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "github-activity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, "gh");
  writeFileSync(
    executable,
    `#!${process.execPath}
    const value = JSON.parse(process.env.ACTIVITY_DATA)["gh api repos/org/repo/pulls?state=all&per_page=100 --paginate --slurp"];
    if(value===null) { console.log('[]'); process.exitCode=1; }
    else { try { const pages=JSON.parse(value); if(!Array.isArray(pages)) console.log(value); else for(const page of pages) console.log(JSON.stringify(page)); } catch { console.log(value); } }
    if(process.env.ACTIVITY_FAIL) process.exitCode=1;
  `,
  );
  chmodSync(executable, 0o755);
  const preload = join(root, "preload.mjs");
  writeFileSync(
    preload,
    `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
    cp.execFileSync=(cmd,args)=>{ const data=JSON.parse(process.env.ACTIVITY_DATA); const key=[cmd,...args].join(' '); if(!(key in data) || data[key]===null) throw Object.assign(new Error('unavailable '+key),{status:1}); return data[key]; }; syncBuiltinESMExports();`,
  );
  const now = Date.now(),
    old = new Date(now - 190 * 60_000).toISOString();
  const ref =
    "git for-each-ref --format=%(refname)\t%(objectname)\t%(committerdate:iso-strict) refs/heads refs/remotes";
  const data: Record<string, string | null> = {
    ...answers(),
    "git fetch origin --quiet": "",
    "git remote get-url --all origin": "https://github.com/org/repo.git",
    "git remote get-url --push --all origin": "https://github.com/org/repo.git",
    "git ls-remote --refs origin refs/heads/feature/gh-11-1": "",
    [ref]: `refs/remotes/origin/feature/gh-11-1-l2\tabcd\t${old}`,
    "git rev-parse --verify --quiet origin/main^{commit}": "base",
    "git merge-base --is-ancestor abcd origin/main": null,
    "git log --format=%s origin/main..abcd": `chore: claim ${key} build [seat]`,
    "sysctl -n kern.boottime": `{ sec = ${Math.floor(now / 1000) - 86400}, usec = 0 }`,
    "sysctl -n kern.waketime": `{ sec = ${Math.floor(now / 1000) - 86400}, usec = 0 }`,
  };
  const activity = new URL("./unit-activity.mjs", import.meta.url);
  const env = (changes: object, extraEnv: object) => ({
    ACTIVITY_DATA: JSON.stringify({ ...data, ...changes }),
    ...extraEnv,
  });
  // The command itself, for the two rows that show its own lines: the report
  // on stdout with exit 0, and a refusal's exit 2.
  const command = (changes = {}, args = [key, "--issue-url", issueUrl], extraEnv = {}) =>
    spawnSync(process.execPath, ["--import", preload, activity.pathname, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        REPO: "",
        PATH: `${root}:${process.env.PATH}`,
        ...env(changes, extraEnv),
      },
    });
  // Every other row runs in one child under the same preload. Per row the
  // child takes the row's environment, awaits what the command awaits, and
  // answers with what the command would write and exit on.
  const rowsScript = join(root, "rows.mjs");
  writeFileSync(
    rowsScript,
    `import { createInterface } from 'node:readline';
    const { observeUnitActivity } = await import(process.argv[2]);
    for await (const line of createInterface({ input: process.stdin })) {
      const row = JSON.parse(line);
      const saved = Object.keys(row.env).map((name) => [name, process.env[name]]);
      Object.assign(process.env, row.env);
      let record;
      try { const { code, output, error } = await observeUnitActivity(row.args); record = { code, output, error }; }
      catch (thrown) { record = { thrown: String(thrown?.stack ?? thrown) }; }
      for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      process.stdout.write(JSON.stringify(record) + '\\n');
    }`,
  );
  const rows = spawn(process.execPath, ["--import", preload, rowsScript, activity.href], {
    cwd: root,
    env: { ...process.env, REPO: "", PATH: `${root}:${process.env.PATH}` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => rows.kill());
  let rowsStderr = "";
  rows.stderr.on("data", (chunk) => {
    rowsStderr += String(chunk);
  });
  const rowsExit = new Promise<number | null>((resolve) => rows.on("close", resolve));
  const records = createInterface({ input: rows.stdout })[Symbol.asyncIterator]();
  let rowCount = 0;
  const run = async (changes = {}, args = [key, "--issue-url", issueUrl], extraEnv = {}) => {
    rowCount += 1;
    rows.stdin.write(`${JSON.stringify({ args, env: env(changes, extraEnv) })}\n`);
    const next = await records.next();
    assert.ok(!next.done, `the row child ended before row ${rowCount}: ${rowsStderr}`);
    const record = JSON.parse(next.value) as {
      code: number;
      output: string;
      error: string;
      thrown?: string;
    };
    assert.equal(record.thrown, undefined, `row ${rowCount} threw`);
    return record;
  };
  const good = command();
  const reservationSha = "a".repeat(40),
    parentSha = "b".repeat(40),
    owner = "11111111-1111-4111-8111-111111111111";
  const subject = `chore: reserve ${key} draft [${owner}]`;
  const reserved = {
    [ref]: "",
    "git ls-remote --refs origin refs/heads/feature/gh-11-1": `${reservationSha}\trefs/heads/feature/gh-11-1`,
    [`git fetch --no-tags origin ${reservationSha}`]: "",
    "git rev-parse --is-shallow-repository": "false",
    [`git log --topo-order --format=%H%x09%s --grep=^chore: reserve github: origin/main..${reservationSha}`]: `${reservationSha}\t${subject}`,
    [`git show -s --format=%P%n%s ${reservationSha}`]: `${parentSha}\n${subject}`,
    [`git show -s --format=%P%n%T%n%B ${reservationSha}`]: `${parentSha}\ntree\n${subject}\n\nSigned-off-by: Fixture <fixture@example.invalid>`,
    [`git rev-parse ${parentSha}^{tree}`]: "tree",
    [`git log --ancestry-path --format=%s ${reservationSha}..${reservationSha}`]: "",
    [`git show -s --format=%cI ${reservationSha}`]: `${old}\n`,
    [`git merge-base --is-ancestor ${reservationSha} origin/main`]: null,
    [`git merge-base --is-ancestor ${reservationSha} ${reservationSha}`]: "",
    [`git log --format=%s --ancestry-path ${reservationSha}..${reservationSha}`]: "",
  };
  assert.match((await run(reserved)).output, /reason=reservation-only verdict=unknown/);
  assert.match(
    (
      await run({
        ...reserved,
        [`git show -s --format=%cI ${reservationSha}`]: new Date().toISOString(),
      })
    ).output,
    /verdict=active/,
  );
  assert.match(
    (
      await run({
        ...reserved,
        [`git show -s --format=%P%n%s ${reservationSha}`]: `${parentSha}\nchore: reserve ${key} draft [bad]`,
      })
    ).output,
    /reason=reservation-unreadable verdict=unknown/,
  );
  assert.match(
    (await run({ ...reserved, "git fetch origin --quiet": null })).output,
    /reason=refs-not-fresh verdict=unknown/,
  );
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /prs=2 .*verdict=stale/);
  assert.match(good.stdout, /https:\/\/github.com\/org\/repo\/pull\/5/);
  assert.doesNotMatch(good.stdout, /pull\/[678]/);
  assert.match(
    (
      await run({
        "git log --format=%s origin/main..abcd": "chore: claim github:11:102:1 build [foreign]",
      })
    ).output,
    /verdict=unclaimed/,
  );
  assert.match(
    (
      await run({
        [ref]: `refs/remotes/origin/feature/gh-11-1-l2\tabcd\t${new Date().toISOString()}`,
      })
    ).output,
    /verdict=active/,
  );
  assert.match((await run({ [ref]: "" })).output, /verdict=absent/);
  assert.match(
    (await run({ "git fetch origin --quiet": null })).output,
    /reason=refs-not-fresh verdict=unknown/,
  );
  for (const changes of [
    { "gh api repos/org/repo": "{}" },
    { "gh api repos/org/repo/issues/1": null },
    { "git remote get-url origin": "https://github.com/foreign/repo" },
  ]) {
    const result = await run(changes);
    assert.equal(result.code, 0);
    assert.match(
      result.output,
      /branches=unknown prs=unknown reason=github-binding-unavailable verdict=unknown/,
    );
    assert.doesNotMatch(result.output, /pull\/|branches \(/);
  }
  assert.match(
    (await run({}, undefined, { REPO: "other/repo" })).output,
    /github-binding-unavailable verdict=unknown/,
  );
  const pages = "gh api repos/org/repo/pulls?state=all&per_page=100 --paginate --slurp";
  for (const head of ["unrelated", "feature/gh-11-1-l3"]) {
    const deletedFork = { ...pull(9), state: "closed", head: { ref: head, repo: null } };
    const observed = await run({ [pages]: JSON.stringify([[deletedFork], [pull(4)]]) });
    assert.match(observed.output, /prs=1 .*verdict=stale/);
    assert.match(observed.output, /https:\/\/github.com\/org\/repo\/pull\/4/);
    assert.doesNotMatch(observed.output, /pull\/9/);
    for (const malformed of [undefined, {}, { id: 11 }, { full_name: "org/repo" }]) {
      const invalid = { ...deletedFork, head: { ref: head, repo: malformed } };
      assert.match(
        (await run({ [pages]: JSON.stringify([[pull(4)], [invalid]]) })).output,
        /prs=unknown .*reason=github-prs-unavailable verdict=unknown/,
      );
    }
  }
  for (const [changes, diagnosis] of [
    [{ "git log --format=%s origin/main..abcd": "work without a claim" }, "UNCLAIMED"],
    [{ "git merge-base --is-ancestor abcd origin/main": "" }, "NO-UNIT-COMMITS"],
    [{ "git log --format=%s origin/main..abcd": null }, "CLAIM-UNREADABLE"],
    [{ "sysctl -n kern.waketime": `{ sec = ${Math.floor(now / 1000) - 60} }` }, "HOST-SLEPT"],
  ] as const) {
    assert.match((await run(changes)).output, new RegExp(`^${diagnosis}:`, "m"));
    const failed = await run({ ...changes, [pages]: null });
    assert.equal(failed.code, 0, failed.error);
    assert.match(failed.output, /PR-LOOKUP-UNAVAILABLE:/);
    assert.match(failed.output, /prs=unknown .*reason=github-prs-unavailable verdict=unknown/);
    assert.doesNotMatch(
      failed.output,
      /^(?:UNCLAIMED|NO-UNIT-COMMITS|CLAIM-UNREADABLE|HOST-SLEPT):/m,
    );
    assert.doesNotMatch(failed.output, /verdict=(?:absent|stale)/);
  }
  for (const failed of [
    null,
    "[[]",
    "{}",
    "[]",
    JSON.stringify([[{ ...pull(4), base: { repo: { id: 12 } } }]]),
  ])
    assert.match(
      (await run({ [pages]: failed })).output,
      /prs=unknown .*reason=github-prs-unavailable verdict=unknown/,
    );
  assert.match(
    (await run({}, undefined, { ACTIVITY_FAIL: "1" })).output,
    /prs=unknown .*verdict=unknown/,
  );
  assert.match(
    (await run({}, undefined, { PATH: join(root, "missing") })).output,
    /prs=unknown .*verdict=unknown/,
  );
  assert.equal(command({}, [key]).status, 2);
  assert.equal((await run({}, ["OLD-1", "--issue-url"])).code, 2);
  const large = Array.from({ length: 100 }, (_, i) => ({
    ...pull(i + 1),
    body: "x".repeat(14000),
  }));
  const largeFile = join(root, "pages.json");
  writeFileSync(largeFile, JSON.stringify([large, [pull(101)]]));
  writeFileSync(
    executable,
    `#!${process.execPath}\nconst fs = require("node:fs"); for (const page of JSON.parse(fs.readFileSync(${JSON.stringify(largeFile)}))) console.log(JSON.stringify(page));`,
  );
  assert.match((await run()).output, /prs=101 .*verdict=stale/);
  assert.equal((await run({}, ["github:0:1:1", "--issue-url", issueUrl])).code, 2);
  rows.stdin.end();
  assert.equal(await rowsExit, 0, rowsStderr);
  assert.equal(rowCount, 40);
});

test("both existing spec walkers reach qualified filenames without changing their policies", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "github-spec-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "specs/archive"), { recursive: true });
  const name = "gh-11-1-identity.md";
  writeFileSync(
    join(root, "specs", name),
    `---\nissue: ${key}\nissue_url: ${issueUrl}\nbranch: feature/gh-11-1\nstatus: typo\n---\n# Native spec\n`,
  );
  const { checkSpecsArchive } = await import(
    new URL("./check-specs-archive.mjs", import.meta.url).href
  );
  const { checkSpecsScan } = await import(new URL("./neighbor-scan.mjs", import.meta.url).href);
  assert.ok(
    checkSpecsArchive(root).violations.some(
      (v: { file: string; rule: string }) => v.file === name && v.rule === "unknown-status",
    ),
  );
  assert.ok(checkSpecsScan(root).violations.some((v: { file: string }) => v.file.endsWith(name)));
});

test("reservation preserves its tree and retained identity across publication, contention and lost acknowledgement", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "github-reservation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const bare = join(root, "remote.git");
  git(root, ["init", "--bare", "--initial-branch=main", bare]);
  const one = join(root, "one"),
    two = join(root, "two");
  git(root, ["clone", bare, one]);
  git(one, ["config", "user.name", "Fixture"]);
  git(one, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(one, "kept"), "original tree\n");
  git(one, ["add", "kept"]);
  git(one, ["commit", "-m", "initial"]);
  git(one, ["push", "origin", "main"]);
  git(root, ["clone", bare, two]);
  for (const cwd of [one, two]) {
    git(cwd, ["config", "user.name", "Fixture"]);
    git(cwd, ["config", "user.email", "fixture@example.invalid"]);
  }
  const destination = "https://github.com/org/repo.git";
  const io = (cwd: string) => (command: string, args: string[]) => {
    if (command === "gh")
      return { ok: true, stdout: JSON.stringify(args[1]?.endsWith("issues/1") ? issue : repo) };
    if (args[0] === "remote") return { ok: true, stdout: destination };
    const r = spawnSync(
      command,
      args.map((a) => (a === destination ? bare : a)),
      { cwd, encoding: "utf8" },
    );
    return { ok: r.status === 0, status: r.status, stdout: r.stdout };
  };
  const noPrs = async () => ({ label: "fixture", exact: false, ok: true as const, prs: [] });
  const read = io(one),
    other = io(two);
  const configRead: typeof read = (cmd, args) => {
    if (args[0] === "remote" && args.includes("--push"))
      return { ok: true, stdout: git(one, args) };
    if (cmd === "gh" && args[1] === "repos/foreign/repo")
      return { ok: true, stdout: JSON.stringify({ id: 12, full_name: "foreign/repo" }) };
    return read(cmd, args);
  };
  git(one, ["config", "remote.origin.pushurl", "https://github.com/foreign/repo.git"]);
  await assert.rejects(
    prepareGitHubReservation(key, issueUrl, configRead, noPrs),
    /destination mismatch/,
  );
  git(one, ["config", "remote.origin.pushurl", destination]);
  git(one, ["config", "url.https://github.com/foreign/repo.git.insteadOf", destination]);
  await assert.rejects(
    prepareGitHubReservation(key, issueUrl, configRead, noPrs),
    /destination mismatch/,
  );
  git(one, ["config", "--unset", "url.https://github.com/foreign/repo.git.insteadOf"]);
  git(one, ["config", "--unset", "remote.origin.pushurl"]);
  const head = git(one, ["rev-parse", "HEAD"]);
  writeFileSync(join(one, "kept"), "dirty work retained\n");
  for (const branch of ["feature/GH-11-1-L2", "FEATURE/gh-11-1", "feature/gh-11-1-l2/child"]) {
    git(root, ["--git-dir", bare, "update-ref", `refs/heads/${branch}`, head]);
    await assert.rejects(
      prepareGitHubReservation(key, issueUrl, other, noPrs),
      /already has a branch or a PR/,
    );
    git(root, ["--git-dir", bare, "update-ref", "-d", `refs/heads/${branch}`]);
    git(one, ["branch", branch]);
    await assert.rejects(
      prepareGitHubReservation(key, issueUrl, read, noPrs),
      /already has a branch or a PR/,
    );
    git(one, ["branch", "-D", branch]);
  }
  const a = await prepareGitHubReservation(key, issueUrl, read, noPrs);
  const b = await prepareGitHubReservation(key, issueUrl, other, noPrs);
  assert.notEqual(a.owner, b.owner);
  assert.notEqual(a.sha, b.sha);
  assert.equal(git(one, ["rev-parse", "HEAD"]), head);
  assert.equal(git(one, ["show", `${a.sha}:kept`]), "original tree");
  assert.match(git(one, ["status", "--porcelain"]), /kept/);
  assert.equal(git(one, ["rev-parse", `${a.sha}^`]), a.parent);
  assert.equal(
    git(one, ["rev-parse", `${a.sha}^{tree}`]),
    git(one, ["rev-parse", `${a.parent}^{tree}`]),
  );
  const subject = git(one, ["show", "-s", "--format=%s", a.sha]);
  assert.ok(!claimPattern(key).test(subject));
  const failedPush: typeof read = (cmd, args) =>
    args[0] === "push" ? { ok: false, stdout: "" } : read(cmd, args);
  assert.equal(publishGitHubReservation(a, failedPush).status, "absent");
  for (const wire of [
    "junk",
    `${a.sha}\trefs/heads/foreign`,
    `${a.sha}\trefs/heads/feature/gh-11-1\textra`,
    `${a.sha}\trefs/heads/feature/gh-11-1\nextra`,
  ]) {
    const malformed: typeof read = (cmd, args) =>
      args[0] === "ls-remote" ? { ok: true, stdout: wire } : read(cmd, args);
    assert.equal(publishGitHubReservation(a, malformed).status, "unknown");
  }
  git(one, ["config", "push.followTags", "true"]);
  git(one, ["tag", "-a", "unrelated-tag", "-m", "must remain local", head]);
  let pushes = 0;
  const lostAck: typeof read = (cmd, args) => {
    const result = read(cmd, args);
    if (args[0] === "push") {
      pushes++;
      assert.ok(result.ok);
      throw new Error("injected lost acknowledgement");
    }
    return result;
  };
  assert.equal(publishGitHubReservation(a, lostAck).status, "confirmed");
  assert.equal(
    publishGitHubReservation(JSON.parse(JSON.stringify(a)), lostAck).status,
    "confirmed",
  );
  assert.equal(pushes, 1);
  assert.equal(git(root, ["--git-dir", bare, "for-each-ref", "refs/tags"]), "");
  assert.equal(publishGitHubReservation(b, other).status, "conflict");
  assert.equal(git(root, ["--git-dir", bare, "rev-parse", "refs/heads/feature/gh-11-1"]), a.sha);
  await assert.rejects(
    prepareGitHubReservation(key, issueUrl, other, noPrs),
    /already has a branch or a PR/,
  );
  for (const changed of [
    { owner: b.owner },
    { parent: b.sha },
    { sha: head },
    { key: "github:11:101:1-l2" },
  ])
    assert.equal(publishGitHubReservation({ ...a, ...changed }, read).status, "unknown");
  const unreadable: typeof read = (cmd, args) =>
    args[0] === "ls-remote" ? { ok: false, stdout: "" } : read(cmd, args);
  assert.equal(publishGitHubReservation(a, unreadable).status, "unknown");
  const ref = "refs/heads/feature/gh-11-1";
  const tree = git(one, ["rev-parse", `${a.sha}^{tree}`]);
  const advance = git(one, ["commit-tree", tree, "-p", a.sha, "-m", "advance"]);
  const proposed = git(one, ["commit-tree", tree, "-p", advance, "-m", "next"]);
  assert.ok(conditionalGitHubRefUpdate(read, destination, ref, advance, a.sha).ok);
  assert.equal(readGitHubReservation(a, read).status, "conflict");
  assert.equal(resumeGitHubReservation(a, read).tip, advance);
  assert.throws(() => resumeGitHubReservation(a, unreadable));
  assert.throws(() => resumeGitHubReservation({ ...a, owner: b.owner }, read));
  const quoted = git(one, [
    "commit-tree",
    tree,
    "-p",
    advance,
    "-m",
    `docs: quote\n\nchore: reserve ${key} draft [bad]`,
  ]);
  assert.equal(githubReservationHistory(key, issueUrl, quoted, read).reservation?.sha, a.sha);
  const claim = git(one, [
    "commit-tree",
    tree,
    "-p",
    advance,
    "-m",
    `chore: claim ${key} build [seat]`,
  ]);
  assert.equal(githubReservationHistory(key, issueUrl, claim, read).phase, "build");
  const next = git(one, [
    "commit-tree",
    tree,
    "-p",
    claim,
    "-m",
    `chore: reserve ${key} draft [${b.owner}]\n\nSigned-off-by: Fixture <fixture@example.invalid>`,
  ]);
  assert.equal(githubReservationHistory(key, issueUrl, next, read).phase, "draft");
  const sideClaim = git(one, [
    "commit-tree",
    tree,
    "-p",
    a.sha,
    "-m",
    `chore: claim ${key} build [old-side]`,
  ]);
  const joined = git(one, [
    "commit-tree",
    tree,
    "-p",
    next,
    "-p",
    sideClaim,
    "-m",
    "join old claim",
  ]);
  assert.equal(githubReservationHistory(key, issueUrl, joined, read).phase, "draft");
  const sibling = git(one, [
    "commit-tree",
    tree,
    "-p",
    head,
    "-m",
    `chore: reserve ${key} draft [${b.owner}]\n\nSigned-off-by: Fixture <fixture@example.invalid>`,
  ]);
  const conflict = git(one, [
    "commit-tree",
    tree,
    "-p",
    next,
    "-p",
    sibling,
    "-m",
    "join reservations",
  ]);
  assert.throws(() => githubReservationHistory(key, issueUrl, conflict, read));
  const wrapped = git(one, [
    "commit-tree",
    tree,
    "-p",
    conflict,
    "-m",
    `chore: reserve ${key} draft [${a.owner}]\n\nSigned-off-by: Fixture <fixture@example.invalid>`,
  ]);
  assert.throws(() => githubReservationHistory(key, issueUrl, wrapped, read));
  const malformed = git(one, [
    "commit-tree",
    tree,
    "-p",
    advance,
    "-m",
    `chore: reserve ${key} draft [bad]`,
  ]);
  assert.throws(() => githubReservationHistory(key, issueUrl, malformed, read));
  let previous = advance;
  for (const remote of [next, malformed, head]) {
    git(one, ["push", `--force-with-lease=${ref}:${previous}`, "origin", `${remote}:${ref}`]);
    assert.throws(() => resumeGitHubReservation(a, read));
    previous = remote;
  }
  git(one, ["push", `--force-with-lease=${ref}:${previous}`, "origin", `${advance}:${ref}`]);
  assert.ok(!conditionalGitHubRefUpdate(read, destination, ref, proposed, a.sha).ok);
  assert.equal(git(root, ["--git-dir", bare, "rev-parse", ref]), advance);
  assert.equal(git(one, ["rev-parse", `${advance}^`]), a.sha);
  assert.equal(git(one, ["rev-parse", `${advance}^{tree}`]), tree);
  assert.throws(() =>
    conditionalGitHubRefUpdate(read, destination, `${ref}-l2`, proposed, advance),
  );
  const bound = join(root, "chain-bound.git"),
    foreign = join(root, "foreign.git"),
    chain = join(root, "chain");
  git(root, ["clone", "--bare", one, bound]);
  git(root, ["init", "--bare", "--initial-branch=main", foreign]);
  git(root, ["clone", bound, chain]);
  git(chain, ["config", "user.name", "Fixture"]);
  git(chain, ["config", "user.email", "fixture@example.invalid"]);
  git(chain, ["remote", "set-url", "origin", destination]);
  const alias = "git@github.com:org/repo.git";
  git(chain, ["config", `url.${alias}.insteadOf`, destination]);
  git(chain, ["config", `url.file://${foreign}.insteadOf`, alias]);
  const ssh = join(root, "ssh-fixture");
  writeFileSync(
    ssh,
    `#!${process.execPath}
const {spawnSync}=require('node:child_process');
const service=process.argv.at(-1).startsWith('git-upload-pack')?'git-upload-pack':'git-receive-pack';
process.exit(spawnSync(service,[${JSON.stringify(bound)}],{stdio:'inherit'}).status??1);
`,
  );
  chmodSync(ssh, 0o755);
  const nativeIO = (cmd: string, args: string[]) => {
    if (cmd === "gh") return read(cmd, args);
    const r = spawnSync(cmd, args, {
      cwd: chain,
      encoding: "utf8",
      env: { ...process.env, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "ssh" },
    });
    return { ok: r.status === 0, stdout: r.stdout };
  };
  assert.equal(git(chain, ["remote", "get-url", "--push", "--all", "origin"]), alias);
  const chained = await prepareGitHubReservation(key, issueUrl, nativeIO, noPrs);
  assert.equal(publishGitHubReservation(chained, nativeIO).status, "confirmed");
  assert.equal(git(root, ["--git-dir", bound, "rev-parse", ref]), chained.sha);
  assert.equal(git(root, ["--git-dir", foreign, "for-each-ref", "refs/heads"]), "");

  const old = new Date(Date.now() - 190 * 60_000).toISOString();
  const agedCommit = (parent: string, subject: string) => {
    const r = spawnSync("git", ["commit-tree", tree, "-p", parent, "-m", subject], {
      cwd: one,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const setTip = (sha: string) => git(one, ["push", "--force", "origin", `${sha}:${ref}`]);
  const legacy = agedCommit(head, `chore: claim ${key} build [legacy]`);
  const reservedOld = agedCommit(
    head,
    `${subject}\n\nSigned-off-by: Fixture <fixture@example.invalid>`,
  );
  const claimedOld = agedCommit(reservedOld, `chore: claim ${key} build [old]`);
  const awake = (cmd: string, args: string[]) =>
    cmd === "sysctl"
      ? { ok: true, stdout: `{ sec = ${Math.floor(Date.now() / 1000) - 86400} }` }
      : read(cmd, args);
  const { observeUnitActivity } = await import(
    new URL("./unit-activity.mjs", import.meta.url).href
  );
  const observe = (reader = awake) =>
    observeUnitActivity([key, "--issue-url", issueUrl], reader, noPrs);
  writeFileSync(join(one, "staged"), "retained index\n");
  git(one, ["add", "staged"]);
  for (const parent of [legacy, claimedOld]) {
    setTip(parent);
    const observed = await observe();
    assert.equal(observed.judgement.verdict, "stale");
    assert.equal(observed.branches.length, 1);
    assert.equal(observed.branches[0].sha, parent);
    assert.deepEqual(observed.branches[0].sources, ["origin", "canonical"]);
    assert.match(observed.output, /branches \(1\):/);
    assert.match(observed.output, /branches=1 prs=0 .*verdict=stale/);
    assert.equal(
      observed.output.split("\n").filter((line: string) => line.startsWith(`  ${ref.slice(11)}  [`))
        .length,
      1,
    );
    git(one, ["branch", ref.slice(11), parent]);
    const sameLocal = await observe();
    assert.equal(sameLocal.branches.length, 1);
    assert.deepEqual(sameLocal.branches[0].sources, ["local", "origin", "canonical"]);
    const freshLocal = git(one, ["commit-tree", tree, "-p", parent, "-m", "local activity"]);
    git(one, ["branch", "-f", ref.slice(11), freshLocal]);
    const divergent = await observe();
    assert.equal(divergent.branches.length, 2);
    assert.deepEqual(
      new Set(divergent.branches.map((branch: { sha: string }) => branch.sha)),
      new Set([freshLocal, parent]),
    );
    assert.equal(divergent.judgement.verdict, "active");
    assert.equal(divergent.reservation.tip, parent);
    await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, awake, noPrs));
    git(one, ["branch", "-D", ref.slice(11)]);
    const noFetch = (cmd: string, args: string[]) =>
      args.join(" ") === "fetch origin --quiet" ? { ok: false, stdout: "" } : awake(cmd, args);
    assert.equal((await observe(noFetch)).judgement.reason, "refs-not-fresh");
    const before = git(one, ["status", "--porcelain=v1"]);
    const index = git(one, ["write-tree"]);
    const locals = git(one, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]);
    const attempt = await prepareGitHubTakeover(key, issueUrl, 120, awake, noPrs);
    assert.equal(attempt.parent, parent);
    assert.equal(git(one, ["show", "-s", "--format=%P%n%T", attempt.sha]), `${parent}\n${tree}`);
    assert.match(git(one, ["show", "-s", "--format=%B", attempt.sha]), /Signed-off-by: Fixture/);
    assert.equal(git(one, ["status", "--porcelain=v1"]), before);
    assert.equal(git(one, ["write-tree"]), index);
    assert.equal(
      git(one, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]),
      locals,
    );
    assert.equal(git(one, ["rev-parse", "HEAD"]), head);
    assert.equal(git(root, ["--git-dir", bare, "rev-parse", ref]), parent);
    let takeoverPushes = 0;
    const noEffect = (cmd: string, args: string[]) => {
      if (args[0] === "push") {
        takeoverPushes++;
        return { ok: false, stdout: "" };
      }
      return awake(cmd, args);
    };
    assert.equal((await publishGitHubTakeover(attempt, 120, noEffect, noPrs)).status, "conflict");
    const recover = (cmd: string, args: string[]) => {
      const r = awake(cmd, args);
      if (args[0] === "push") {
        takeoverPushes++;
        assert.ok(args.includes(`--force-with-lease=${ref}:${parent}`));
        assert.ok(r.ok);
        throw new Error("lost acknowledgement");
      }
      return r;
    };
    assert.equal((await publishGitHubTakeover(attempt, 120, recover, noPrs)).status, "confirmed");
    assert.equal(
      (await publishGitHubTakeover(JSON.parse(JSON.stringify(attempt)), 120, recover, noPrs))
        .status,
      "confirmed",
    );
    assert.equal(takeoverPushes, 2);
    const agedDraft = agedCommit(parent, git(one, ["show", "-s", "--format=%B", attempt.sha]));
    setTip(agedDraft);
    const draft = await observe();
    assert.equal(draft.branches.length, 1);
    assert.equal(draft.judgement.reason, "reservation-only");
    await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, awake, noPrs));
    const side = agedCommit(parent, `chore: claim ${key} build [side]`);
    git(one, ["branch", "feature/gh-11-1-l2", side]);
    assert.equal((await observe()).judgement.reason, "reservation-only");
    git(one, [
      "branch",
      "-f",
      "feature/gh-11-1-l2",
      agedCommit(agedDraft, `chore: claim ${key} build [current]`),
    ]);
    assert.equal((await observe()).judgement.verdict, "stale");
    git(one, ["branch", "-D", "feature/gh-11-1-l2"]);
  }
  setTip(claimedOld);
  const retained = await prepareGitHubTakeover(key, issueUrl, 120, awake, noPrs);
  const unclaimed = agedCommit(head, "work without claim");
  for (const sha of [head, unclaimed, reservedOld, advance]) {
    setTip(sha);
    await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, awake, noPrs));
  }
  setTip(claimedOld);
  for (const fails of ["fetch", "for-each-ref", "log", "sysctl", "remote"]) {
    const failed = (cmd: string, args: string[]) => {
      assert.notEqual(args[0], "commit-tree");
      assert.notEqual(args[0], "push");
      return cmd === fails || args[0] === fails ? { ok: false, stdout: "" } : awake(cmd, args);
    };
    await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, failed, noPrs));
  }
  const slept = (cmd: string, args: string[]) =>
    cmd === "sysctl"
      ? { ok: true, stdout: `{ sec = ${Math.floor(Date.now() / 1000) - 60} }` }
      : awake(cmd, args);
  await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, slept, noPrs));
  await assert.rejects(prepareGitHubTakeover(key, issueUrl, Number.NaN, awake, noPrs));
  const pagesFailed = async () => ({
    label: "later page failed",
    exact: false,
    ok: false as const,
    reason: "incomplete",
  });
  await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, awake, pagesFailed));
  const freshLayer = git(one, ["commit-tree", tree, "-p", claimedOld, "-m", "new family activity"]);
  git(one, ["push", "origin", `${freshLayer}:${ref}-l2`]);
  assert.equal((await publishGitHubTakeover(retained, 120, awake, noPrs)).status, "unknown");
  git(root, ["--git-dir", bare, "update-ref", "-d", `${ref}-l2`]);
  git(one, ["update-ref", "-d", "refs/remotes/origin/feature/gh-11-1-l2"]);
  const raced = agedCommit(claimedOld, "other worker advance");
  git(two, ["fetch", "origin"]);
  git(two, ["fetch", one, raced]);
  let racedPushes = 0;
  const race = (cmd: string, args: string[]) => {
    if (args[0] === "push") {
      racedPushes++;
      git(two, ["push", "origin", `${raced}:${ref}`]);
    }
    return awake(cmd, args);
  };
  assert.equal((await publishGitHubTakeover(retained, 120, race, noPrs)).status, "conflict");
  assert.equal(racedPushes, 1);
  assert.equal(git(root, ["--git-dir", bare, "rev-parse", ref]), raced);
  setTip(claimedOld);
  const during = (cmd: string, args: string[]) => {
    const r = awake(cmd, args);
    if (args[0] === "commit-tree") setTip(raced);
    return r;
  };
  await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, during, noPrs), /advanced/);
  setTip(claimedOld);
  let observedPages = 0;
  await assert.rejects(
    prepareGitHubTakeover(key, issueUrl, 120, awake, async () => {
      observedPages++;
      setTip(raced);
      return noPrs();
    }),
    /advanced/,
  );
  assert.equal(observedPages, 1);
  for (const delta of [{ sha: "0".repeat(40) }, { owner: "bad" }, { parent: head }])
    assert.equal(
      (await publishGitHubTakeover({ ...retained, ...delta }, 120, awake, noPrs)).status,
      "unknown",
    );
  assert.equal((await publishGitHubTakeover(retained, 120, unreadable, noPrs)).status, "unknown");
  const descendant = agedCommit(retained.sha, "descendant");
  setTip(descendant);
  assert.equal((await publishGitHubTakeover(retained, 120, awake, noPrs)).status, "conflict");
  git(root, ["--git-dir", bare, "update-ref", "-d", ref]);
  assert.equal((await publishGitHubTakeover(retained, 120, awake, noPrs)).status, "absent");
  await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, awake, noPrs));
});

test("a reservation takes origin's main as its parent while another fetch runs in the same checkout", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "github-reservation-parent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const bare = join(root, "remote.git"),
    checkout = join(root, "checkout");
  git(root, ["init", "--bare", "--initial-branch=main", bare]);
  git(root, ["clone", bare, checkout]);
  git(checkout, ["config", "user.name", "Fixture"]);
  git(checkout, ["config", "user.email", "fixture@example.invalid"]);
  git(checkout, ["commit", "--allow-empty", "-m", "initial"]);
  git(checkout, ["push", "origin", "HEAD:main"]);
  const main = git(checkout, ["rev-parse", "HEAD"]);
  // The reservation of another issue, as a second claim publishes it.
  const foreign = git(checkout, [
    "commit-tree",
    `${main}^{tree}`,
    "-p",
    main,
    "-m",
    "chore: reserve github:11:102:2 draft [00000000-0000-4000-8000-000000000000]",
  ]);
  git(checkout, ["push", "origin", `${foreign}:refs/heads/feature/gh-11-2`]);
  const destination = "https://github.com/org/repo.git";
  const read = (command: string, args: string[]) => {
    if (command === "gh")
      return { ok: true, stdout: JSON.stringify(args[1]?.endsWith("issues/1") ? issue : repo) };
    if (args[0] === "remote") return { ok: true, stdout: destination };
    const r = spawnSync(command, args, { cwd: checkout, encoding: "utf8" });
    return { ok: r.status === 0, status: r.status, stdout: r.stdout };
  };
  // FETCH_HEAD is one file for the worktree. The second claim fetches its own reservation
  // by its ID while this claim waits for the pull request list.
  const secondClaimFetches = async () => {
    git(checkout, ["fetch", "--no-tags", "origin", foreign]);
    assert.equal(git(checkout, ["rev-parse", "FETCH_HEAD"]), foreign);
    return { label: "fixture", exact: false, ok: true as const, prs: [] };
  };
  const reservation = await prepareGitHubReservation(key, issueUrl, read, secondClaimFetches);
  assert.equal(reservation.parent, main);
  assert.equal(git(checkout, ["rev-parse", `${reservation.sha}^`]), main);
  assert.equal(publishGitHubReservation(reservation, read).status, "confirmed");
  assert.equal(resumeGitHubReservation(reservation, read).reservation?.sha, reservation.sha);
});

test("reservation refuses conflicting destinations, units that already have a branch, and unknown reads before preparing", async () => {
  const base: Record<string, string> = {
    ...answers(),
    "git remote get-url --all origin": "https://github.com/org/repo.git",
    "git remote get-url --push --all origin": "https://github.com/org/repo.git",
    "git fetch --quiet --no-tags origin refs/heads/main": "",
    "git for-each-ref --format=%(refname) refs/heads": "",
    "git ls-remote --heads origin": `${mainTip}\trefs/heads/main`,
  };
  const noPrs = async () => ({ label: "fixture", exact: false, ok: true as const, prs: [] });
  for (const delta of [
    {
      "git remote get-url --push --all origin": "https://github.com/foreign/repo.git",
      "gh api repos/foreign/repo": JSON.stringify({ id: 12, full_name: "foreign/repo" }),
    },
    {
      "git remote get-url --push --all origin":
        "https://github.com/org/repo.git\nhttps://github.com/foreign/repo.git",
    },
    { "git remote get-url --all origin": "https://github.com/foreign/repo.git" },
    { "git remote get-url --push --all origin": "file:///tmp/remote.git" },
    {
      "git for-each-ref --format=%(refname) refs/heads": "refs/heads/feature/gh-11-1-l2",
    },
    {
      "git ls-remote --heads origin": "occupied",
    },
    { "git fetch --quiet --no-tags origin refs/heads/main": undefined },
  ]) {
    const data: Record<string, string | undefined> = { ...base, ...delta };
    const read = (cmd: string, args: string[]) => {
      assert.ok(!["commit-tree", "push"].includes(args[0] ?? ""));
      const value = data[[cmd, ...args].join(" ")];
      return { ok: value !== undefined, stdout: value };
    };
    await assert.rejects(prepareGitHubReservation(key, issueUrl, read, noPrs));
    await assert.rejects(prepareGitHubTakeover(key, issueUrl, 120, read, noPrs));
  }
  const read = (cmd: string, args: string[]) => ({
    ok: Object.hasOwn(base, [cmd, ...args].join(" ")),
    stdout: base[[cmd, ...args].join(" ")],
  });
  for (const [heads, expected] of [
    ["", /origin has no main branch/],
    [`${mainTip}\trefs/heads/main-2\n${mainTip}\trefs/heads/feature/main`, /no main branch/],
    // The row names `main`, and the commit cannot be fetched.
    [`${mainTip}\trefs/heads/main`, /reservation I\/O unavailable/],
  ] as const) {
    const data: Record<string, string> = { ...base, "git ls-remote --heads origin": heads };
    const calls: string[] = [];
    await assert.rejects(
      prepareGitHubReservation(
        key,
        issueUrl,
        (cmd, args) => {
          const call = [cmd, ...args].join(" ");
          calls.push(call);
          return { ok: Object.hasOwn(data, call), stdout: data[call] };
        },
        noPrs,
      ),
      expected,
    );
    assert.deepEqual(
      calls.filter((call) => /^git (rev-parse|commit-tree|push)\b/.test(call)),
      [],
    );
  }
  await assert.rejects(
    prepareGitHubReservation(key, issueUrl, read, async () => ({
      label: "failed",
      exact: false,
      ok: false as const,
      reason: "unavailable",
    })),
    /PR list could not be read/,
  );
  await assert.rejects(
    prepareGitHubReservation(key, issueUrl, read, async () => ({
      ...(await noPrs()),
      prs: [
        { number: 1, url: "url", title: "closed", headRefName: "feature/gh-11-1", state: "CLOSED" },
      ],
    })),
    /already has a branch or a PR/,
  );
});

test("a quality issue gets no reservation while another one is unfinished or cannot be read", async () => {
  const noPrs = async () => ({ label: "fixture", exact: false, ok: true as const, prs: [] });
  const quality = { ...issue, labels: [{ name: "quality-harness" }] };
  const open = (label: string) =>
    `gh api repos/org/repo/issues?state=open&labels=${label}&per_page=100 --paginate --slurp`;
  const other = (id: number, category: string | null, ...names: string[]) => ({
    id,
    number: id - 100,
    labels: names.map((name) => ({ name })),
    status: category === null ? null : { category },
  });
  const base: Record<string, string> = {
    ...answers(),
    "gh api repos/org/repo/issues/1": JSON.stringify(quality),
    "git remote get-url --all origin": "https://github.com/org/repo.git",
    "git remote get-url --push --all origin": "https://github.com/org/repo.git",
    "git fetch --quiet --no-tags origin refs/heads/main": "",
    "git for-each-ref --format=%(refname) refs/heads": "",
    "git ls-remote --heads origin": `${mainTip}\trefs/heads/main`,
    [open("quality-bug")]: "[[]]",
    [open("quality-harness")]: "[[]]",
  };
  const prepare = async (delta: Record<string, string | undefined>) => {
    const data: Record<string, string | undefined> = { ...base, ...delta };
    const calls: string[] = [];
    const result = prepareGitHubReservation(
      key,
      issueUrl,
      (cmd, args) => {
        const call = [cmd, ...args].join(" ");
        calls.push(call);
        return { ok: data[call] !== undefined, stdout: data[call] };
      },
      noPrs,
    );
    return {
      error: await result.then(
        () => "",
        (error: Error) => error.message,
      ),
      calls,
    };
  };
  // Reaching the fetch of the parent means that the guard let the reservation through.
  const passed = `git fetch --quiet --no-tags origin ${mainTip}`;
  for (const delta of [
    {},
    { [open("quality-harness")]: JSON.stringify([[other(101, "started")]]) },
    {
      [open("quality-bug")]: JSON.stringify([
        [other(102, "backlog"), other(103, "planned", "held"), other(104, null)],
        [{ id: 105, number: 5, labels: [], pull_request: {} }],
      ]),
    },
    {
      "gh api repos/org/repo/issues/1": JSON.stringify(issue),
      [open("quality-bug")]: undefined,
    },
  ])
    assert.ok((await prepare(delta)).calls.includes(passed));
  for (const label of ["quality-bug", "quality-harness"]) {
    for (const [answer, expected] of [
      [JSON.stringify([[], [other(102, "started")]]), /quality issue 2 is still unfinished/],
      [JSON.stringify([[other(102, "planned", "verification-pending")]]), /is still unfinished/],
      [undefined, /./],
      ["[]", /unreadable unfinished quality issues/],
      ['{"message":"error"}', /unreadable unfinished quality issues/],
      [JSON.stringify([[{ id: 102, number: 2, labels: [] }]]), /unreadable issue status/],
      [JSON.stringify([[{ id: 102, number: 2, status: null }]]), /unreadable issue labels/],
    ] as const) {
      const result = await prepare({ [open(label)]: answer });
      assert.match(result.error, expected);
      assert.ok(!result.calls.includes(passed));
    }
  }
});

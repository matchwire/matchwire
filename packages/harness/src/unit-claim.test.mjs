// The claim CLI against throwaway repositories: a real `git` whose origin is a
// local bare repository, behind a wrapper that answers `remote get-url` with a
// github.com URL, and a stub `gh`. The reservation protocol itself is tested in
// github-unit.test.ts. These tests cover what the CLI adds: the key read from
// the URL, the saved record, and which option may use an existing record.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, worktreeFixture } from "./worktree-fixture.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "unit-claim.mjs");
const GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const API = "https://api.github.com/repos/acme/app";
const URL9 = "https://github.com/acme/app/issues/9";
const KEY = "github:10:109:9";
const BRANCH = "feature/gh-10-9";

/**
 * `gh` for one repository (id 10) and any issue n of it (id 100 + n), whose
 * author `login` has `permission`. Null makes that one read fail.
 */
const gh = (permission, { login = "reporter", labels = [] } = {}) => `#!/bin/sh
case "$2" in
  repos/acme/app/collaborators/*/permission) ${permission ? `echo ${permission}; exit 0` : "exit 1"} ;;
  repos/acme/app) body='{"id":10,"full_name":"acme/app"}'; id=10 ;;
  repos/acme/app/issues/*)
    n="\${2##*/}"; id=$((100 + n))
    body="{\\"id\\":$id,\\"number\\":$n,\\"repository_url\\":\\"${API}\\",\\"url\\":\\"${API}/issues/$n\\",\\"html_url\\":\\"https://github.com/acme/app/issues/$n\\",\\"labels\\":[]}" ;;
  repos/acme/app/pulls\\?*) echo "[]"; exit 0 ;;
  *) echo "gh stub: unexpected $*" >&2; exit 1 ;;
esac
case "$4" in *.user.login*) echo '${JSON.stringify({ login, labels })}'; exit 0 ;; esac
if [ "$3" = "--jq" ]; then echo "$id"; else echo "$body"; fi
`;

function seat(t) {
  const { root, repo } = worktreeFixture(t, "unit-claim-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const script = (name, text) => {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  };
  // `fault` is a line of shell that runs before the real git.
  const wrapGit = (fault = "") =>
    script(
      "git",
      `#!/bin/sh\n${fault}\ncase "$*" in "remote get-url "*) echo "https://github.com/acme/app.git"; exit 0 ;; esac\nexec ${GIT} "$@"\n`,
    );
  wrapGit();
  const authorHas = (permission, issue) => script("gh", gh(permission, issue));
  authorHas("write");
  const claim = (...args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, PATH: bin },
    });
  const record = join(repo, ".git", "matchwire", "claims", "gh-10-9.json");
  const onOrigin = () => git(repo, "ls-remote", "origin", `refs/heads/${BRANCH}`).split("\t")[0];
  return { repo, claim, record, onOrigin, wrapGit, authorHas };
}

const saved = (file) => JSON.parse(readFileSync(file, "utf8"));

test("without an option it names the unit and writes nothing", (t) => {
  const { claim, record, onOrigin } = seat(t);
  const named = claim(URL9);
  assert.equal(named.status, 0, named.stderr);
  assert.equal(named.stdout, `unit ${KEY}\nbranch ${BRANCH}\n`);
  assert.equal(onOrigin(), "");
  assert.equal(existsSync(record), false);
});

test("one reservation is published and recorded, and a second --reserve refuses it", (t) => {
  const { claim, record, onOrigin } = seat(t);
  const first = claim(URL9, "--reserve");
  assert.equal(first.status, 0, first.stderr);
  const tip = onOrigin();
  assert.match(tip, /^[0-9a-f]{40}$/);
  assert.match(first.stdout, new RegExp(`^tip ${tip}$`, "m"));
  // The shape `mw-worktree-create --owned` reads.
  const { attempt, expected } = saved(record);
  assert.equal(expected, tip);
  assert.deepEqual([attempt.key, attempt.issueUrl, attempt.sha], [KEY, URL9, tip]);

  const second = claim(URL9, "--reserve");
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already holds a reservation/);
  assert.equal(onOrigin(), tip);
});

test("an issue whose author GitHub does not confirm as a writer is never reserved", (t) => {
  const { claim, record, onOrigin, authorHas } = seat(t);
  for (const permission of ["read", "none", null]) {
    authorHas(permission);
    const refused = claim(URL9, "--reserve");
    assert.equal(refused.status, 1, String(permission));
    assert.match(refused.stderr, /does not confirm that the author, reporter, can write/);
    assert.equal(onOrigin(), "");
    assert.equal(existsSync(record), false);
  }
  authorHas("admin");
  assert.equal(claim(URL9, "--reserve").status, 0);
});

test("an issue by github-actions[bot] is reserved only with the label main-red, and no other bot is", (t) => {
  const { claim, record, onOrigin, authorHas } = seat(t);
  const bot = "github-actions[bot]";
  for (const issue of [
    { login: bot },
    { login: bot, labels: ["bug"] },
    { login: bot, labels: ["main-reds"] },
    { login: "github-actions", labels: ["main-red"] },
    { login: "renovate[bot]", labels: ["main-red"] },
    { login: "reporter", labels: ["main-red"] },
  ]) {
    authorHas("none", issue);
    const refused = claim(URL9, "--reserve");
    assert.equal(refused.status, 1, JSON.stringify(issue));
    assert.match(refused.stderr, /does not confirm that the author, .+, can write/);
    assert.equal(onOrigin(), "");
    assert.equal(existsSync(record), false);
  }
  authorHas(null, { login: bot, labels: ["bug", "main-red"] });
  const reserved = claim(URL9, "--reserve");
  assert.equal(reserved.status, 0, reserved.stderr);
});

test("a branch that another driver published is refused", (t) => {
  const { repo, claim, record, onOrigin } = seat(t);
  git(repo, "push", "origin", `main:refs/heads/${BRANCH}`);
  const taken = onOrigin();
  const refused = claim(URL9, "--reserve");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already has a branch or a PR/);
  assert.equal(onOrigin(), taken);
  assert.equal(existsSync(record), false);
  assert.match(claim(URL9, "--resume").stderr, /holds no reservation/);
});

test("losing the race to publish leaves no record", (t) => {
  const { claim, record, wrapGit } = seat(t);
  // The other driver's branch lands between the checks and this push.
  wrapGit(
    `if [ "$1" = push ]; then ${GIT} push --quiet origin main:refs/heads/${BRANCH} 2>/dev/null; fi`,
  );
  const lost = claim(URL9, "--reserve");
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /another driver reserved this unit first/);
  assert.equal(existsSync(record), false);
});

test("--resume publishes the same reservation when the first push never arrived", (t) => {
  const { claim, record, onOrigin, wrapGit } = seat(t);
  wrapGit('if [ "$1" = push ]; then exit 1; fi');
  const failed = claim(URL9, "--reserve");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /did not confirm the reservation \(absent\); retry with --resume/);
  const { attempt, expected } = saved(record);
  assert.equal(expected, null);

  wrapGit();
  const resumed = claim(URL9, "--resume");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(onOrigin(), attempt.sha);
  assert.equal(saved(record).expected, attempt.sha);
});

test("--resume follows the owner's later commits, and never republishes a branch that is gone", (t) => {
  const { repo, claim, record, onOrigin } = seat(t);
  claim(URL9, "--reserve");
  git(repo, "fetch", "origin", BRANCH);
  git(repo, "switch", "--detach", "FETCH_HEAD");
  git(repo, "commit", "--allow-empty", "-s", "-m", "docs: draft the plan");
  git(repo, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
  const tip = onOrigin();
  const resumed = claim(URL9, "--resume");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(saved(record).expected, tip);

  git(repo, "push", "origin", `:refs/heads/${BRANCH}`);
  const gone = claim(URL9, "--resume");
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /owner changed or missing/);
  assert.equal(onOrigin(), "");
});

test("anything but one issue URL and one known option is usage", (t) => {
  const { claim, onOrigin } = seat(t);
  for (const args of [
    [],
    [KEY],
    ["https://github.com/acme/app/pull/9"],
    ["https://github.com/acme/app/labels/bug"],
    [`${URL9}#issuecomment-1`],
    [URL9, "--take"],
    [URL9, "--reserve", "--resume"],
  ]) {
    const refused = claim(...args);
    assert.equal(refused.status, 2, args.join(" "));
    assert.match(refused.stderr, /^usage: mw-unit-claim /);
  }
  assert.equal(onOrigin(), "");
});

// Acceptance tests for open-stack.mjs (docs/decisions/0150): every layer is
// opened as a draft on the default branch, upper layers are retargeted onto
// their parents only after Railway has recorded an environment for every
// layer, and the stack is formed last; a layer whose environment never comes
// is named without holding the stack back. The previews' names come from the
// repository's own environments, and a repository without previews has nothing
// to wait for.
//
// The ORDER is the property under test — a layer opened on its parent is the
// one Railway clones incompletely — so `gh` and `git` are stubbed via PATH,
// every invocation is appended to $OPEN_STACK_TEST_LOG with its argv
// boundaries visible, and the assertions read that log.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "open-stack.mjs");

const logArgv = (name) => `printf '${name}' >> "$OPEN_STACK_TEST_LOG"
for a in "$@"; do printf ' <%s>' "$a" >> "$OPEN_STACK_TEST_LOG"; done
printf '\\n' >> "$OPEN_STACK_TEST_LOG"`;

// `gh api -X <method> <path> …`: PR creation numbers PRs 101, 102, … in call
// order; the deployments query answers empty for the first
// $OPEN_STACK_TEST_EMPTY_POLLS calls (forever when it is "never") and with one
// deployment after that. $OPEN_STACK_TEST_EXISTING="<branch>=<n>=<base>" makes
// that branch already have an open PR. $OPEN_STACK_TEST_ENVIRONMENTS is the
// repository's environment names, one a line, served in pages; the
// first $OPEN_STACK_TEST_UNREAD_LISTS reads of the list fail (every one when it
// is "all").
const GH_STUB = `#!/bin/sh
${logArgv("gh")}
dir="$OPEN_STACK_TEST_DIR"
case "$1" in
  repo) printf 'o/r\\n' ;;
  api)
    path="$4"
    case "$path" in
      repos/o/r) printf '{"default_branch":"main"}\\n' ;;
      repos/o/r/pulls\\?state=open*)
        spec="\${OPEN_STACK_TEST_EXISTING:-}"
        branch="\${spec%%=*}"; rest="\${spec#*=}"
        if [ -n "$spec" ] && [ "$path" = "repos/o/r/pulls?state=open&per_page=1&head=o%3A$(printf '%s' "$branch" | sed 's#/#%2F#g')" ]; then
          printf '[{"number":%s,"base":{"ref":"%s"}}]\\n' "\${rest%%=*}" "\${rest#*=}"
        else
          printf '[]\\n'
        fi
        ;;
      repos/o/r/pulls)
        if [ -n "\${OPEN_STACK_TEST_FAIL_CREATE:-}" ]; then exit 1; fi
        n=$(cat "$dir/next" 2>/dev/null || echo 101)
        echo $((n + 1)) > "$dir/next"
        printf '{"number":%s}\\n' "$n"
        ;;
      repos/o/r/environments\\?*)
        lists=$(( $(cat "$dir/lists" 2>/dev/null || echo 0) + 1 ))
        echo "$lists" > "$dir/lists"
        unread="\${OPEN_STACK_TEST_UNREAD_LISTS:-0}"
        if [ "$unread" = all ] || [ "$lists" -le "$unread" ]; then exit 1; fi
        page="\${path##*&page=}"; size="\${path#*per_page=}"; size="\${size%%&*}"
        printf '%s\\n' "$OPEN_STACK_TEST_ENVIRONMENTS" |
          awk -v from="$(( (page - 1) * size ))" -v size="$size" '
            BEGIN { printf "{\\"environments\\":[" }
            NR > from && NR <= from + size { printf "%s{\\"name\\":\\"%s\\"}", (NR > from + 1 ? "," : ""), $0 }
            END { print "]}" }'
        ;;
      repos/o/r/deployments*)
        calls=$(( $(cat "$dir/polls" 2>/dev/null || echo 0) + 1 ))
        echo "$calls" > "$dir/polls"
        if [ "\${OPEN_STACK_TEST_EMPTY_POLLS:-0}" = "never" ] || [ "$calls" -le "\${OPEN_STACK_TEST_EMPTY_POLLS:-0}" ]; then
          printf '[]\\n'
        else
          printf '[{"id":1}]\\n'
        fi
        ;;
      *) printf '{}\\n' ;;
    esac
    ;;
esac
`;

const GIT_STUB = `#!/bin/sh
${logArgv("git")}
case "$1" in
  push) if [ -n "\${OPEN_STACK_TEST_FAIL_PUSH:-}" ]; then exit 1; fi ;;
  log)
    case "$3" in
      --format=%s) printf 'feat(x): the %s layer\\n' "$4" ;;
      *) printf '' ;;
    esac
    ;;
esac
`;

function harness(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "open-stack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [name, body] of [
    ["gh", GH_STUB],
    ["git", GIT_STUB],
  ]) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  return (...args) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        OPEN_STACK_TEST_DIR: dir,
        OPEN_STACK_TEST_LOG: log,
        MW_OPEN_STACK_POLL_MS: "1",
        MW_OPEN_STACK_WAIT_MS: "60000",
        OPEN_STACK_TEST_ENVIRONMENTS: "matchwire-dev / matchwire-pr-1000",
        ...env,
      },
    });
    return { ...result, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
  };
}

const creates = (calls) =>
  calls.filter((line) => line.startsWith("gh <api> <-X> <POST> <repos/o/r/pulls>"));
const retargets = (calls) => calls.filter((line) => line.startsWith("gh <api> <-X> <PATCH>"));
const indexOf = (calls, prefix) => calls.findIndex((line) => line.startsWith(prefix));
const lastIndexOf = (calls, prefix) => calls.findLastIndex((line) => line.startsWith(prefix));
const LINK = "gh <stack> <link>";
const POLL = "gh <api> <-X> <GET> <repos/o/r/deployments";
const LIST = "gh <api> <-X> <GET> <repos/o/r/environments";
const asked = (calls) => [
  ...new Set(
    calls
      .filter((line) => line.startsWith(POLL))
      .map((line) => decodeURIComponent(/environment=([^>]*)>/.exec(line)[1])),
  ),
];

test("opens every layer as a draft on the default branch, then retargets and links", (t) => {
  const run = harness(t);
  const { status, calls, stdout } = run("feature/a", "feature/a-l2", "feature/a-l3");
  assert.equal(status, 0, stdout);
  assert.ok(
    calls.includes("git <push> <--atomic> <-u> <origin> <feature/a> <feature/a-l2> <feature/a-l3>"),
  );
  const opened = creates(calls);
  assert.equal(opened.length, 3);
  for (const [index, branch] of ["feature/a", "feature/a-l2", "feature/a-l3"].entries()) {
    assert.ok(opened[index].includes(`<head=${branch}> <-f> <base=main>`), opened[index]);
    assert.ok(opened[index].includes("<-F> <draft=true>"), opened[index]);
  }
  assert.ok(opened[0].includes("<title=feat(x): the feature/a layer>"));
  assert.ok(opened[1].includes("<body=Stacked on #101.>"));
  assert.ok(opened[2].includes("<body=Stacked on #102.>"));
  assert.deepEqual(retargets(calls), [
    "gh <api> <-X> <PATCH> <repos/o/r/pulls/102> <-f> <base=feature/a>",
    "gh <api> <-X> <PATCH> <repos/o/r/pulls/103> <-f> <base=feature/a-l2>",
  ]);
  assert.ok(calls.includes("gh <stack> <link> <--open> <101> <102> <103>"));
  assert.equal(
    indexOf(calls, "gh <api> <-X> <POST> <repos/o/r/issues"),
    -1,
    "no hold without --hold",
  );
});

test("retargets and links only after every layer's Railway environment is recorded", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_EMPTY_POLLS: "4" });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  const lastPoll = lastIndexOf(calls, POLL);
  assert.ok(indexOf(calls, "gh <api> <-X> <PATCH>") > lastPoll, "retarget after the last poll");
  assert.ok(indexOf(calls, LINK) > lastPoll, "link after the last poll");
  assert.ok(
    calls.filter((line) => line.startsWith(POLL)).length >= 5,
    "it kept polling while empty",
  );
  assert.match(calls[lastPoll], /environment=matchwire-dev%20%2F%20matchwire-pr-10[12]>/);
  assert.match(stdout, /cloned an environment for every layer/);
});

test("a layer that never gets an environment is named and the stack is formed anyway", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_EMPTY_POLLS: "never", MW_OPEN_STACK_WAIT_MS: "50" });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.match(stdout, /no Railway environment after \d+ s for #101 #102 — stacking anyway/);
  assert.equal(retargets(calls).length, 1);
  assert.ok(calls.includes("gh <stack> <link> <--open> <101> <102>"));
});

test("the previews are awaited under the name that the repository's environments have", (t) => {
  // Three empty answers: both layers once, and the first again.
  const run = harness(t, {
    OPEN_STACK_TEST_ENVIRONMENTS: "shop / production\nshop / storefront-pr-7",
    OPEN_STACK_TEST_EMPTY_POLLS: "3",
  });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.deepEqual(asked(calls), ["shop / storefront-pr-101", "shop / storefront-pr-102"]);
  assert.match(stdout, /cloned an environment for every layer/);
  assert.ok(calls.filter((line) => line.startsWith(POLL)).length >= 5, "it waited for both");
  assert.ok(indexOf(calls, LINK) > lastIndexOf(calls, POLL), "link after the last poll");
});

test("a preview on a later page is found, under any of several names", (t) => {
  const others = Array.from({ length: 100 }, (_, i) => `env-${i}`);
  const run = harness(t, {
    OPEN_STACK_TEST_ENVIRONMENTS: [...others, "old / web-pr-1", "new / web-pr-2"].join("\n"),
    OPEN_STACK_TEST_EMPTY_POLLS: "1",
  });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.equal(calls.filter((line) => line.startsWith(LIST)).length, 2, "two pages, read once");
  // The old name answers empty for the first layer, so the new one is asked.
  assert.deepEqual(asked(calls), ["old / web-pr-101", "new / web-pr-101", "old / web-pr-102"]);
});

test("a repository without previews is not waited for", (t) => {
  // The other names carry a number or the form in part, and none is a preview.
  // A helper that waited here would outlast the two minutes a run has.
  const run = harness(t, {
    OPEN_STACK_TEST_ENVIRONMENTS: "shop / production\nshop / pr-aaf0e3-12\nstorefront-pr-7",
    OPEN_STACK_TEST_EMPTY_POLLS: "never",
    MW_OPEN_STACK_WAIT_MS: "600000",
  });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.match(stdout, /o\/r has no Railway preview — stacking without a wait/);
  assert.doesNotMatch(stdout, /no Railway environment after|cloned an environment/);
  assert.deepEqual(asked(calls), []);
  assert.equal(calls.filter((line) => line.startsWith(LIST)).length, 1);
  assert.equal(retargets(calls).length, 1);
  assert.ok(calls.includes("gh <stack> <link> <--open> <101> <102>"));
});

test("a list of environments that cannot be read is no answer: the layers are reported", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_UNREAD_LISTS: "all", MW_OPEN_STACK_WAIT_MS: "50" });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.match(stdout, /no Railway environment after \d+ s for #101 #102 — stacking anyway/);
  assert.doesNotMatch(stdout, /has no Railway preview/);
  assert.ok(calls.includes("gh <stack> <link> <--open> <101> <102>"));
});

test("a list of environments that cannot be read at first is asked again", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_UNREAD_LISTS: "2" });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.equal(calls.filter((line) => line.startsWith(LIST)).length, 3);
  assert.match(stdout, /cloned an environment for every layer/);
});

test("--hold labels the bottom layer right after opening it, before any poll", (t) => {
  const run = harness(t);
  const { status, calls, stdout } = run("--hold", "feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  const label = indexOf(calls, "gh <api> <-X> <POST> <repos/o/r/issues/101/labels>");
  assert.ok(label > -1, "the bottom layer is labelled");
  assert.ok(calls[label].endsWith("<-f> <labels[]=do-not-merge>"));
  assert.ok(label < indexOf(calls, POLL));
  assert.equal(
    calls.filter((line) => line.includes("/labels>")).length,
    1,
    "only the bottom layer",
  );
});

test("a re-run keeps open PRs and retargets one left on the default branch", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_EXISTING: "feature/a-l2=77=main" });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.equal(creates(calls).length, 1);
  assert.deepEqual(retargets(calls), [
    "gh <api> <-X> <PATCH> <repos/o/r/pulls/77> <-f> <base=feature/a>",
  ]);
  assert.ok(calls.includes("gh <stack> <link> <--open> <101> <77>"));
});

test("an open layer already on its parent is not retargeted", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_EXISTING: "feature/a-l2=77=feature/a" });
  const { status, calls, stdout } = run("feature/a", "feature/a-l2");
  assert.equal(status, 0, stdout);
  assert.deepEqual(retargets(calls), []);
});

test("a failed push opens nothing", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_FAIL_PUSH: "1" });
  const { status, calls, stderr } = run("feature/a", "feature/a-l2");
  assert.equal(status, 1);
  assert.match(stderr, /git push failed/);
  assert.equal(creates(calls).length, 0);
  assert.equal(indexOf(calls, LINK), -1);
});

test("a failed open stops before any stack is formed and names what was opened", (t) => {
  const run = harness(t, { OPEN_STACK_TEST_FAIL_CREATE: "1" });
  const { status, calls, stderr } = run("feature/a", "feature/a-l2");
  assert.equal(status, 1);
  assert.match(stderr, /opening feature\/a failed — layers opened so far: none/);
  assert.equal(indexOf(calls, LINK), -1);
});

test("fewer than two layers, or a stray flag, is a usage error that touches nothing", (t) => {
  const run = harness(t);
  for (const args of [["feature/a"], ["--hold", "feature/a"], ["feature/a", "--open"]]) {
    const { status, calls } = run(...args);
    assert.equal(status, 2, args.join(" "));
    assert.deepEqual(calls, []);
  }
});

test("with neither REPO nor GH_REPO, harness.config.mjs's `repository` is the repository and `gh repo view` is not asked; the env wins over it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "open-stack-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "harness.config.mjs"), 'export default { repository: "o/r" };\n');
  const byConfig = harness(t, { MW_REPO_ROOT: root })("feature/a", "feature/a-l2");
  assert.equal(byConfig.status, 0, byConfig.stderr);
  assert.equal(creates(byConfig.calls).length, 2);
  assert.equal(indexOf(byConfig.calls, "gh <repo> <view>"), -1, byConfig.calls.join("\n"));
  assert.ok(
    byConfig.calls.some((line) => line.includes("<repos/o/r>")),
    byConfig.calls.join("\n"),
  );
  // No config: `gh repo view` answers, as before.
  const byView = harness(t)("feature/a", "feature/a-l2");
  assert.equal(byView.status, 0, byView.stderr);
  assert.equal(indexOf(byView.calls, "gh <repo> <view>"), 0, byView.calls.join("\n"));
  // The env first: the stub knows only o/r, so the run fails on the payload —
  // after asking for the env's repository, never the file's.
  const envWins = harness(t, { MW_REPO_ROOT: root, REPO: "other/name" })(
    "feature/a",
    "feature/a-l2",
  );
  assert.equal(
    indexOf(envWins.calls, "gh <api> <-X> <GET> <repos/other/name>"),
    0,
    envWins.calls.join("\n"),
  );
  assert.ok(!envWins.calls.some((line) => line.includes("repos/o/r")), envWins.calls.join("\n"));
});

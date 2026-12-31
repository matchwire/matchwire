import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { admitLocal } from "./testing/quality-admission";
import { finishDiagnosis, newDiagnosis } from "./testing/quality-diagnosis";
import { newQualityRecord } from "./testing/quality-record";
import { diagnoseRevisions } from "./testing/quality-revisions";

const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const owners: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const owned of owners.splice(0)) rmSync(owned, { recursive: true, force: true });
});

/** A fixture-owned directory, a git bound to one repository in it, and a recording git first on PATH. */
function fixture() {
  const owned = mkdtempSync(join(tmpdir(), "quality-revisions-reuse-only-"));
  owners.push(owned);
  const bin = join(owned, "bin"),
    calls = join(owned, "git-calls");
  mkdirSync(bin);
  // The real git, after one line per call: the arguments diagnoseRevisions passed.
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nexec "${realGit}" "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const gitAt =
    (repository: string) =>
    (...args: string[]) =>
      execFileSync(
        realGit,
        [
          "-C",
          repository,
          "-c",
          "user.name=Quality",
          "-c",
          "user.email=quality@example.invalid",
          ...args,
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          // Never the caller's GIT_DIR or index: the fixture's repositories are the only ones written.
          env: { PATH: process.env.PATH, HOME: owned },
        },
      ).trim();
  return {
    owned,
    gitAt,
    record: () => vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`),
    recorded: () =>
      existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [],
  };
}

/** A completed trial discovered at `sourceSha`, and the settled diagnosis an earlier run saved at `mainSha`. */
function settledTrial(owned: string, sourceSha: string, mainSha: string) {
  const record = newQualityRecord({
    sourceSha,
    executionSha: sourceSha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "reuse-only-fixture", job: "mcp", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic settled trial",
    untested: [],
  });
  record.termination = "completed";
  const input = join(owned, "record.json");
  writeFileSync(input, JSON.stringify(record));
  const admission = admitLocal(input);
  const passed = (sha: string) => ({
    sha,
    status: "passed" as const,
    completedChecks: 1,
    violations: [],
    usage: { kind: "unknown" as const },
  });
  const existing = newDiagnosis(
    admission,
    `${admission.occurrence}-${admission.evidence.digest.slice(7, 23)}.json`,
    false,
  );
  existing.mainSha = existing.resolvedMainSha = mainSha;
  existing.attempts = [
    { revision: "source", result: passed(sourceSha) },
    { revision: "main", result: passed(mainSha) },
  ];
  return { admission, existing: finishDiagnosis(existing) };
}

it("reuse-only reuses a settled diagnosis whose source commit exists nowhere, and names that commit to no git call", async () => {
  const { owned, gitAt, record, recorded } = fixture();
  const repository = join(owned, "origin");
  mkdirSync(repository);
  const git = gitAt(repository);
  git("init", "--quiet", "--initial-branch=main");
  git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "Synthetic earlier main");
  git("remote", "add", "origin", repository);
  const earlierMain = git("rev-parse", "HEAD");
  // Main moved by documentation alone since the earlier diagnosis: the one cross-run reuse there is.
  mkdirSync(join(repository, "docs"));
  writeFileSync(join(repository, "docs", "quality-fixture.md"), "Synthetic documentation\n");
  git("add", "docs/quality-fixture.md");
  git("commit", "--quiet", "--no-gpg-sign", "-m", "Synthetic documentation change");
  const main = git("rev-parse", "HEAD");
  // Squashed away, restacked or simply never fetched: no repository holds this commit.
  const sourceSha = "a".repeat(40);
  const { admission, existing } = settledTrial(owned, sourceSha, earlierMain);
  expect(existing).toMatchObject({ classification: "no_violation", pending: "none" });
  record();

  const result = await diagnoseRevisions(admission, {
    repository,
    directory: join(owned, "evidence"),
    databaseUrl: "postgresql://synthetic:synthetic-secret@127.0.0.1:1/mw_test_reuse_only",
    temporaryParent: owned,
    existing,
    reuseOnly: true,
  });

  expect(result.reused).toBe(true);
  expect(result.diagnosis).toMatchObject({
    classification: "no_violation",
    pending: "none",
    sourceSha,
    mainSha: earlierMain,
    resolvedMainSha: main,
  });
  const calls = recorded();
  expect(calls.map((line) => line.split(" ")[2])).toEqual([
    "fetch",
    "rev-parse",
    "merge-base",
    "diff-tree",
    "diff-tree",
  ]);
  expect(calls.filter((line) => line.includes(sourceSha))).toEqual([]);
}, 60_000);

it("reuse-only on a depth-1 clone that lacks the source commit concludes nothing reused and leaves the clone as shallow as it was", async () => {
  const { owned, gitAt, record, recorded } = fixture();
  const origin = join(owned, "origin"),
    repository = join(owned, "clone");
  mkdirSync(origin);
  const upstream = gitAt(origin);
  upstream("init", "--quiet", "--initial-branch=main");
  // The origin serves a commit asked for by name, as GitHub does. A protocol v0 origin
  // without this refuses the unfixed fetch of the source commit, the clone never deepens,
  // and this test would guard nothing: the probe clone below fails first in that case.
  upstream("config", "uploadpack.allowAnySHA1InWant", "true");
  for (const day of ["one", "two", "three"])
    upstream("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", `Synthetic day ${day}`);
  const earlierMain = upstream("rev-parse", "HEAD~1");
  execFileSync(
    realGit,
    ["clone", "--quiet", "--depth", "1", "--no-checkout", `file://${origin}`, repository],
    { stdio: "ignore", env: { PATH: process.env.PATH, HOME: owned } },
  );
  const git = gitAt(repository);
  // The fixture proves its own premise: the origin hands the named commit to a shallow clone.
  const probe = join(owned, "probe");
  execFileSync(
    realGit,
    ["clone", "--quiet", "--depth", "1", "--no-checkout", `file://${origin}`, probe],
    { stdio: "ignore", env: { PATH: process.env.PATH, HOME: owned } },
  );
  gitAt(probe)("fetch", "--quiet", "origin", earlierMain);
  expect(gitAt(probe)("rev-list", "--count", "--all", earlierMain)).toBe("3");
  // A commit fetched by name lands under FETCH_HEAD, not under a ref, so the ref walk alone
  // (`rev-list --all`) cannot see the clone deepen: the object store and the commit itself can.
  const holds = (sha: string) => {
    try {
      git("cat-file", "-e", `${sha}^{commit}`);
      return true;
    } catch {
      return false;
    }
  };
  const shape = () => ({
    shallow: readFileSync(join(repository, ".git", "shallow"), "utf8"),
    commits: git("rev-list", "--count", "--all"),
    objects: git("count-objects", "-v"),
    source: holds(earlierMain),
  });
  const before = shape();
  expect(before).toMatchObject({ commits: "1", source: false });
  // Yesterday's trial: discovered at yesterday's main, diagnosed against it, absent from today's depth-1 checkout.
  const { admission, existing } = settledTrial(owned, earlierMain, earlierMain);
  record();

  const result = await diagnoseRevisions(admission, {
    repository,
    directory: join(owned, "evidence"),
    databaseUrl: "postgresql://synthetic:synthetic-secret@127.0.0.1:1/mw_test_reuse_only",
    temporaryParent: owned,
    existing,
    reuseOnly: true,
  });

  expect(result.reused).toBe(false);
  expect(result.diagnosis.pending).toBe("revision");
  expect(shape()).toEqual(before);
  expect(recorded().map((line) => line.split(" ")[2])).toEqual([
    "fetch",
    "rev-parse",
    "merge-base",
  ]);
}, 60_000);

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { admitLocal } from "./testing/quality-admission";
import { diagnosisSchema } from "./testing/quality-diagnosis";
import { newQualityRecord } from "./testing/quality-record";
import { diagnoseRevisions } from "./testing/quality-revisions";

const owned = mkdtempSync(join(tmpdir(), "quality-revisions-cleanup-"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(owned, { recursive: true, force: true });
});

it("a checkout that cannot be removed leaves cleanup pending, and stderr names the step and what it said", async () => {
  const repository = join(owned, "origin"),
    bin = join(owned, "bin"),
    runs = join(owned, "runs");
  for (const directory of [repository, bin, runs]) mkdirSync(directory);
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const git = (...args: string[]) =>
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
        // Never the caller's GIT_DIR or index: this repository is the only one written.
        env: { PATH: process.env.PATH, HOME: owned },
      },
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "Synthetic source");
  git("remote", "add", "origin", repository);
  const source = git("rev-parse", "HEAD");
  // The real git, except that it refuses to remove a checkout; a pnpm that knows its store
  // and can install nothing, so the setup fails with the checkout already made.
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nif [ "$3" = worktree ] && [ "$4" = remove ]; then exit 1; fi\nexec "${realGit}" "$@"\n`,
  );
  writeFileSync(
    join(bin, "pnpm"),
    `#!/bin/sh\nif [ "$1" = store ]; then echo "${join(owned, "store")}"; exit 0; fi\nexit 1\n`,
  );
  for (const tool of ["git", "pnpm"]) chmodSync(join(bin, tool), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  const record = newQualityRecord({
    sourceSha: source,
    executionSha: source,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "cleanup-fixture", job: "mcp", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic cleanup failure",
    untested: [],
  });
  record.termination = "completed";
  const input = join(owned, "record.json");
  writeFileSync(input, JSON.stringify(record));
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });

  const { diagnosis } = await diagnoseRevisions(admitLocal(input), {
    repository,
    directory: join(owned, "evidence"),
    databaseUrl: "postgresql://synthetic:synthetic-secret@127.0.0.1:1/mw_test_cleanup_clone",
    temporaryParent: runs,
  });

  expect(stderr.filter((line) => line.startsWith("quality-revisions cleanup pending"))).toEqual([
    "quality-revisions cleanup pending at worktree: command-unavailable\n",
  ]);
  // The diagnosis is the artifact it was: the same strict shape, saying only that cleanup is pending.
  expect(diagnosisSchema.parse(diagnosis)).toEqual(diagnosis);
  const [kept] = readdirSync(runs);
  expect(diagnosis).toMatchObject({ pending: "cleanup", cleanupParent: join(runs, kept ?? "") });
  expect(readdirSync(join(runs, kept ?? ""))).toEqual(["source"]);
}, 60_000);

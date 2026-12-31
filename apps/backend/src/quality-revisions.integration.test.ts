import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { baseDatabaseUrl, createTestDb } from "@matchwire/db/testing";
import { admitLocal, summarizeReplay } from "./testing/quality-admission";
import { loadDiagnosis } from "./testing/quality-diagnosis";
import { diagnoseRevisions } from "./testing/quality-revisions";
import { recordSchema } from "./testing/quality-record";
import { writerFixture } from "./testing/quality-writer-fixture";

it("runs actual historical MCP code in detached checkouts, retains bounded diagnosis and cleans every owner", async () => {
  const observer = await createTestDb();
  let fixture: ReturnType<typeof writerFixture> | undefined;
  try {
    fixture = writerFixture();
    const { parent, discovery, input } = fixture;
    const origin = fixture.repository,
      runs = join(parent, "runs"),
      store = fixture.directory;
    mkdirSync(runs);
    const git = (args: string[], input?: string) =>
      execFileSync(
        "git",
        [
          "-C",
          origin,
          "-c",
          "user.name=Quality",
          "-c",
          "user.email=quality@example.invalid",
          ...args,
        ],
        {
          encoding: "utf8",
          input,
          timeout: 15_000,
          env: { ...process.env, GIT_INDEX_FILE: join(parent, "index") },
          stdio: ["pipe", "pipe", "ignore"],
        },
      ).trim();
    const base = git(["rev-parse", `${discovery}^`]);
    const repairedMain = git([
      "commit-tree",
      git(["rev-parse", `${base}^{tree}`]),
      "-p",
      discovery,
      "-m",
      "Synthetic corrected readback",
    ]);
    git(["update-ref", "refs/heads/main", repairedMain]);
    git(["remote", "set-url", "origin", origin]);
    const record = recordSchema.parse(JSON.parse(readFileSync(input, "utf8")));
    // A second original action must survive repair replay; a minimized prefix cannot pass.
    const second = structuredClone(record.operations[0]!);
    second.action.bindings[0]!.ref.name = "B";
    record.operations.push(second);
    record.termination = "completed";
    writeFileSync(input, JSON.stringify(record));
    const namespaces: string[] = [];
    const options = {
      repository: origin,
      directory: store,
      databaseUrl: baseDatabaseUrl(),
      temporaryParent: runs,
      onNamespace: (p: string) => namespaces.push(p),
    };
    const result = await diagnoseRevisions(admitLocal(input), options);
    expect(result.diagnosis).toMatchObject({
      classification: "repaired",
      pending: "none",
      sourceSha: discovery,
      mainSha: repairedMain,
      cleanupParent: null,
      frequency: { violations: 0, attempts: 3 },
    });
    expect(
      result.diagnosis.attempts.map((a) => [a.revision, a.result.sha, a.result.status]),
    ).toEqual([
      ["source", discovery, "violation"],
      ["main", repairedMain, "passed"],
      ["main", repairedMain, "passed"],
      ["main", repairedMain, "passed"],
    ]);
    expect(result.diagnosis.attempts.map((a) => a.result.completedChecks)).toEqual([2, 2, 2, 2]);
    expect(result.diagnosis.attempts[0]?.result.violations).toEqual([
      { operation: 0, contract: "job-owned" },
      { operation: 1, contract: "job-owned" },
    ]);
    const saved = JSON.parse(
      readFileSync(join(store, `${record.artifactId}-${repairedMain}-2.json`), "utf8"),
    );
    const replay = { record: saved.record, cleanup: "passed" };
    expect(summarizeReplay(record, replay, repairedMain)).toMatchObject({
      status: "passed",
      completedChecks: 2,
      violations: [],
    });
    const shortened = structuredClone(replay);
    shortened.record.operations.pop();
    expect(summarizeReplay(record, shortened, repairedMain).status).toBe("untested");
    expect(() => summarizeReplay(record, replay, discovery)).toThrow("replay-revision-mismatch");
    expect(result.path).not.toBeNull();
    expect(loadDiagnosis(result.path!)).toEqual(result.diagnosis);
    expect(readdirSync(runs)).toEqual([]);
    expect(git(["worktree", "list", "--porcelain"])).not.toContain("quality-revisions-");
    expect(namespaces).toHaveLength(4);
    for (const prefix of namespaces) {
      const pattern = `${prefix.replaceAll("_", "\\_")}%`;
      expect(
        (
          await observer.pool.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [
            pattern,
          ])
        ).rows,
      ).toEqual([]);
      expect(
        (
          await observer.pool.query("SELECT pid FROM pg_stat_activity WHERE datname LIKE $1", [
            pattern,
          ])
        ).rows,
      ).toEqual([]);
    }
    git(["read-tree", repairedMain]);
    const documentation = git(
      ["hash-object", "-w", "--stdin"],
      "Synthetic documentation-only change",
    );
    git([
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${documentation},docs/quality-fixture.md`,
    ]);
    const docsMain = git([
      "commit-tree",
      git(["write-tree"]),
      "-p",
      repairedMain,
      "-m",
      "Synthetic documentation change",
    ]);
    git(["update-ref", "refs/heads/main", docsMain]);
    const reused = await diagnoseRevisions(admitLocal(input), {
      ...options,
      existing: result.diagnosis,
    });
    expect(reused.reused).toBe(true);
    expect(reused.diagnosis).toMatchObject({ mainSha: repairedMain, resolvedMainSha: docsMain });
    expect(namespaces).toHaveLength(4);
    const missingFile = join(parent, "missing.json");
    writeFileSync(
      missingFile,
      JSON.stringify({ ...record, sourceSha: "a".repeat(40), executionSha: "a".repeat(40) }),
    );
    const missing = admitLocal(missingFile);
    expect((await diagnoseRevisions(missing, options)).diagnosis.pending).toBe("revision");
    const stop = new AbortController();
    stop.abort();
    expect(
      (await diagnoseRevisions(admitLocal(input), { ...options, signal: stop.signal })).diagnosis
        .pending,
    ).toBe("deadline");
    expect(readdirSync(runs)).toEqual([]);
    git(["read-tree", "--empty"]);
    const unavailable = git([
      "commit-tree",
      git(["write-tree"]),
      "-p",
      docsMain,
      "-m",
      "Synthetic unavailable setup",
    ]);
    git(["update-ref", "refs/heads/main", unavailable]);
    const unavailableFile = join(parent, "unavailable.json");
    writeFileSync(
      unavailableFile,
      JSON.stringify({ ...record, sourceSha: unavailable, executionSha: unavailable }),
    );
    expect((await diagnoseRevisions(admitLocal(unavailableFile), options)).diagnosis.pending).toBe(
      "setup",
    );
    expect(readdirSync(runs)).toEqual([]);
    const retainedBytes = readdirSync(store).reduce(
      (sum, file) => sum + statSync(join(store, file)).size,
      0,
    );
    console.log(
      JSON.stringify({
        discovery,
        main: repairedMain,
        originalDigest: admitLocal(input).evidence.digest,
        operations: record.operations.length,
        checks: result.diagnosis.attempts.map((a) => a.result.completedChecks),
        outcomes: result.diagnosis.attempts.map((a) => a.result.status),
        retainedBytes,
        namespaces: namespaces.length,
        cleanup: "passed",
      }),
    );
    expect(retainedBytes).toBeLessThan(64 * 1024 * 1024);
    expect(readFileSync(input, "utf8")).toBe(JSON.stringify(record));
  } finally {
    await observer.drop();
    if (fixture) rmSync(fixture.parent, { recursive: true, force: true });
  }
}, 1_800_000);

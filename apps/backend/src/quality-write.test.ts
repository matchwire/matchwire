import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { hash } from "@matchwire/evals/quality-artifacts";
import { completion } from "@matchwire/evals/quality-github-fixture";
import { admitLocal } from "./testing/quality-admission";
import { finishDiagnosis, newDiagnosis, saveDiagnosis } from "./testing/quality-diagnosis";
import { newQualityRecord } from "./testing/quality-record";
import { diagnoseAndWrite } from "./testing/quality-write";
const mock = vi.hoisted(() => ({ replay: vi.fn() }));
vi.mock("./testing/quality-revisions", () => ({ diagnoseRevisions: mock.replay }));
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  vi.clearAllMocks();
});
function fixture() {
  const repository = mkdtempSync(join(tmpdir(), "quality-write-"));
  roots.push(repository);
  const git = (args: string[]) =>
    execFileSync("git", ["-C", repository, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Quality"]);
  git(["config", "user.email", "quality@example.invalid"]);
  writeFileSync(join(repository, "contract.ts"), "export const saved = true;\n");
  git(["add", "contract.ts"]);
  git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture"]);
  const sha = git(["rev-parse", "HEAD"]),
    directory = join(repository, "evidence");
  mkdirSync(directory);
  const record = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", job: "mcp", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "readback",
    untested: [],
  });
  record.operations.push({
    state: "observed",
    replayable: true,
    observation: "success",
    missing: "none",
    action: {
      actor: "S1",
      tool: "get_job_posting",
      args: {},
      bindings: [],
      captures: [],
      expect: "success",
      checks: ["job-owned"],
    },
    checks: [{ id: "job-owned", status: "violation" }],
  });
  record.termination = "completed";
  const input = join(repository, "record.json");
  writeFileSync(input, JSON.stringify(record));
  const admission = admitLocal(input),
    diagnosis = newDiagnosis(admission, "original.json", false);
  diagnosis.mainSha = sha;
  diagnosis.resolvedMainSha = sha;
  diagnosis.attempts = ["source", "main"].map((revision) => ({
    revision: revision as "source" | "main",
    result: {
      sha,
      status: "violation",
      completedChecks: 1,
      violations: [{ operation: 0, contract: "job-owned" }],
      usage: { kind: "unknown" },
    },
  }));
  finishDiagnosis(diagnosis);
  mock.replay.mockResolvedValue({ diagnosis: diagnosis });
  const events: string[] = [];
  const writer = {
    recover: async () => ({ state: "absent" as const }),
    inspect: vi.fn(async () => {
      events.push("inspect");
      return { state: "ready" as const, owners: [] as string[] };
    }),
    run: vi.fn(async () => {
      events.push("write");
      return completion({
        repository: "test/repo",
        occurrence: admission.occurrence,
        originalDigest: admission.evidence.digest,
      });
    }),
  };
  const options = {
    repository,
    directory,
    databaseUrl: "",
    repo: "test/repo",
    writer,
    existingPrs: vi.fn(async () => {
      events.push("prs");
      return [] as string[];
    }),
    attribute: vi.fn(async () => ({
      identity: hash(Buffer.from("confirmed return expression")),
      contract: "job-owned",
      path: "contract.ts",
      rationale: "The confirmed expression replaced the title",
      expected: "Persisted title",
      actual: "Replaced title",
    })),
  };
  return { a: admission, d: diagnosis, input, options, writer, events };
}
test("AC1/3: tracker/PR search precedes replay, then confirmed cause and exact original bytes reach common writer", async () => {
  const diagnosedFixture = fixture();
  mock.replay.mockImplementation(async () => {
    diagnosedFixture.events.push("replay");
    return { diagnosis: diagnosedFixture.d };
  });
  expect(await diagnoseAndWrite(diagnosedFixture.input, diagnosedFixture.options)).toMatchObject({
    state: "complete",
  });
  expect(diagnosedFixture.events).toEqual(["inspect", "prs", "replay", "inspect", "prs", "write"]);
  const args = diagnosedFixture.writer.run.mock.calls[0] as unknown as [unknown, Buffer];
  expect(hash(args[1])).toBe(diagnosedFixture.a.evidence.digest);
});
test.each(["original", "origin", "revision", "unsupported", "classification"])(
  "AC1: forged %s diagnosis cannot authorize a write",
  async (kind) => {
    const diagnosedFixture = fixture();
    if (kind === "original") diagnosedFixture.d.original.digest = hash(Buffer.from("changed"));
    if (kind === "origin") Object.assign(diagnosedFixture.d.origin, { artifactId: 99 });
    if (kind === "revision") diagnosedFixture.d.sourceSha = "f".repeat(40);
    if (kind === "unsupported") {
      diagnosedFixture.d.attempts.forEach((r) => {
        r.result.completedChecks = 0;
        r.result.violations = [];
        r.result.status = "untested";
      });
    }
    if (kind === "classification") diagnosedFixture.d.classification = "repaired";
    await expect(
      diagnoseAndWrite(diagnosedFixture.input, diagnosedFixture.options),
    ).rejects.toThrow();
    expect(diagnosedFixture.writer.run).not.toHaveBeenCalled();
  },
);
test("AC1/3: absent or broad reuse-path cause stays unconfirmed; an existing standalone PR blocks new Todo", async () => {
  const diagnosedFixture = fixture();
  diagnosedFixture.options.attribute.mockResolvedValueOnce({
    identity: hash(Buffer.from("cause")),
    contract: "job-owned",
    path: ".",
    rationale: "Reuse path is not a cause",
    expected: "x",
    actual: "y",
  });
  await expect(
    diagnoseAndWrite(diagnosedFixture.input, diagnosedFixture.options),
  ).rejects.toThrow();
  diagnosedFixture.options.existingPrs.mockResolvedValue(["https://github.com/test/repo/pull/1"]);
  const recordPrEvidence = vi.fn(async () => {});
  expect(
    await diagnoseAndWrite(diagnosedFixture.input, {
      ...diagnosedFixture.options,
      recordPrEvidence,
    }),
  ).toMatchObject({
    state: "pending",
    reason: "existing-pr-owner",
  });
  expect(diagnosedFixture.writer.run).not.toHaveBeenCalled();
  expect(recordPrEvidence).toHaveBeenCalledOnce();
});
test("AC1: a retained diagnosis bound to the admitted original reaches replay as existing; one for another original is ignored", async () => {
  const diagnosedFixture = fixture();
  saveDiagnosis(diagnosedFixture.options.directory, diagnosedFixture.input, {
    ...structuredClone(diagnosedFixture.d),
    original: { file: "original.json", digest: hash(Buffer.from("other original")) },
    mainSha: "b".repeat(40),
  });
  saveDiagnosis(diagnosedFixture.options.directory, diagnosedFixture.input, diagnosedFixture.d);
  await diagnoseAndWrite(diagnosedFixture.input, diagnosedFixture.options);
  expect(mock.replay).toHaveBeenCalledExactlyOnceWith(
    diagnosedFixture.a,
    expect.objectContaining({ existing: diagnosedFixture.d }),
  );
});

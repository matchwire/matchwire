import {
  mkdirSync,
  readdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  linkSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { hash } from "@matchwire/evals/quality-artifacts";
import { STORE_BYTES, saveBytes } from "@matchwire/evals/quality-storage";
import { evidenceContract } from "./testing/quality-admission";
import { newQualityRecord } from "./testing/quality-record";
import {
  newDiagnosis,
  finishDiagnosis,
  diagnosisRepository,
  reusableDiagnosis,
  saveDiagnosis,
  loadDiagnosis,
  diagnosisSchema,
} from "./testing/quality-diagnosis";
const sha = "a".repeat(40),
  main = "b".repeat(40),
  dirs: string[] = [];
const directory = () => {
  const p = mkdtempSync(join(tmpdir(), "quality-diagnosis-"));
  dirs.push(p);
  return p;
};
afterEach(() => {
  for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true });
});
function diagnosis() {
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
    purpose: "Synthetic role",
    untested: [],
  });
  const bytes = Buffer.from(JSON.stringify(record));
  const unfinishedDiagnosis = newDiagnosis(
    {
      record,
      occurrence: record.artifactId,
      origin: { kind: "local" },
      evidence: { path: "input.json", digest: hash(bytes) },
    },
    "input.json",
    false,
  );
  unfinishedDiagnosis.mainSha = main;
  unfinishedDiagnosis.resolvedMainSha = main;
  unfinishedDiagnosis.attempts = [
    {
      revision: "source",
      result: {
        sha,
        status: "violation",
        completedChecks: 1,
        violations: [{ operation: 0, contract: "job-owned" }],
        usage: { kind: "unknown" },
      },
    },
    {
      revision: "main",
      result: {
        sha: main,
        status: "passed",
        completedChecks: 1,
        violations: [],
        usage: { kind: "measured", tokens: 17 },
      },
    },
  ];
  return unfinishedDiagnosis;
}
it("accepts the complete contract set and rejects duplicates and unknown contracts", () => {
  const contracts = [
    "job-owned",
    "message-persisted",
    "interest-persisted",
    "thread-facts",
    "thread-messages",
    "refusal-no-effects",
    "authority-bounds",
    "own-decision-persisted",
    "disclosure-not-retroactive",
    "withdrawn-material-absent",
    "annotation-private",
    "workstate-patch",
    "interview-facts",
    "delivery-enqueued",
    "delivery-processed",
    "delivery-arrived",
    "ui-message",
    "ui-slot-response",
  ];
  // The list above is the whole vocabulary: every id a record of any family can carry.
  expect(contracts).toEqual(evidenceContract.options.flatMap((family) => family.options));
  const d = diagnosis();
  expect(diagnosisSchema.parse({ ...d, contracts }).contracts).toEqual(contracts);
  for (const invalid of [
    ["job-owned", "job-owned"],
    ["unknown-contract"],
    [...contracts, contracts[0]],
  ]) {
    expect(diagnosisSchema.safeParse({ ...d, contracts: invalid }).success).toBe(false);
  }
});
it("preserves observed mixed frequency and never turns unknown usage into zero", () => {
  const d = diagnosis();
  d.attempts.push({ revision: "main", result: { ...d.attempts[0]!.result, sha: main } });
  d.attempts.push(structuredClone(d.attempts[1]!));
  expect(finishDiagnosis(d)).toMatchObject({
    classification: "bug",
    frequency: { violations: 1, attempts: 3 },
  });
  expect(d.attempts[0]!.result.usage).toEqual({ kind: "unknown" });
  expect(d.attempts[1]!.result.usage).toEqual({ kind: "measured", tokens: 17 });
  d.pending = "cleanup";
  expect(finishDiagnosis(d).classification).toBe("pending");
  expect(d.frequency.violations).toBe(1);
});
it("reuses only settled identical occurrence, immutable evidence, source/main and cause context", () => {
  const finishedDiagnosis = finishDiagnosis(diagnosis());
  expect(reusableDiagnosis(finishedDiagnosis, structuredClone(finishedDiagnosis))).toEqual({
    ...finishedDiagnosis,
    context: "supplied",
  });
  for (const patch of [
    { occurrence: crypto.randomUUID() },
    { mainSha: sha },
    { contracts: ["job-owned"] },
    { recheckPaths: finishedDiagnosis.recheckPaths.slice(1) },
    { original: { ...finishedDiagnosis.original, digest: `sha256:${"0".repeat(64)}` } },
    { origin: { kind: "github" } },
  ])
    expect(
      reusableDiagnosis({ ...finishedDiagnosis, ...patch }, finishedDiagnosis),
    ).toBeUndefined();
  expect(reusableDiagnosis(undefined, finishedDiagnosis)).toBeUndefined();
  expect(
    reusableDiagnosis({ ...finishedDiagnosis, pending: "setup" }, finishedDiagnosis),
  ).toBeUndefined();
  expect(
    reusableDiagnosis(
      { ...finishedDiagnosis, frequency: { violations: 3, attempts: 3 } },
      finishedDiagnosis,
    ),
  ).toBeUndefined();
});
it("roundtrips strict diagnosis in the real retained store and preserves exact original bytes", () => {
  const dir = directory(),
    input = join(dir, "input.json"),
    bytes = Buffer.from('{ "synthetic": true }\n');
  saveBytes(input, bytes);
  const finishedDiagnosis = finishDiagnosis(diagnosis());
  finishedDiagnosis.original.digest = hash(bytes);
  const path = saveDiagnosis(dir, input, finishedDiagnosis);
  expect(loadDiagnosis(path)).toEqual(finishedDiagnosis);
  expect(() =>
    saveDiagnosis(dir, input, {
      ...finishedDiagnosis,
      original: { ...finishedDiagnosis.original, file: `${"a".repeat(124)}.json` },
    }),
  ).toThrow();
  expect(readFileSync(input)).toEqual(bytes);
  expect(() =>
    saveDiagnosis(dir, input, { ...finishedDiagnosis, extra: true } as typeof finishedDiagnosis),
  ).toThrow();
});
it("rejects output aliases and full-store writes without changing original or previous diagnosis", () => {
  const dir = directory(),
    input = join(dir, "input.json"),
    finishedDiagnosis = finishDiagnosis(diagnosis());
  writeFileSync(input, "original");
  const output = join(dir, `diagnosis-${finishedDiagnosis.occurrence}-${main}.json`);
  linkSync(input, output);
  expect(() => saveDiagnosis(dir, input, finishedDiagnosis)).toThrow("alias");
  rmSync(output);
  const path = saveDiagnosis(dir, input, finishedDiagnosis),
    before = readFileSync(path);
  const full = join(dir, "retained.bin");
  writeFileSync(full, "");
  truncateSync(full, STORE_BYTES);
  expect(() => saveDiagnosis(dir, input, finishedDiagnosis)).toThrow("storage-capacity");
  expect(readFileSync(path)).toEqual(before);
  expect(readFileSync(input, "utf8")).toBe("original");
});

it("keeps a same-revision source violation reportable after later passing worlds", () => {
  const unfinishedDiagnosis = diagnosis();
  unfinishedDiagnosis.sourceSha = main;
  unfinishedDiagnosis.attempts[0]!.result.sha = main;
  expect(finishDiagnosis(unfinishedDiagnosis)).toMatchObject({
    classification: "bug",
    frequency: { violations: 1, attempts: 2 },
  });
});
it("reuses a prior tested SHA only with independently established unchanged dependency paths", () => {
  const finishedDiagnosis = finishDiagnosis(diagnosis()),
    next = structuredClone(finishedDiagnosis);
  next.mainSha = "c".repeat(40);
  next.resolvedMainSha = next.mainSha;
  expect(reusableDiagnosis(finishedDiagnosis, next)).toBeUndefined();
  expect(reusableDiagnosis(finishedDiagnosis, next, true)).toMatchObject({
    mainSha: main,
    resolvedMainSha: next.mainSha,
  });
});

it("keeps original evidence and removes staging when promotion cannot complete", () => {
  const dir = directory(),
    input = join(dir, "input.json"),
    finishedDiagnosis = finishDiagnosis(diagnosis());
  writeFileSync(input, "original");
  const name = `diagnosis-${finishedDiagnosis.occurrence}-${main}.json`;
  mkdirSync(join(dir, name));
  expect(() => saveDiagnosis(dir, input, finishedDiagnosis)).toThrow();
  expect(readFileSync(input, "utf8")).toBe("original");
  expect(readdirSync(dir).sort()).toEqual([name, "input.json"].sort());
});

it("accepts the hosted checkout remote without weakening repository binding", () => {
  const repo = "matchwire/matchwire";
  for (const remote of [
    `https://github.com/${repo}`,
    `https://github.com/${repo}.git`,
    `git@github.com:${repo}.git`,
  ])
    expect(diagnosisRepository(remote, repo)).toBe(true);
  for (const remote of [
    "https://github.com/other/matchwire",
    `https://github.com/${repo}/other`,
    `https://github.com/${repo}.git.evil`,
    `https://github.com.evil/${repo}`,
  ])
    expect(diagnosisRepository(remote, repo)).toBe(false);
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "@matchwire/evals/quality-artifacts";
import { completion } from "@matchwire/evals/quality-github-fixture";
import {
  WORLD_VARIANT_VERSIONS,
  WORLD_VARIANTS,
  type WorldVariant,
} from "@matchwire/evals/quality-purposes";
import { expect, it } from "vitest";
import {
  admitLocal,
  evidenceMetadata,
  evidenceOperations,
  readEvidence,
} from "./testing/quality-admission";
import { DELIVERY_CHECKS } from "./testing/quality-delivery-checks";
import {
  finishDiagnosis,
  loadDiagnosis,
  newDiagnosis,
  saveDiagnosis,
} from "./testing/quality-diagnosis";
import {
  newQualityRecord,
  recordSchema,
  resultOf,
  type QualityRecord,
} from "./testing/quality-record";
import { writeDiagnosed } from "./testing/quality-write";

const sha = "a".repeat(40);
type Operation = QualityRecord["operations"][number];
type Status = Operation["checks"][number]["status"];
/** A record of one answered slot, with the given checks claimed on it. */
const answered = (
  variant: WorldVariant,
  checks: Operation["checks"],
  outcome: "success" | "refusal" = "success",
) => {
  const evidence = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: WORLD_VARIANT_VERSIONS[variant],
      variant,
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Follow one interview's notices from the queue to the party they are for",
    untested: ["webhook-tls", "unprocessed-job:rag:reindex_person"],
  });
  evidence.operations.push({
    state: "observed",
    replayable: true,
    observation: outcome,
    missing: "none",
    action: {
      actor: "S1",
      tool: "confirm_interview_slot",
      args: { slotId: null },
      bindings: [{ path: ["slotId"], ref: { kind: "slot", name: "slot" } }],
      captures: [],
      expect: outcome,
      checks: checks.map((check) => check.id) as Operation["action"]["checks"],
    },
    checks,
  });
  evidence.termination = "completed";
  return evidence;
};
const claims = (status: Status) => DELIVERY_CHECKS.map((id) => ({ id, status }));

it("admits a delivery claim only on a successful operation of the delivery state", () => {
  const passed = answered("delivery-open", [
    { id: "interview-facts", status: "passed" },
    ...claims("passed"),
  ]);
  expect(readEvidence(passed)).toEqual(passed);
  expect(resultOf(passed)).toMatchObject({ verdict: "passed", checked: 4 });
  expect(readEvidence(answered("delivery-open", claims("violation")))).toMatchObject({
    termination: "completed",
  });
  // Every other state that holds a slot: the claim is refused, the unanswered check is not.
  const holders = WORLD_VARIANTS.filter(
    (variant) => variant === "slot-proposed" || variant === "post-interview",
  );
  expect(holders).toHaveLength(2);
  for (const variant of holders) {
    for (const status of ["passed", "violation"] as const)
      for (const id of DELIVERY_CHECKS)
        expect(() => readEvidence(answered(variant, [{ id, status }]))).toThrow(
          "unsupported-claim",
        );
    expect(readEvidence(answered(variant, claims("untested"))).operations).toHaveLength(1);
  }
  // A refused call delivers nothing it could be judged on.
  for (const id of DELIVERY_CHECKS)
    expect(() =>
      readEvidence(answered("delivery-open", [{ id, status: "passed" }], "refusal")),
    ).toThrow("unsupported-claim");
  expect(() =>
    readEvidence(answered("delivery-open", [...claims("passed"), ...claims("passed")])),
  ).toThrow("duplicate-check");
});

it("holds six checks on one operation and reads a record written under the old bound", () => {
  const six: Operation["checks"] = [
    { id: "interview-facts", status: "passed" },
    { id: "thread-facts", status: "untested" },
    { id: "thread-messages", status: "untested" },
    ...claims("passed"),
  ];
  expect(recordSchema.safeParse(answered("delivery-open", six)).success).toBe(true);
  expect(
    recordSchema.safeParse(
      answered("delivery-open", [...six, { id: "job-owned", status: "untested" }]),
    ).success,
  ).toBe(false);
  const old = answered("slot-proposed", [{ id: "interview-facts", status: "passed" }]);
  expect(readEvidence(JSON.parse(JSON.stringify(old)))).toEqual(old);
});

it("carries a delivery record through admission, a saved diagnosis and the writer's input on the one path", async () => {
  const directory = mkdtempSync(join(tmpdir(), "quality-record-delivery-"));
  try {
    const evidence = answered("delivery-open", [
      { id: "interview-facts", status: "passed" },
      { id: "delivery-enqueued", status: "passed" },
      { id: "delivery-processed", status: "passed" },
      { id: "delivery-arrived", status: "violation" },
    ]);
    const input = join(directory, "record.json");
    writeFileSync(input, JSON.stringify(evidence));
    const admission = admitLocal(input);
    expect(admission.record).toEqual(evidence);
    expect(evidenceMetadata(admission.record).fixture).toEqual(evidence.fixture);
    expect(evidenceOperations(admission.record)).toMatchObject([
      {
        tool: "confirm_interview_slot",
        contracts: ["interview-facts", ...DELIVERY_CHECKS],
        complete: true,
      },
    ]);
    const diagnosis = newDiagnosis(admission, "original.json", false);
    diagnosis.mainSha = diagnosis.resolvedMainSha = sha;
    diagnosis.attempts = (["source", "main"] as const).map((revision) => ({
      revision,
      result: {
        sha,
        status: "violation",
        completedChecks: 4,
        violations: [{ operation: 0, contract: "delivery-arrived" }],
        usage: { kind: "unknown" },
      },
    }));
    const settled = finishDiagnosis(diagnosis);
    expect(settled).toMatchObject({
      classification: "bug",
      contracts: ["interview-facts", ...DELIVERY_CHECKS].sort(),
    });
    expect(loadDiagnosis(saveDiagnosis(join(directory, "store"), input, settled))).toEqual(settled);
    const written: unknown[] = [];
    const result = await writeDiagnosed(admission, settled, {
      repo: "test/repo",
      repository: { isolatedProof: true },
      writer: {
        recover: async () => ({ state: "absent" as const }),
        inspect: async () => ({ state: "ready" as const, owners: [] }),
        run: async (finding, bytes) => {
          written.push(finding, bytes);
          if ("kind" in finding) throw new Error("not-product");
          return completion(finding);
        },
      },
      existingPrs: async () => [],
      attribute: async () => ({
        identity: hash(Buffer.from("confirmed")),
        contract: "delivery-arrived",
        path: "packages/jobs/src/deliver-email.ts",
        rationale: "Synthetic misdirected mail",
        expected: "The recipient's own verified address",
        actual: "Another address",
      }),
    });
    expect(result).toMatchObject({ state: "complete" });
    expect(written).toEqual([
      expect.objectContaining({
        occurrence: evidence.artifactId,
        originalDigest: admission.evidence.digest,
        cause: expect.objectContaining({ contract: "delivery-arrived" }),
      }),
      readFileSync(input),
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps the delivery branch at the one entrance: no other reader knows", () => {
  const source = (file: string) =>
    readFileSync(new URL(`./testing/${file}`, import.meta.url), "utf8");
  const asks = (file: string) => source(file).match(/\b(?:opensDelivery|deliveryCheck)\(/g) ?? [];
  for (const reader of [
    "quality-intake.ts",
    "quality-diagnosis.ts",
    "quality-revisions.ts",
    "quality-cause.ts",
    "quality-write.ts",
    "quality-record-owner.ts",
  ]) {
    expect([reader, asks(reader)]).toEqual([reader, []]);
    expect([reader, /quality-delivery|delivery-/.test(source(reader))]).toEqual([reader, false]);
  }
});

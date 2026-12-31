import { hash } from "@matchwire/evals/quality-artifacts";
import { completion } from "@matchwire/evals/quality-github-fixture";
import {
  WORLD_VARIANT_VERSIONS,
  WORLD_VARIANTS,
  type WorldVariant,
} from "@matchwire/evals/quality-purposes";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { admitLocal, evidenceMetadata, evidenceOperations } from "./testing/quality-admission";
import {
  finishDiagnosis,
  loadDiagnosis,
  newDiagnosis,
  saveDiagnosis,
} from "./testing/quality-diagnosis";
import {
  newQualityRecord,
  readQualityRecord,
  recordSchema,
  type LogicalReference,
  type QualityRecord,
} from "./testing/quality-record";
import { writeDiagnosed } from "./testing/quality-write";

const sha = "a".repeat(40);
const clock = () => ({
  kind: "relative" as const,
  anchor: new Date().toISOString(),
  offsetMs: 0 as const,
});
const record = (variant: WorldVariant) =>
  newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: { version: WORLD_VARIANT_VERSIONS[variant], variant, seed: 17, clock: clock() },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Continue a synthetic selection from a later starting state",
    untested: ["matching-index"],
  });

it("accepts a state only with the fixture version that builds it", () => {
  const base = record("new");
  const parse = (version: string, variant: string) =>
    recordSchema.safeParse({ ...base, fixture: { version, variant, seed: 17, clock: clock() } })
      .success;
  const versions = ["party-world-1", "party-world-2", "party-world-3", "party-world-4"];
  const accepted = versions.flatMap((version) =>
    WORLD_VARIANTS.filter((variant) => parse(version, variant)).map((variant) => [
      version,
      variant,
    ]),
  );
  expect(accepted).toEqual([
    ["party-world-1", "new"],
    ["party-world-1", "proposal"],
    ["party-world-1", "chat"],
    ["party-world-2", "disclosure-open"],
    ["party-world-2", "slot-proposed"],
    ["party-world-2", "post-interview"],
    ["party-world-3", "delivery-open"],
    ["party-world-4", "material-shared"],
  ]);
  expect(parse("party-world-5", "chat")).toBe(false);
  expect(parse("party-world-2", "disclosure")).toBe(false);
  expect(parse("party-world-1", "offer")).toBe(false);
});

/** One observed operation whose only id is a reference the starting state must already hold. */
const bound = (
  variant: WorldVariant,
  tool: string,
  key: string,
  kind: LogicalReference["kind"],
  checks: QualityRecord["operations"][number]["checks"] = [],
) => {
  const evidence = record(variant);
  evidence.operations.push({
    state: "observed",
    replayable: true,
    observation: "success",
    missing: "none",
    action: {
      actor: "S1",
      tool,
      args: { [key]: null },
      bindings: [{ path: [key], ref: { kind, name: kind } }],
      captures: [],
      expect: "success",
      checks: checks.map(
        (check) => check.id,
      ) as QualityRecord["operations"][number]["action"]["checks"],
    },
    checks,
  });
  evidence.termination = "completed";
  return evidence;
};

it("lets a record bind from the start exactly what its state's seeding left", () => {
  const holds = (kind: "thread" | "slot" | "candidacy" | "material") =>
    WORLD_VARIANTS.filter((variant) => {
      try {
        readQualityRecord(bound(variant, "example", `${kind}Id`, kind));
        return true;
      } catch (error) {
        expect((error as Error).message).toBe("invalid binding");
        return false;
      }
    });
  expect(holds("thread")).toEqual([
    "proposal",
    "chat",
    "disclosure-open",
    "slot-proposed",
    "post-interview",
    "delivery-open",
    "material-shared",
  ]);
  // A document is named without being learned from a response only where seeding made one.
  expect(holds("material")).toEqual(["material-shared"]);
  expect(holds("slot")).toEqual(["slot-proposed", "post-interview", "delivery-open"]);
  expect(holds("candidacy")).toEqual(["slot-proposed", "post-interview", "delivery-open"]);
});

it.each([
  "chat",
  "disclosure-open",
  "slot-proposed",
  "post-interview",
  "delivery-open",
  "material-shared",
] as const)(
  "carries a %s record through admission, a saved diagnosis and the writer's input on one path",
  async (variant) => {
    const directory = mkdtempSync(join(tmpdir(), "quality-record-late-"));
    try {
      const evidence = bound(variant, "get_employer_thread", "threadId", "thread", [
        { id: "interview-facts", status: "violation" },
      ]);
      const input = join(directory, "record.json");
      writeFileSync(input, JSON.stringify(evidence));
      const admission = admitLocal(input);
      expect(admission.record).toEqual(evidence);
      expect(evidenceMetadata(admission.record).fixture).toEqual(evidence.fixture);
      expect(evidenceOperations(admission.record)).toMatchObject([
        { tool: "get_employer_thread", contracts: ["interview-facts"], complete: true },
      ]);
      const diagnosis = newDiagnosis(admission, "original.json", false);
      diagnosis.mainSha = diagnosis.resolvedMainSha = sha;
      diagnosis.attempts = (["source", "main"] as const).map((revision) => ({
        revision,
        result: {
          sha,
          status: "violation",
          completedChecks: 1,
          violations: [{ operation: 0, contract: "interview-facts" }],
          usage: { kind: "unknown" },
        },
      }));
      const settled = finishDiagnosis(diagnosis);
      expect(settled).toMatchObject({ classification: "bug", contracts: ["interview-facts"] });
      expect(loadDiagnosis(saveDiagnosis(join(directory, "store"), input, settled))).toEqual(
        settled,
      );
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
          contract: "interview-facts",
          path: "packages/db/src/interview-slots.ts",
          rationale: "Synthetic slot display",
          expected: "Persisted slot",
          actual: "Displayed slot",
        }),
      });
      expect(result).toMatchObject({ state: "complete" });
      expect(written).toEqual([
        expect.objectContaining({
          occurrence: evidence.artifactId,
          originalDigest: admission.evidence.digest,
          cause: expect.objectContaining({ contract: "interview-facts" }),
        }),
        readFileSync(input),
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("adds no state or version branch to the readers a record passes through", () => {
  // A reader carries `fixture` whole: it never reads into it, names a state or a version,
  // or takes the state vocabulary from its module.
  const named =
    /\bvariant\b|\.version\b|fixture\s*[!?]?\.\s*\w|fixture\s*(?:[!?]?\.)?\s*\[|\[\s*["'`]fixture["'`]\s*\]|\{[^}]*\bfixture\s*:\s*\w+\s*\}\s*=|quality-purposes|WORLD_[A-Z_]+|party-world-|disclosure-open|slot-proposed|post-interview|delivery-open|material-shared|withdrawn-material|delivery-(?:enqueued|processed|arrived)/;
  const readers = [
    "quality-admission.ts",
    "quality-intake.ts",
    "quality-diagnosis.ts",
    "quality-revisions.ts",
    "quality-cause.ts",
    "quality-write.ts",
    "quality-record-owner.ts",
  ];
  const source = (file: string) =>
    readFileSync(new URL(`./testing/${file}`, import.meta.url), "utf8");
  expect(readers.filter((file) => named.test(source(file)))).toEqual([]);
});

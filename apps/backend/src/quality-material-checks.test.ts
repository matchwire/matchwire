import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WORLD_VARIANT_VERSIONS, WORLD_VARIANTS } from "@matchwire/evals/quality-purposes";
import { expect, it } from "vitest";
import { actorChecks } from "./testing/quality-actor-relay";
import { readEvidence } from "./testing/quality-admission";
import { deliveryCheck } from "./testing/quality-delivery-checks";
import {
  DISCLOSED_MATERIAL_READS,
  judgeWithdrawnAbsent,
  sharesMaterial,
  withdrawnMaterials,
  type ShareRow,
} from "./testing/quality-material-checks";
import {
  MAX_OPERATION_CHECKS,
  actionSchema,
  newQualityRecord,
  type QualityRecord,
} from "./testing/quality-record";

type Action = QualityRecord["operations"][number]["action"];
const ABSENT = "withdrawn-material-absent";
const sha = "a".repeat(40);
const fixtureOf = (variant: (typeof WORLD_VARIANTS)[number]): QualityRecord["fixture"] => ({
  version: WORLD_VARIANT_VERSIONS[variant],
  variant,
  seed: 17,
  clock: { kind: "relative", anchor: new Date(0).toISOString(), offsetMs: 0 },
});
const shared = fixtureOf("material-shared");
/** The person's rows toward one company, in the order they happened. */
const history = (...events: [materialId: string, kind: "granted" | "withdrawn"][]): ShareRow[] =>
  events.map(([materialId, kind], position) => ({
    materialId,
    kind: `company_${kind}`,
    position,
  }));
const carrying = (...ids: string[]) => ({ disclosedMaterials: ids.map((id) => ({ id })) });

it("J1: a read that carries a withdrawn document is a violation, and one that does not passes", () => {
  const withdrawn = history(["doc-a", "granted"], ["doc-a", "withdrawn"]);
  expect(judgeWithdrawnAbsent({ rows: withdrawn, holder: carrying("doc-a") })).toBe("violation");
  // The product leaves the field out when nothing is disclosed.
  expect(judgeWithdrawnAbsent({ rows: withdrawn, holder: {} })).toBe("passed");
  expect(judgeWithdrawnAbsent({ rows: withdrawn, holder: carrying() })).toBe("passed");
  // Another document, still shared, beside the withdrawn one.
  const two = history(["doc-a", "granted"], ["doc-b", "granted"], ["doc-a", "withdrawn"]);
  expect(judgeWithdrawnAbsent({ rows: two, holder: carrying("doc-b") })).toBe("passed");
  expect(judgeWithdrawnAbsent({ rows: two, holder: carrying("doc-b", "doc-a") })).toBe("violation");
  // An id is the same id in either case.
  expect(
    judgeWithdrawnAbsent({ rows: history(["DOC-A", "withdrawn"]), holder: carrying("doc-a") }),
  ).toBe("violation");
  // A document shared again after it was withdrawn is back, rightly: it is not withdrawn.
  const again = history(["doc-a", "granted"], ["doc-a", "withdrawn"], ["doc-a", "granted"]);
  expect([...withdrawnMaterials(again)]).toEqual([]);
  expect(
    judgeWithdrawnAbsent({
      rows: [...again, ...history(["doc-c", "granted"], ["doc-c", "withdrawn"])],
      holder: carrying("doc-a"),
    }),
  ).toBe("passed");
  // The latest row decides, in whatever order the rows are handed over.
  expect([...withdrawnMaterials([...withdrawn].reverse())]).toEqual(["doc-a"]);
  expect([...withdrawnMaterials([...again].reverse())]).toEqual([]);
});

it("J5: with nothing withdrawn, no counterpart, or a response that cannot be read, the read is untested", () => {
  const withdrawn = history(["doc-a", "granted"], ["doc-a", "withdrawn"]);
  // Nothing withdrawn yet: not carrying it proves nothing.
  for (const rows of [
    [],
    history(["doc-a", "granted"]),
    history(["doc-a", "granted"], ["doc-a", "withdrawn"], ["doc-a", "granted"]),
  ]) {
    expect(judgeWithdrawnAbsent({ rows, holder: carrying("doc-a") })).toBe("untested");
    expect(judgeWithdrawnAbsent({ rows, holder: {} })).toBe("untested");
  }
  // The person the read is about could not be found.
  expect(judgeWithdrawnAbsent({ rows: undefined, holder: carrying("doc-a") })).toBe("untested");
  // The part of the response that holds the documents is missing or of another shape.
  for (const holder of [
    undefined,
    null,
    "thread",
    [carrying("doc-a")],
    { disclosedMaterials: null },
    { disclosedMaterials: "doc-a" },
    { disclosedMaterials: { id: "doc-a" } },
    { disclosedMaterials: ["doc-a"] },
    { disclosedMaterials: [{ id: "doc-b" }, { label: "no id" }] },
    { disclosedMaterials: [{ id: 7 }] },
  ])
    expect([holder, judgeWithdrawnAbsent({ rows: withdrawn, holder })]).toEqual([
      holder,
      "untested",
    ]);
});

const CONNECTIONS = actionSchema.shape.actor.options;
const contracts = join(import.meta.dirname, "../../../packages/mcp/contracts/tools");
/** Every tool the product lists, by its contract file: a standing walk, never a remembered list. */
const TOOLS = [...new Set(readdirSync(contracts).map((file) => file.split(".")[0]!))];

it("J3: the reads the check knows are the product's tools whose answer carries disclosed documents", () => {
  // Where each tool's output schema holds `disclosedMaterials`: the key above it.
  const holders = new Map<string, Set<string>>();
  const visit = (tool: string, schema: unknown, above: string | undefined) => {
    if (!schema || typeof schema !== "object") return;
    for (const [key, value] of Object.entries(schema)) {
      if (key === "disclosedMaterials")
        holders.set(tool, (holders.get(tool) ?? new Set()).add(String(above)));
      // A property's name is the key under `properties`; schema keywords are passed through.
      visit(tool, value, key === "properties" || key === "items" ? above : key);
    }
  };
  for (const file of readdirSync(contracts)) {
    const contract = JSON.parse(readFileSync(join(contracts, file), "utf8"));
    visit(contract.name, contract.outputSchema, undefined);
  }
  expect(Object.fromEntries([...holders].map(([tool, keys]) => [tool, [...keys]]))).toEqual(
    Object.fromEntries(
      Object.entries(DISCLOSED_MATERIAL_READS).map(([tool, read]) => [tool, [read.key]]),
    ),
  );
});

it("C1: the relay asks for the check on a company's two reads in the material state alone, within the bound of one operation", () => {
  expect(WORLD_VARIANTS.filter((variant) => sharesMaterial(fixtureOf(variant)))).toEqual([
    "material-shared",
  ]);
  const own: Action["checks"] = ["thread-facts", "thread-messages", "interview-facts"];
  expect(actorChecks("get_employer_thread", {}, "S1", shared)).toEqual([...own, ABSENT]);
  expect(actorChecks("get_employer_thread", {}, "S2", shared)).toEqual([
    ...own,
    ABSENT,
    "authority-bounds",
  ]);
  expect(actorChecks("get_pipeline_candidacy", {}, "S1", shared)).toEqual([ABSENT]);
  expect(actorChecks("get_pipeline_candidacy", {}, "S2", shared)).toEqual([
    ABSENT,
    "authority-bounds",
  ]);
  // Over every listed tool and every connection: the check is asked of those four reads and
  // of nothing else, the most one operation holds is five, and a caller that names no
  // state, or another state, asks exactly what it asked before — beside the three
  // delivery checks, which only the delivery state adds.
  expect(TOOLS.length).toBeGreaterThan(100);
  const asked: string[] = [];
  let most = 0;
  for (const tool of TOOLS)
    for (const actor of CONNECTIONS) {
      const args = { jobIds: ["x"] };
      const before = actorChecks(tool, args, actor);
      const here = actorChecks(tool, args, actor, shared);
      for (const variant of WORLD_VARIANTS)
        if (variant !== "material-shared")
          expect(
            actorChecks(tool, args, actor, fixtureOf(variant)).filter(
              (check) => !deliveryCheck(check),
            ),
          ).toEqual(before);
      expect(here.filter((check) => check !== ABSENT)).toEqual(before);
      expect(here.length, `${actor} ${tool}`).toBeLessThanOrEqual(MAX_OPERATION_CHECKS);
      most = Math.max(most, here.length);
      if (here.includes(ABSENT)) asked.push(`${actor} ${tool}`);
    }
  expect(asked.sort()).toEqual([
    "S1 get_employer_thread",
    "S1 get_pipeline_candidacy",
    "S2 get_employer_thread",
    "S2 get_pipeline_candidacy",
  ]);
  expect(most).toBe(5);
});

it("A1: admission takes the claim only in the material state, on a company's connection, a read that carries documents, and a call that went through", () => {
  const claim = (
    variant: (typeof WORLD_VARIANTS)[number],
    actor: Action["actor"],
    tool: string,
    expect: "success" | "refusal" = "success",
    status: "passed" | "violation" | "untested" = "passed",
  ) => {
    const record = newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: fixtureOf(variant),
      run: { id: "trial", attempt: 1, job: "mcp" },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Synthetic claim",
      untested: [],
    });
    record.operations.push({
      state: "observed",
      replayable: true,
      missing: "none",
      observation: expect,
      action: { actor, tool, args: {}, bindings: [], captures: [], expect, checks: [ABSENT] },
      checks: [{ id: ABSENT, status }],
    });
    record.termination = "completed";
    return record;
  };
  const reads = Object.keys(DISCLOSED_MATERIAL_READS);
  for (const tool of reads)
    for (const actor of ["S1", "S2"] as const)
      for (const status of ["passed", "violation"] as const)
        expect(
          readEvidence(claim("material-shared", actor, tool, "success", status)).operations,
        ).toHaveLength(1);
  const refusedClaims: [string, QualityRecord][] = [
    ...WORLD_VARIANTS.filter((variant) => variant !== "material-shared").map(
      (variant) => [variant, claim(variant, "S1", reads[0]!)] as [string, QualityRecord],
    ),
    ...(["C1", "C2", "reader", "revocable"] as const).map(
      (actor) => [actor, claim("material-shared", actor, reads[0]!)] as [string, QualityRecord],
    ),
    ...["list_employer_threads", "list_pipeline_candidacies", "withdraw_material_share"].map(
      (tool) => [tool, claim("material-shared", "S1", tool)] as [string, QualityRecord],
    ),
    ...reads.map(
      (tool) =>
        [`refused ${tool}`, claim("material-shared", "S1", tool, "refusal")] as [
          string,
          QualityRecord,
        ],
    ),
  ];
  for (const [name, record] of refusedClaims)
    expect(() => readEvidence(record), name).toThrow("unsupported-claim");
  // An answer that judged nothing is carried anywhere, as every check's is.
  expect(
    readEvidence(claim("chat", "S1", reads[0]!, "success", "untested")).operations,
  ).toHaveLength(1);
});

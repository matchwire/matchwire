import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { QUALITY_STAGES, catalogPurposes } from "@matchwire/evals/quality-purposes";
import { expect, it } from "vitest";
import { evidenceContract, evidenceOperations } from "./testing/quality-admission";
import { newQualityRecord, type QualityRecord } from "./testing/quality-record";
import { mixedOriginal, uiOriginal } from "./testing/quality-replayability-fixture";
import {
  sceneCoverage,
  TOOL_STAGES,
  UNSTAGED_TOOL_LEDGER,
  unstagedReason,
} from "./testing/quality-scene-coverage";
import { seededUntested } from "./testing/quality-seed-plan";

const sha = "a".repeat(40);

it("B5: reads reached, judged, unreached and seeded stages from a record, and counts no stage for an unlisted tool", () => {
  expect(Object.values(TOOL_STAGES).filter((stage) => !QUALITY_STAGES.includes(stage))).toEqual([]);
  const record = (
    purposeId: QualityRecord["purposeId"],
    operations: [actor: string, tool: string, observation: string, status?: string][],
    untested: string[] = ["publication", "disclosure", "interview-verdict", "unprocessed-job:x"],
  ) => {
    const made = newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: {
        version: "party-world-2",
        variant: "post-interview",
        seed: 17,
        clock: { kind: "relative", anchor: new Date(0).toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", attempt: 1, job: "mcp" },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Synthetic coverage",
      ...(purposeId ? { purposeId } : {}),
      untested,
    });
    for (const [actor, tool, observation, status] of operations)
      made.operations.push({
        state: "observed",
        replayable: true,
        missing: "none",
        observation: observation as "success",
        action: {
          actor: actor as "C1",
          tool,
          args: {},
          bindings: [],
          captures: [],
          expect: observation as "success",
          checks: status ? [observation === "refusal" ? "refusal-no-effects" : "thread-facts"] : [],
        },
        checks: status
          ? [
              {
                id: observation === "refusal" ? "refusal-no-effects" : "thread-facts",
                status: status as "passed",
              },
            ]
          : [],
      });
    return made;
  };
  expect(
    sceneCoverage(
      record("post-interview", [
        ["C1", "record_interview_intent", "success"],
        ["S1", "get_pipeline_candidacy", "success", "untested"],
        ["S2", "get_employer_thread", "refusal", "passed"],
        ["C1", "search_job_postings", "success", "passed"],
      ]),
    ),
  ).toEqual({
    purpose: "post-interview",
    variant: "post-interview",
    reached: ["conversation", "interview-intent", "selection-transition", "connection-authority"],
    // Only the refused call was judged: its tool's stage, and the authority it tested.
    judged: ["conversation", "connection-authority"],
    unreached: [],
    seeded: ["publication", "disclosure", "interview-verdict"],
    checks: {
      "refusal-no-effects": { passed: 1, violation: 0, untested: 0 },
      "thread-facts": { passed: 1, violation: 0, untested: 1 },
    },
    ledgered: ["search_job_postings"],
    unlisted: [],
  });
  // A bounded connection's call whose only decided check is about something else reached
  // its authority without judging it.
  expect(
    sceneCoverage(record("post-interview", [["C2", "list_conversations", "success", "passed"]])),
  ).toMatchObject({
    reached: ["conversation", "connection-authority"],
    judged: ["conversation"],
  });
  // Tools the table does not hold reach nothing, judged or not; the purpose's stages stay unreached.
  expect(
    sceneCoverage(
      record("disclosure-authority", [
        ["C1", "search_job_postings", "success", "passed"],
        ["S1", "get_job_brief", "success"],
      ]),
    ),
  ).toMatchObject({
    reached: [],
    judged: [],
    unreached: ["disclosure-setting", "conversation", "connection-authority"],
    ledgered: ["get_job_brief", "search_job_postings"],
    unlisted: [],
  });
  // A record that names no scene has no stage it was meant to reach.
  expect(
    sceneCoverage(record(undefined, [["C1", "get_conversation", "success", "passed"]])),
  ).toEqual({
    purpose: null,
    variant: "post-interview",
    reached: ["conversation"],
    judged: ["conversation"],
    unreached: [],
    seeded: ["publication", "disclosure", "interview-verdict"],
    checks: { "thread-facts": { passed: 1, violation: 0, untested: 0 } },
    ledgered: [],
    unlisted: [],
  });
  // The first message of a conversation the state did not open is the opening message.
  const replies: [string, string, string][] = [
    ["C1", "reply_to_conversation", "success"],
    ["C1", "reply_to_conversation", "success"],
  ];
  expect(sceneCoverage(record("proposal", replies, ["publication"]))).toMatchObject({
    reached: ["opening-message", "conversation"],
    unreached: [],
  });
  expect(sceneCoverage(record("proposal", replies, ["opening-message"]))).toMatchObject({
    reached: ["conversation"],
    unreached: ["opening-message"],
  });
  // A document tool counts toward the shelf or toward what a company is given.
  expect(Object.entries(TOOL_STAGES).filter(([, stage]) => stage.startsWith("material-"))).toEqual([
    ["register_material", "material-registration"],
    ["list_materials", "material-registration"],
    ["grant_material_share", "material-share"],
    ["withdraw_material_share", "material-share"],
    ["list_material_disclosures", "material-share"],
  ]);
  const shelf = ["material-registration", "material-share", "material-import"];
  expect(
    sceneCoverage(
      record(
        "material-withdrawal",
        [
          ["C1", "list_materials", "success"],
          ["C1", "withdraw_material_share", "success"],
          ["S1", "get_employer_thread", "success", "passed"],
        ],
        shelf,
      ),
    ),
  ).toMatchObject({
    reached: ["conversation", "material-registration", "material-share"],
    judged: ["conversation"],
    unreached: [],
    seeded: shelf,
    ledgered: [],
    unlisted: [],
  });
  // A delivery is reached and judged only where one of its three checks was answered, and
  // those checks judge the delivery, never the operation's own stage.
  const answering = (delivery: "passed" | "violation" | "untested", own?: "passed") => {
    const made = record("interview-notices", [["C1", "respond_interview_slot", "success"]], []);
    const [op] = made.operations;
    op!.checks = [
      ...(own ? [{ id: "own-decision-persisted", status: own }] : []),
      { id: "delivery-enqueued", status: delivery },
      { id: "delivery-processed", status: "untested" as const },
      { id: "delivery-arrived", status: "untested" as const },
    ];
    return sceneCoverage(made);
  };
  expect(answering("passed")).toMatchObject({
    reached: ["slot-response", "notification-delivery"],
    judged: ["notification-delivery"],
    unreached: ["slot-confirmation"],
    // R1: the three steps of a delivery are counted apart.
    checks: {
      "delivery-arrived": { passed: 0, violation: 0, untested: 1 },
      "delivery-enqueued": { passed: 1, violation: 0, untested: 0 },
      "delivery-processed": { passed: 0, violation: 0, untested: 1 },
    },
  });
  expect(answering("violation", "passed")).toMatchObject({
    reached: ["slot-response", "notification-delivery"],
    judged: ["slot-response", "notification-delivery"],
  });
  expect(answering("untested", "passed")).toMatchObject({
    reached: ["slot-response"],
    judged: ["slot-response"],
    unreached: ["slot-confirmation", "notification-delivery"],
  });
  // A prepared or sent operation reached nothing.
  const unsent = record("proposal", [["C1", "reply_to_conversation", "success"]]);
  unsent.operations[0] = { ...unsent.operations[0]!, state: "sent", observation: null };
  expect(sceneCoverage(unsent).reached).toEqual([]);
});

it("R2: a UI record and a mixed record are read into the same shape as an MCP record", () => {
  // The UI row with the candidate alone, in the state its world is built in.
  const ui = uiOriginal(sha, "completed");
  expect(sceneCoverage(ui)).toEqual({
    purpose: "chat",
    variant: "chat",
    reached: ["conversation"],
    judged: ["conversation"],
    unreached: [],
    seeded: seededUntested("chat"),
    checks: { "ui-message": { passed: 1, violation: 0, untested: 0 } },
    ledgered: [],
    unlisted: [],
  });
  // A message that was never saved leaves its check unanswered: nothing reached, nothing judged.
  const unsaved = uiOriginal(sha, "incomplete");
  unsaved.capture = null;
  expect(sceneCoverage(unsaved)).toMatchObject({
    reached: [],
    judged: [],
    unreached: ["conversation"],
    checks: { "ui-message": { passed: 0, violation: 0, untested: 1 } },
  });
  // The UI row with a staff member beside the candidate: product calls from the MCP half,
  // the candidate's answer and message from the UI half's checks.
  const mixed = mixedOriginal(sha, "completed");
  mixed.mcp.untested = ["publication", "opening-message"];
  mixed.mcp.operations[0]!.action.tool = "propose_conversation_interview_slot";
  mixed.order[1] = {
    ...mixed.order[1]!,
    slot: { ref: "offered", status: "passed" },
    message: { body: "Hello", status: "untested" },
  };
  expect(sceneCoverage(mixed)).toEqual({
    purpose: "interview",
    variant: "chat",
    reached: ["slot-proposal", "interview"],
    judged: ["interview"],
    unreached: [],
    seeded: ["publication", "opening-message"],
    checks: {
      "ui-message": { passed: 0, violation: 0, untested: 1 },
      "ui-slot-response": { passed: 1, violation: 0, untested: 0 },
    },
    ledgered: [],
    unlisted: [],
  });
  // The two UI rows are told apart by who is in them, and both exist.
  expect(catalogPurposes("ui").map((row) => [row.id, row.parties.includes("S1" as never)])).toEqual(
    [
      ["chat", false],
      ["interview", true],
    ],
  );
  // Every check id the shared reading can give is one the tallies can hold.
  expect(evidenceOperations(ui).flatMap((op) => op.checks.map((c) => c.id))).toEqual([
    "ui-message",
  ]);
  expect(evidenceContract.safeParse("ui-slot-response").success).toBe(true);
});

/** Every tool the product lists, by its contract file: a standing walk, never a remembered list. */
const CONTRACTS = join(import.meta.dirname, "../../../packages/mcp/contracts/tools");
const TOOLS = [
  ...new Set(
    readdirSync(CONTRACTS).map(
      (file) => (JSON.parse(readFileSync(join(CONTRACTS, file), "utf8")) as { name: string }).name,
    ),
  ),
].sort();

it("R3/R4: every tool the product lists is in the stage table or in the ledger, exactly once, and a tool in neither is named", () => {
  expect(TOOLS.length).toBeGreaterThan(100);
  const ledgered = UNSTAGED_TOOL_LEDGER.flatMap((entry) => entry.tools);
  const placed = [...Object.keys(TOOL_STAGES), ...ledgered];
  expect(new Set(placed).size).toBe(placed.length);
  expect([...placed].sort()).toEqual(TOOLS);
  for (const entry of UNSTAGED_TOOL_LEDGER) {
    expect(entry.reason.length).toBeGreaterThan(40);
    expect(entry.tools.length).toBeGreaterThan(0);
  }
  // The six tools the scheduled run of 2026-11-15 named as counting toward no stage.
  const observed = [
    "get_candidate_profile",
    "get_job_brief",
    "get_patrol_digest",
    "get_private_conditions",
    "get_published_job_posting",
    "list_job_postings",
  ];
  for (const tool of observed) expect(unstagedReason(tool), tool).toEqual(expect.any(String));
  expect(unstagedReason("get_conversation")).toBeUndefined();
  expect(unstagedReason("a_tool_nobody_listed")).toBeUndefined();
  const made = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-1",
      variant: "proposal",
      seed: 1,
      clock: { kind: "relative", anchor: new Date(0).toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic coverage",
    purposeId: "proposal",
    untested: [],
  });
  for (const tool of [...observed, "a_tool_nobody_listed", "get_conversation"])
    made.operations.push({
      state: "observed",
      replayable: true,
      missing: "none",
      observation: "success",
      action: {
        actor: "C1",
        tool,
        args: {},
        bindings: [],
        captures: [],
        expect: "success",
        checks: [],
      },
      checks: [],
    });
  expect(sceneCoverage(made)).toMatchObject({
    reached: ["conversation"],
    ledgered: observed,
    unlisted: ["a_tool_nobody_listed"],
  });
});

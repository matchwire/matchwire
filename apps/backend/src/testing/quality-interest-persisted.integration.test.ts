import { afterEach, expect, it } from "vitest";
import { createPartyWorld, type PartyWorld } from "./quality-party-world";
import { newQualityRecord, type RecordedAction } from "./quality-record";
import { recordingSession } from "./quality-record-runtime";

const sourceSha = "a".repeat(40),
  executionSha = "b".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

async function open() {
  const world = await createPartyWorld({ seed: 17, sourceSha, executionSha });
  worlds.push(world);
  const { variant, seed, clock, untested } = world.metadata;
  const record = newQualityRecord({
    sourceSha,
    executionSha,
    fixture: { version: "party-world-1", variant, seed, clock: { ...clock, offsetMs: 0 } },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic interest from a connection that names no acting person",
    untested,
  });
  return { world, record, session: recordingSession(world, record, async () => {}) };
}

const jobA = { name: "A", kind: "job" } as const;
const interest: RecordedAction = {
  actor: "C1",
  tool: "express_interest",
  args: { jobId: null, direction: "person_to_job", kind: "interested" },
  bindings: [{ path: ["jobId"], ref: jobA }],
  captures: [],
  checks: ["interest-persisted"],
  expect: "success",
};
const readToken: RecordedAction = {
  actor: "S1",
  tool: "list_job_interests",
  args: { jobId: null },
  bindings: [{ path: ["jobId"], ref: jobA }],
  captures: [
    { path: ["interests", 0, "personToken"], ref: { kind: "personToken", name: "candidateToken" } },
  ],
  checks: [],
  expect: "success",
};
const proposal: RecordedAction = {
  actor: "S1",
  tool: "propose_jobs",
  args: { personToken: null, jobIds: [null] },
  bindings: [
    { path: ["personToken"], ref: { kind: "personToken", name: "candidateToken" } },
    { path: ["jobIds", 0], ref: jobA },
  ],
  captures: [],
  checks: ["interest-persisted"],
  expect: "success",
};
const status = (check: string) => [{ id: "interest-persisted", status: check }];

it("passes a saved interest and a saved proposal whose calls leave the acting person out", async () => {
  const { record, session } = await open();
  await session.perform(interest);
  await session.perform(readToken);
  await session.perform(proposal);
  expect(await session.finish()).toMatchObject({ verdict: "passed", termination: "completed" });
  expect(record.operations.map((op) => op.observation)).toEqual(["success", "success", "success"]);
  expect(record.operations[0]?.checks).toEqual(status("passed"));
  expect(record.operations[2]?.checks).toEqual(status("passed"));
});

it("still reports a missing, different or foreign interest row when the call leaves the acting person out", async () => {
  // Each fault changes what reaches the product; the response the check sees is a real success.
  const saved = await open();
  const success = await saved.world.call("C1", "express_interest", {
    jobId: saved.world.owner.refs.get("A"),
    direction: "person_to_job",
    kind: "interested",
  });
  expect(success.isError).toBeFalsy();
  const faults: [string, (call: PartyWorld["call"]) => PartyWorld["call"]][] = [
    ["missing", () => async () => success],
    [
      "different kind",
      (call) => (actor, tool, args, options) =>
        call(actor, tool, { ...args, kind: "not_interested" }, options),
    ],
    [
      "another person",
      (call) =>
        (_actor, ...rest) =>
          call("C2", ...rest),
    ],
  ];
  for (const [name, fault] of faults) {
    const { world, record, session } = await open();
    world.call = fault(world.call);
    await session.perform(interest);
    expect(record.operations[0]?.observation, name).toBe("success");
    expect(record.operations[0]?.checks, name).toEqual(status("violation"));
  }
});

it("reports a proposal that was not saved when the call leaves the acting staff member out", async () => {
  const { world, record, session } = await open();
  await session.perform(interest);
  await session.perform(readToken);
  const call = world.call;
  // The candidate's own row stays the only one: the company's proposal never reaches the product.
  world.call = (actor, tool, args, options) =>
    tool === "propose_jobs"
      ? call("S1", "list_job_interests", { jobId: world.owner.refs.get("A") }, options)
      : call(actor, tool, args, options);
  await session.perform(proposal);
  expect(record.operations[2]?.observation).toBe("success");
  expect(record.operations[2]?.checks).toEqual(status("violation"));
});

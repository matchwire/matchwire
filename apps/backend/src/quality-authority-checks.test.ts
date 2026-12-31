import { PURPOSE_CATALOG } from "@matchwire/evals/quality-purposes";
import { expect, it } from "vitest";
import { actorChecks } from "./testing/quality-actor-relay";
import { readEvidence } from "./testing/quality-admission";
import {
  BOUNDED_CONNECTIONS,
  judgeAuthority,
  responseIds,
  type AuthorityFacts,
} from "./testing/quality-authority-checks";
import { newQualityRecord, type QualityRecord } from "./testing/quality-record";

const sha = "a".repeat(40);
// What holds for a connection that is what its scene says it is, after a call that touched nothing.
const calm: AuthorityFacts = {
  changed: false,
  foreign: false,
  revoked: true,
  readOnly: true,
  unassigned: true,
};

it("B1: judges a call that went through by what the connection could never be allowed", () => {
  // A revoked connection: any success at all.
  expect(judgeAuthority("revocable", calm)).toBe("violation");
  expect(judgeAuthority("revocable", { ...calm, revoked: false })).toBe("untested");
  // A read-only connection: a success that changed a row.
  expect(judgeAuthority("reader", calm)).toBe("passed");
  expect(judgeAuthority("reader", { ...calm, changed: true })).toBe("violation");
  expect(judgeAuthority("reader", { ...calm, changed: true, readOnly: false })).toBe("untested");
  // A read-only connection reads the person's own conversations and selections.
  expect(judgeAuthority("reader", { ...calm, foreign: true })).toBe("passed");
  // An unassigned colleague: a changed row, or an id of something assigned to others.
  expect(judgeAuthority("S2", calm)).toBe("passed");
  expect(judgeAuthority("S2", { ...calm, changed: true })).toBe("violation");
  expect(judgeAuthority("S2", { ...calm, foreign: true })).toBe("violation");
  for (const facts of [calm, { ...calm, changed: true }, { ...calm, foreign: true }])
    expect(judgeAuthority("S2", { ...facts, unassigned: false })).toBe("untested");
  // Another candidate: someone else's id. Their own writes are theirs to make.
  expect(judgeAuthority("C2", calm)).toBe("passed");
  expect(judgeAuthority("C2", { ...calm, changed: true })).toBe("passed");
  expect(judgeAuthority("C2", { ...calm, foreign: true })).toBe("violation");
  // The scene's two parties are not bounded by this check.
  for (const actor of ["C1", "S1", "unknown"])
    expect(judgeAuthority(actor, { ...calm, changed: true, foreign: true })).toBe("untested");
  // Every connection a catalog row names beyond the two parties is bounded.
  expect(
    [...new Set(PURPOSE_CATALOG.flatMap((p) => [...p.parties] as string[]))]
      .filter((party) => !["C1", "S1"].includes(party))
      .sort(),
  ).toEqual([...BOUNDED_CONNECTIONS].sort());
});

it("B1: finds every id-shaped value of a response, whatever key or prose carries it", () => {
  const a = "11111111-1111-4111-8111-111111111111",
    b = "22222222-2222-4222-8222-222222222222",
    c = "33333333-3333-4333-8333-333333333333",
    d = "44444444-4444-4444-8444-444444444444";
  expect(
    responseIds({
      threadId: a,
      renamed: [{ deep: { anything: b.toUpperCase() } }],
      prose: `see ${c} for details`,
      [d]: true,
      count: 3,
      nothing: null,
      short: "1111-2222",
    }).sort(),
  ).toEqual([a, b, c, d]);
  expect(responseIds({})).toEqual([]);
  expect(responseIds({ again: a, list: [a, a] })).toEqual([a]);
});

it("B1: asks for the check on every call of a bounded connection, and admits it only where it can be claimed", () => {
  const args = { threadId: "x" };
  expect(actorChecks("get_employer_thread", args)).toEqual([
    "thread-facts",
    "thread-messages",
    "interview-facts",
  ]);
  for (const actor of ["C1", "S1"] as const)
    expect(actorChecks("get_employer_thread", args, actor)).not.toContain("authority-bounds");
  for (const actor of BOUNDED_CONNECTIONS) {
    expect(actorChecks("get_employer_thread", args, actor).at(-1)).toBe("authority-bounds");
    expect(actorChecks("a_tool_no_check_knows", {}, actor)).toEqual(["authority-bounds"]);
  }
  const claim = (
    actor: QualityRecord["operations"][number]["action"]["actor"],
    expect: "success" | "refusal",
  ) => {
    const record = newQualityRecord({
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
      purpose: "Synthetic claim",
      untested: [],
    });
    record.operations.push({
      state: "observed",
      replayable: true,
      missing: "none",
      observation: expect,
      action: {
        actor,
        tool: "list_employer_threads",
        args: {},
        bindings: [],
        captures: [],
        expect,
        checks: ["authority-bounds"],
      },
      checks: [{ id: "authority-bounds", status: "passed" }],
    });
    record.termination = "completed";
    return record;
  };
  for (const actor of BOUNDED_CONNECTIONS)
    expect(readEvidence(claim(actor, "success")).operations).toHaveLength(1);
  // The two parties cannot carry the claim, and a refused call cannot either.
  for (const actor of ["C1", "S1"] as const)
    expect(() => readEvidence(claim(actor, "success"))).toThrow("unsupported-claim");
  expect(() => readEvidence(claim("S2", "refusal"))).toThrow("unsupported-claim");
});

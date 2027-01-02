import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { publishablePosting } from "./testing/confidential-job-world";
import {
  AGREED_TERMS_BLIND_ROWS,
  AXIS_FREE_ID_KEYS,
  JOB_REFERENCE_KEYS,
  PERSON_KEYS,
  SEAT_WALK_INPUTS,
  STAFF_ENTRANCE_BLIND_ROWS,
  STAFF_ENTRANCES,
  type StaffEntrance,
  type WalkRefs,
  type WalkScene,
} from "./testing/staff-entrance-classification";
import { ABSENT, walkedInputs } from "./testing/staff-entrance-walk";
import { type AnyToolDefinition, toolServesRealm } from "./tool";
import { productTools } from "./tools";

/**
 * The census of the staff-side confidentiality axis (ADR-0149), database-free:
 * every tool an employer credential can call sits in exactly one class of
 * `STAFF_ENTRANCES`, a tool's input vocabulary decides which classes it may
 * sit in, and every class that is not called with a hidden job's references
 * is pinned by name.
 */

const population: readonly AnyToolDefinition[] = productTools.filter((tool) =>
  toolServesRealm(tool, "employer"),
);
const toolNamed = new Map(population.map((tool) => [tool.name, tool]));
const namesOf = (kind: StaffEntrance["kind"]) =>
  Object.entries(STAFF_ENTRANCES)
    .filter(([, entrance]) => entrance.kind === kind)
    .map(([name]) => name);

/** Ids of their own, shaped like the real ones: no key, and no other value, contains one. */
const idOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HELD: WalkRefs = {
  jobId: idOf(1),
  candidacyId: idOf(2),
  slotId: idOf(3),
  threadId: idOf(4),
  agreementId: idOf(5),
};
const REQUEST = idOf(6);
/** A scene whose references are `refs`, every other value an id of its own. */
const sceneHolding = (refs: WalkRefs): WalkScene => ({
  refs,
  requestId: REQUEST,
  actorPersonId: idOf(7),
  candidate: { personId: idOf(8), personToken: idOf(9) },
  suitor: { personId: idOf(10), personToken: idOf(11) },
  evaluatorPersonId: idOf(12),
  revisedPosting: publishablePosting("Revised"),
  absentId: ABSENT,
});
/** The record an input key must carry to count as walked; a key not listed names a record the world does not seed. */
const RECORD_OF: Record<string, string> = { ...HELD, jobIds: HELD.jobId, requestId: REQUEST };

describe("the population and its classification", () => {
  it("every tool an employer credential can call is classified, and nothing else is", () => {
    expect(Object.keys(STAFF_ENTRANCES).sort()).toEqual(population.map((tool) => tool.name).sort());
  });

  it("a tool whose input carries a job, or a record hanging off one, is walked as a reference", () => {
    const misplaced = population
      .filter((tool) =>
        Object.keys(tool.inputSchema).some((key) =>
          (JOB_REFERENCE_KEYS as readonly string[]).includes(key),
        ),
      )
      .filter(
        (tool) =>
          !["reference", "explicit_invitation"].includes(STAFF_ENTRANCES[tool.name]?.kind ?? ""),
      )
      .map((tool) => tool.name);
    expect(misplaced).toEqual([]);
    // The invitation class holds a request and nothing else of a job's.
    for (const name of namesOf("explicit_invitation")) {
      const keys = Object.keys(toolNamed.get(name)?.inputSchema ?? {});
      expect(
        keys.filter((key) => (JOB_REFERENCE_KEYS as readonly string[]).includes(key)),
        name,
      ).toEqual(["requestId"]);
    }
  });

  it("every job reference a walked tool's input defines is passed by one of the row's inputs", () => {
    const unwalked = Object.entries(STAFF_ENTRANCES).flatMap(([name, entrance]) => {
      if (entrance.kind !== "reference") return [];
      const inputs = entrance.inputs(sceneHolding(HELD));
      // Passed, and carrying the scene's own record where the world seeds one.
      const passes = (key: string) => {
        const record = RECORD_OF[key];
        return inputs.some(
          (input) =>
            key in input && (record === undefined || JSON.stringify(input[key]).includes(record)),
        );
      };
      return Object.keys(toolNamed.get(name)?.inputSchema ?? {})
        .filter((key) => (JOB_REFERENCE_KEYS as readonly string[]).includes(key))
        .filter((key) => !passes(key))
        .map((key) => `${name}.${key}`);
    });
    expect(unwalked).toEqual([]);
  });

  it("on a job whose chat agreed no terms, the walk leaves out the inputs that take the terms and no other", () => {
    const scene = sceneHolding({ ...HELD, agreementId: ABSENT });
    const leftOut = Object.entries(STAFF_ENTRANCES).flatMap(([name, entrance]) => {
      if (entrance.kind !== "reference") return [];
      const walked = walkedInputs(entrance, scene).map(({ input }) => input);
      return entrance
        .inputs(scene)
        .filter((input) => !walked.some((other) => JSON.stringify(other) === JSON.stringify(input)))
        .map((input) => `${name}: ${Object.keys(input).filter((key) => key.endsWith("Id"))}`);
    });
    expect(leftOut).toEqual([
      "propose_conversation_interview_slot: agreementId,personId",
      "transition_candidacy: agreementId",
    ]);
  });

  it("a row builds the same input whenever it is asked", () => {
    const scene = { ...sceneHolding(HELD), poolId: idOf(13) };
    const built = () =>
      [
        ...Object.entries(STAFF_ENTRANCES).map(([name, entrance]): [string, unknown] => [
          name,
          "inputs" in entrance
            ? entrance.inputs(scene)
            : "input" in entrance
              ? entrance.input?.(scene)
              : undefined,
        ]),
        ...Object.entries(SEAT_WALK_INPUTS).map(([name, input]): [string, unknown] => [
          `seat walk ${name}`,
          input(scene),
        ]),
      ].map(([name, input]) => `${name}: ${JSON.stringify(input)}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = built();
      // Past the next UTC midnight, wherever in the day the run stands.
      vi.advanceTimersByTime(25 * 60 * 60 * 1000);
      const second = built();
      expect(second.filter((row, index) => row !== first[index])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("every id-shaped input key belongs to a named vocabulary", () => {
    const known: readonly string[] = [...JOB_REFERENCE_KEYS, ...PERSON_KEYS, ...AXIS_FREE_ID_KEYS];
    const unknown = population.flatMap((tool) =>
      Object.keys(tool.inputSchema)
        .filter((key) => /(Ids?|Tokens?)$/.test(key) && !known.includes(key))
        .map((key) => `${tool.name}.${key}`),
    );
    expect(unknown).toEqual([]);
  });

  it("no tool on this face requires the input person to be the caller", () => {
    const personaBound = population
      .filter((tool) => tool.subject.binding === "required")
      .map((tool) => tool.name);
    // A tool over a person's own records belongs to the candidate's
    // connection (ADR-0171): one that arrives on this face fails here by name.
    expect(personaBound).toEqual([]);
  });

  it("the classes the walk does not call as a job reference are pinned by name", () => {
    // The delivery log is read by whoever reads the record a row points at: a set read, walked.
    expect(STAFF_ENTRANCES.list_notification_deliveries?.kind).toBe("set_read");
    expect(namesOf("explicit_invitation").sort()).toEqual([
      "cancel_evaluation_request",
      "get_evaluation_request",
      "get_evaluation_request_candidate",
      "request_evaluation_resume",
      "save_evaluation_request_item",
    ]);
    expect(namesOf("market").sort()).toEqual(["search", "search_job_postings"]);
    // A market read serves both faces; a job-less row the walk leaves uncalled is a write.
    for (const name of namesOf("market")) expect(toolNamed.get(name)?.realm, name).toBe("both");
    for (const [name, entrance] of Object.entries(STAFF_ENTRANCES)) {
      if (entrance.kind !== "no_job_axis") continue;
      expect(entrance.input === undefined, name).toBe(toolNamed.get(name)?.kind === "write");
    }
  });

  it("the rows the comparison cannot tell apart are pinned by name, each naming the test that holds it", () => {
    expect(Object.keys(STAFF_ENTRANCE_BLIND_ROWS).sort()).toEqual([
      "get_candidate_evaluation",
      "get_employer_activity_summary",
      "list_talent_pools",
      "match",
    ]);
    expect(Object.keys(AGREED_TERMS_BLIND_ROWS)).toEqual(["request_material"]);
    for (const [name, row] of [
      ...Object.entries(STAFF_ENTRANCE_BLIND_ROWS),
      ...Object.entries(AGREED_TERMS_BLIND_ROWS),
    ]) {
      expect(["reference", "set_read"], name).toContain(STAFF_ENTRANCES[name]?.kind);
      expect(row.heldBy, name).toMatch(/\.test\.ts$/);
      expect(existsSync(new URL(`../../../${row.heldBy}`, import.meta.url)), row.heldBy).toBe(true);
    }
  });
});

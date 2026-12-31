import type { InterestEvent } from "@matchwire/schema";
import { resolveInterestState } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { conversationTriageState } from "./conversation-inbox";

/**
 * DB-free coverage that triage state is a pure derivation over the candidate's own folded side —
 * none/accepted/passed buckets, and weak verbs never move it. The latest-wins fold and the side split
 * themselves are `@matchwire/schema`'s `interest.test.ts`.
 */

const PERSON = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";

let tick = 0;
function event(kind: InterestEvent["kind"]): InterestEvent {
  tick += 1;
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, tick));
  return {
    id: crypto.randomUUID(),
    direction: "person_to_job",
    kind,
    personToken: PERSON,
    jobId: JOB,
    occurredAt: at,
    createdAt: at,
  };
}

/** Fold events through the SAME `resolveInterestState` the read model uses, then derive. */
function triageOf(events: InterestEvent[]): ReturnType<typeof conversationTriageState> {
  const state = resolveInterestState(events);
  return conversationTriageState({
    ...(state.personToJob.strong && { strong: state.personToJob.strong.kind }),
    ...(state.personToJob.weak && { weak: state.personToJob.weak.kind }),
  });
}

describe("conversationTriageState", () => {
  it("no strong action from the viewer maps to none", () => {
    expect(triageOf([])).toBe("none");
  });

  it("interested maps to accepted", () => {
    expect(triageOf([event("interested")])).toBe("accepted");
  });

  it("withdrawn maps to passed", () => {
    expect(triageOf([event("withdrawn")])).toBe("passed");
  });

  it("not_interested maps to passed", () => {
    expect(triageOf([event("not_interested")])).toBe("passed");
  });

  it("weak verbs never move the bucket", () => {
    expect(triageOf([event("saved")])).toBe("none");
    expect(triageOf([event("dismissed")])).toBe("none");
    expect(triageOf([event("interested"), event("dismissed")])).toBe("accepted");
    expect(triageOf([event("withdrawn"), event("saved")])).toBe("passed");
  });
});

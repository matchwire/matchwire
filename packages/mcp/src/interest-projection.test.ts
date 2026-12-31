import {
  pairInterestStateSchema,
  STRONG_INTEREST_KINDS,
  WEAK_INTEREST_KINDS,
  type PairInterestState,
} from "@matchwire/schema";
import fc from "fast-check";
import { expect, it } from "vitest";
import { toPairStateOutput } from "./interest-tools";

const event = {
  eventId: fc.uuid(),
  occurredAt: fc.date({ noInvalidDate: true, min: new Date(0), max: new Date(4_000_000_000_000) }),
};
const side = fc.record({
  strong: fc.option(fc.record({ ...event, kind: fc.constantFrom(...STRONG_INTEREST_KINDS) }), {
    nil: undefined,
  }),
  weak: fc.option(fc.record({ ...event, kind: fc.constantFrom(...WEAK_INTEREST_KINDS) }), {
    nil: undefined,
  }),
});

/** The one answer of each side that the other side may read. */
const REVEALED = { personToJob: "interested", jobToPerson: "offered" } as const;

it.each(["person_to_job", "job_to_person"] as const)(
  "returns to %s its own side whole and only the standing positive answer of the other side",
  (direction) => {
    fc.assert(
      fc.property(side, side, fc.boolean(), (personToJob, jobToPerson, mutual) => {
        const state: PairInterestState = { personToJob, jobToPerson, mutual };
        const before = structuredClone(state);
        const own = direction === "person_to_job" ? "personToJob" : "jobToPerson";
        const other = direction === "person_to_job" ? "jobToPerson" : "personToJob";
        const output = toPairStateOutput(state, direction);
        expect(output[other]).not.toHaveProperty("weak");
        if (!state[own].weak) expect(output[own]).not.toHaveProperty("weak");
        expect(output[own].weak).toEqual(
          state[own].weak && {
            ...state[own].weak,
            occurredAt: state[own].weak.occurredAt.toISOString(),
          },
        );
        expect(output[own].strong).toEqual(
          state[own].strong && {
            ...state[own].strong,
            occurredAt: state[own].strong.occurredAt.toISOString(),
          },
        );
        expect(output.mutual).toBe(mutual);
        expect(pairInterestStateSchema.parse(output)).toEqual(output);
        for (const kind of [undefined, ...WEAK_INTEREST_KINDS]) {
          const varied = structuredClone(state);
          varied[other].weak = kind && {
            kind,
            eventId: "00000000-0000-4000-8000-000000000001",
            occurredAt: new Date(1),
          };
          expect(toPairStateOutput(varied, direction)).toEqual(output);
        }
        const unanswered = structuredClone(state);
        delete unanswered[other].strong;
        const silent = toPairStateOutput(unanswered, direction);
        expect(silent[other]).toStrictEqual({});
        for (const kind of STRONG_INTEREST_KINDS) {
          const strong = {
            kind,
            eventId: "00000000-0000-4000-8000-000000000002",
            occurredAt: new Date(2),
          };
          const answered = { ...state, [other]: { ...state[other], strong } };
          expect(toPairStateOutput(answered, direction)).toStrictEqual(
            kind === REVEALED[other]
              ? {
                  ...silent,
                  [other]: { strong: { ...strong, occurredAt: strong.occurredAt.toISOString() } },
                }
              : silent,
          );
        }
        expect(state).toEqual(before);
      }),
    );
  },
);

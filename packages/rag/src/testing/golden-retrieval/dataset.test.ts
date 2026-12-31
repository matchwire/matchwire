import { describe, expect, it } from "vitest";
import {
  assertGoldenDatasetIntegrity,
  goldenCorpus,
  goldenCorpusSchema,
  goldenRetrievalCases,
  goldenRetrievalCaseSchema,
} from "./dataset";

function expectWrongSideQueryRefRejected() {
  const casesWithWrongSide = structuredClone(goldenRetrievalCases);
  const second = casesWithWrongSide[0];
  if (second === undefined) throw new Error("cases fixture is empty");
  second.queryRef = "j-frontend-react"; // person->jobs case must query a person
  expect(() => assertGoldenDatasetIntegrity(goldenCorpus, casesWithWrongSide)).toThrow();
}

// Importing the fixture validates it eagerly, so schema violations fail before scoring.

describe("golden retrieval dataset (strict, fail-loud)", () => {
  it("loads the committed corpus and cases at the agreed scale (28 cases, 17+16 corpus)", () => {
    expect(goldenCorpus.persons).toHaveLength(17);
    expect(goldenCorpus.jobs).toHaveLength(16);
    expect(goldenRetrievalCases).toHaveLength(28);
    expect(goldenRetrievalCases.filter((c) => c.direction === "person->jobs")).toHaveLength(14);
    expect(goldenRetrievalCases.filter((c) => c.direction === "job->persons")).toHaveLength(12);
    expect(goldenRetrievalCases.filter((c) => c.direction === "person->persons")).toHaveLength(2);
  });

  it("keeps the two-sided slice identifiable by naming convention: one disagreement case per direction", () => {
    const recipCases = goldenRetrievalCases.filter((c) => c.id.startsWith("golden-recip-"));
    expect(recipCases.map((c) => c.direction).sort()).toEqual(["job->persons", "person->jobs"]);
    for (const recipCase of recipCases) {
      expect(recipCase.queryRef).toMatch(/^[pj]-recip-/);
    }
  });

  it("keeps the ja-lexical slice identifiable by naming convention", () => {
    const jaCases = goldenRetrievalCases.filter((c) => c.id.startsWith("golden-ja-"));
    expect(jaCases.length).toBeGreaterThanOrEqual(5);
    for (const jaCase of jaCases) {
      expect(jaCase.queryRef).toMatch(/^[pj]-ja-/);
    }
  });

  it("rejects a case with an unknown key (strict schema)", () => {
    const valid = goldenRetrievalCases[0];
    expect(() => goldenRetrievalCaseSchema.parse({ ...valid, unexpected: "field" })).toThrow();
  });

  it("rejects a case with a bad direction or an empty relevant set", () => {
    const valid = goldenRetrievalCases[0];
    expect(() =>
      goldenRetrievalCaseSchema.parse({ ...valid, direction: "jobs->person" }),
    ).toThrow();
    expect(() => goldenRetrievalCaseSchema.parse({ ...valid, relevantRefs: [] })).toThrow();
  });

  it("rejects a corpus document violating the canonical contract", () => {
    const mutated = structuredClone(goldenCorpus) as unknown as {
      persons: Array<{ profile: { basics: { name?: string } } }>;
    };
    const person = mutated.persons[0];
    if (person === undefined) throw new Error("corpus fixture is empty");
    person.profile.basics.name = ""; // canonical schema requires a non-empty name
    expect(() => goldenCorpusSchema.parse(mutated)).toThrow();
  });

  it("rejects dangling refs (referential integrity is part of the load)", () => {
    const casesWithDanglingRef = structuredClone(goldenRetrievalCases);
    const first = casesWithDanglingRef[0];
    if (first === undefined) throw new Error("cases fixture is empty");
    first.relevantRefs = ["j-nonexistent"];
    expect(() => assertGoldenDatasetIntegrity(goldenCorpus, casesWithDanglingRef)).toThrow(
      /j-nonexistent/,
    );
    // A query ref on the wrong side fails too.
    expectWrongSideQueryRefRejected();
  });

  it("rejects a person->persons case that lists its own query as relevant (the seam never returns the reference person)", () => {
    const cases = structuredClone(goldenRetrievalCases);
    const similar = cases.find((entry) => entry.direction === "person->persons");
    if (similar === undefined) throw new Error("no person->persons case in the fixture");
    similar.relevantRefs = [similar.queryRef];
    expect(() => assertGoldenDatasetIntegrity(goldenCorpus, cases)).toThrow(/queryRef as relevant/);
  });
});

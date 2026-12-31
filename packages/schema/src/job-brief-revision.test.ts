import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { JobBrief } from "./job-brief";
import {
  BRIEF_REVISION_ITEMS_MAX,
  BRIEF_REVISION_QUESTION_PREFIX,
  type BriefRevisionItem,
  type BriefRevisionItemCandidate,
  briefRevisionProposalPayloadSchema,
  briefRevisionTargetField,
  composeBriefRevision,
  seatBriefRevisionItems,
} from "./job-brief-revision";

const E1 = "0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01";
const E2 = "1b7a4c58-2f6e-4d19-b0a4-3c9e57d2af02";
const E3 = "7e3f2a10-6c5d-4b8e-8f2a-1d2e3f4a5b06";
const E4 = "4f6e8a12-5b3c-4d7e-9f01-2a3b4c5d6e07";
const SUPPLIED = [E1, E2, E4];

const brief: JobBrief = {
  meetCriteria: "Meet candidates who can explain design decisions.",
  declineCriteria:
    "Decline candidates with only contract development experience. Decline mismatched salary ranges as well.",
  salaryLatitude: null,
  talkingPoints: null,
};

const validItem: BriefRevisionItem = {
  id: "meet_add-1",
  kind: "meet_add",
  currentText: null,
  proposedText: "Meet candidates who have operated SaaS products.",
  rationale: "Repeated declines cite insufficient operations experience.",
  evidenceRefs: [E1, E2],
};

function candidate(overrides: Partial<BriefRevisionItemCandidate>): BriefRevisionItemCandidate {
  return {
    kind: "meet_add",
    currentText: "",
    proposedText: "Meet candidates who have operated SaaS products.",
    rationale: "A pattern of declines reflects limited operations experience.",
    evidenceRefs: [E1, E2],
    ...overrides,
  };
}

describe("briefRevisionProposalPayloadSchema", () => {
  it("parses a valid payload and rejects unknown keys (strict)", () => {
    const payload = { items: [validItem] };
    expect(briefRevisionProposalPayloadSchema.parse(payload)).toEqual(payload);
    expect(briefRevisionProposalPayloadSchema.safeParse({ ...payload, extra: true }).success).toBe(
      false,
    );
  });

  it("rejects malformed shapes: kind, ceilings, refs, count, id duplication", () => {
    const rephrase: BriefRevisionItem = {
      ...validItem,
      id: "decline_rephrase-1",
      kind: "decline_rephrase",
      currentText: "Decline candidates with only contract development experience.",
    };
    const items = (item: unknown) => ({ items: [item] });
    const bad: unknown[] = [
      items({ ...validItem, kind: "brief_rewrite" }),
      items({ ...validItem, proposedText: "" }),
      items({ ...validItem, proposedText: "a".repeat(501) }),
      items({ ...validItem, rationale: "a".repeat(201) }),
      items({ ...validItem, evidenceRefs: [E1] }),
      items({ ...validItem, evidenceRefs: [E1, E1] }),
      items({ ...validItem, evidenceRefs: [E1, "not-a-uuid"] }),
      // currentText is tied to the kind, both directions.
      items({ ...validItem, currentText: "Existing sentence" }),
      items({ ...rephrase, currentText: null }),
      { items: [] },
      {
        items: Array.from({ length: 6 }, (_, i) => ({ ...validItem, id: `meet_add-${i + 1}` })),
      },
      { items: [validItem, { ...validItem }] },
    ];
    for (const payload of bad) {
      expect(briefRevisionProposalPayloadSchema.safeParse(payload).success).toBe(false);
    }
  });
});

describe("seatBriefRevisionItems", () => {
  const seat = (candidates: BriefRevisionItemCandidate[]) =>
    seatBriefRevisionItems(candidates, { brief, evidenceIds: SUPPLIED });

  it("seats a valid item with a deterministic id and keeps only deduped valid refs", () => {
    const seated = seat([candidate({ evidenceRefs: [E1, E1, E2] })]);
    expect(seated.dropped).toBe(0);
    expect(seated.items).toEqual([
      {
        id: "meet_add-1",
        kind: "meet_add",
        currentText: null,
        proposedText: "Meet candidates who have operated SaaS products.",
        rationale: "A pattern of declines reflects limited operations experience.",
        evidenceRefs: [E1, E2],
      },
    ]);
  });

  it.each<[string, BriefRevisionItemCandidate]>([
    ["unknown kind", candidate({ kind: "field_rewrite" })],
    ["empty proposedText", candidate({ proposedText: "  " })],
    ["proposedText over ceiling", candidate({ proposedText: "a".repeat(501) })],
    ["empty rationale", candidate({ rationale: "" })],
    ["rationale over ceiling", candidate({ rationale: "a".repeat(201) })],
    ["a ref the prompt never supplied", candidate({ evidenceRefs: [E1, E3] })],
    ["fewer than 2 valid refs", candidate({ evidenceRefs: [E1, E1] })],
    [
      "rephrase with zero occurrences",
      candidate({
        kind: "decline_rephrase",
        currentText: "Nonexistent sentence.",
        proposedText: "Specify when to revisit timing-related declines.",
      }),
    ],
    [
      "rephrase with two occurrences",
      candidate({
        kind: "decline_rephrase",
        currentText: "Decline",
        proposedText: "Specify when to revisit timing-related declines.",
      }),
    ],
    [
      "no-op text already present in the field",
      candidate({ proposedText: "Meet candidates who can explain design decisions." }),
    ],
    [
      "single-item composition violating the lint",
      candidate({ proposedText: "35歳以下で体力のある人には会う。" }),
    ],
  ])("drops %s and counts it", (_label, bad) => {
    const seated = seat([candidate({}), bad]);
    expect(seated.items).toHaveLength(1);
    expect(seated.dropped).toBe(1);
  });

  it("drops duplicates of an earlier seated item on the same field", () => {
    const seated = seat([
      candidate({}),
      candidate({ rationale: "Same suggestion in other words." }),
    ]);
    expect(seated.items).toHaveLength(1);
    expect(seated.dropped).toBe(1);
  });

  it("caps at the item ceiling and counts the overflow", () => {
    const many = Array.from({ length: BRIEF_REVISION_ITEMS_MAX + 2 }, (_, i) =>
      candidate({ proposedText: `Independent suggestion ${i + 1}.` }),
    );
    const seated = seat(many);
    expect(seated.dropped).toBe(2);
    expect(seated.items.map((item) => item.id)).toEqual([
      "meet_add-1",
      "meet_add-2",
      "meet_add-3",
      "meet_add-4",
      "meet_add-5",
    ]);
  });

  it("zero seated items is representable (the caller stores nothing)", () => {
    const seated = seat([candidate({ evidenceRefs: [E3, E3] })]);
    expect(seated.items).toEqual([]);
    expect(seated.dropped).toBe(1);
  });
});

describe("composeBriefRevision", () => {
  it("appends to a filled field with a blank line and fills an empty field bare", () => {
    const appended = composeBriefRevision(brief, [validItem]);
    expect(appended.meetCriteria).toBe(
      `Meet candidates who can explain design decisions.\n\n${validItem.proposedText}`,
    );
    const filled = composeBriefRevision({ ...brief, meetCriteria: null }, [validItem]);
    expect(filled.meetCriteria).toBe(validItem.proposedText);
    // Untouched fields pass through byte-identical.
    expect(appended.declineCriteria).toBe(brief.declineCriteria);
    expect(appended.salaryLatitude).toBeNull();
  });

  it("prefixes a question_add with the intake tray's interview-confirmation prefix", () => {
    const composed = composeBriefRevision(brief, [
      {
        ...validItem,
        id: "question_add-1",
        kind: "question_add",
        proposedText: "Any recent experience on call?",
      },
    ]);
    expect(composed.meetCriteria).toBe(
      `Meet candidates who can explain design decisions.\n\n${BRIEF_REVISION_QUESTION_PREFIX}Any recent experience on call?`,
    );
  });

  it("replaces the unique occurrence for decline_rephrase and throws when the anchor moved", () => {
    const rephrase: BriefRevisionItem = {
      ...validItem,
      id: "decline_rephrase-1",
      kind: "decline_rephrase",
      currentText: "Decline candidates with only contract development experience.",
      proposedText:
        "Ask candidates with only contract development experience about interest in our product.",
    };
    const composed = composeBriefRevision(brief, [rephrase]);
    expect(composed.declineCriteria).toBe(
      "Ask candidates with only contract development experience about interest in our product. Decline mismatched salary ranges as well.",
    );
    expect(() =>
      composeBriefRevision({ ...brief, declineCriteria: "Different content." }, [rephrase]),
    ).toThrow(/exactly one occurrence/);
  });

  it("applies items in order across both fields", () => {
    const composed = composeBriefRevision(brief, [
      validItem,
      {
        ...validItem,
        id: "decline_rephrase-1",
        kind: "decline_rephrase",
        currentText: "Decline mismatched salary ranges as well.",
        proposedText: "Check the maximum salary before deciding.",
      },
    ]);
    expect(composed.meetCriteria).toContain(validItem.proposedText);
    expect(composed.declineCriteria).toBe(
      "Decline candidates with only contract development experience. Check the maximum salary before deciding.",
    );
  });

  it("property: a rephrase removes the current sentence and lands the proposed one", () => {
    const alpha = (chars: string, min: number) =>
      fc
        .array(fc.constantFrom(...chars.split("")), { minLength: min, maxLength: 40 })
        .map((letters) => letters.join(""));
    fc.assert(
      fc.property(
        alpha("xyz", 0),
        alpha("abc", 1),
        alpha("xyz", 0),
        alpha("123", 1),
        (prefix, currentText, suffix, proposedText) => {
          const document: JobBrief = {
            ...brief,
            declineCriteria: `${prefix}${currentText}${suffix}`,
          };
          const composed = composeBriefRevision(document, [
            {
              ...validItem,
              id: "decline_rephrase-1",
              kind: "decline_rephrase",
              currentText,
              proposedText,
            },
          ]);
          const result = composed.declineCriteria ?? "";
          expect(result).toBe(`${prefix}${proposedText}${suffix}`);
          expect(result.includes(currentText)).toBe(false);
          expect(result.includes(proposedText)).toBe(true);
        },
      ),
    );
  });

  it("property: an append always retains the current text and lands the proposed one", () => {
    const texts = fc
      .array(fc.constantFrom(..."€₹₩₿xyz123".split("")), { minLength: 1, maxLength: 40 })
      .map((letters) => letters.join(""));
    fc.assert(
      fc.property(texts, texts, (current, proposedText) => {
        const composed = composeBriefRevision({ ...brief, meetCriteria: current }, [
          { ...validItem, proposedText },
        ]);
        expect(composed.meetCriteria).toBe(`${current}\n\n${proposedText}`);
      }),
    );
  });
});

describe("briefRevisionTargetField", () => {
  it("derives the edited field from the kind (never stored twice)", () => {
    expect(briefRevisionTargetField("meet_add")).toBe("meetCriteria");
    expect(briefRevisionTargetField("question_add")).toBe("meetCriteria");
    expect(briefRevisionTargetField("decline_rephrase")).toBe("declineCriteria");
  });
});

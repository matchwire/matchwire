import { BRIEF_REVISION_ITEMS_MAX, type JobBrief } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import {
  briefRevisionExtractionSchema,
  type ProposeBriefRevisionInput,
  proposeBriefRevision,
  renderRevisionCriteria,
  renderRevisionEvidence,
} from "./propose-brief-revision";

const DECLINE_EVIDENCE_ID = "0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01";
const EVALUATION_EVIDENCE_ID = "1b7a4c58-2f6e-4d19-b0a4-3c9e57d2af02";

const brief: JobBrief = {
  meetCriteria: "Meet those who can explain design decisions.",
  declineCriteria: "Decline if all experience is in contract work.",
  salaryLatitude: null,
  talkingPoints: null,
};

const input = (): ProposeBriefRevisionInput => ({
  brief,
  criteria: [{ id: "meet-1", kind: "meet", text: "Can explain design decisions" }],
  evidence: [
    {
      id: DECLINE_EVIDENCE_ID,
      kind: "decline:requirements_unmet",
      note: "Insufficient operations experience",
      occurredAt: "2026-07-30T00:00:00.000Z",
    },
    {
      id: EVALUATION_EVIDENCE_ID,
      kind: "evaluation:B",
      note: "Little detail on operations",
      occurredAt: "2026-07-31T00:00:00.000Z",
    },
  ],
  locale: "ja",
});

describe("proposeBriefRevision", () => {
  it("seats a grounded item through the injected extract", async () => {
    const extract = vi.fn(async () => ({
      items: [
        {
          kind: "meet_add",
          currentText: "",
          proposedText: "Meet people who operated SaaS products.",
          rationale: "Repeated declines for lack of operations experience.",
          evidenceRefs: [DECLINE_EVIDENCE_ID, EVALUATION_EVIDENCE_ID],
        },
      ],
    }));
    const seated = await proposeBriefRevision(input(), { extract });
    expect(extract).toHaveBeenCalledOnce();
    expect(seated).toEqual({
      items: [
        {
          id: "meet_add-1",
          kind: "meet_add",
          currentText: null,
          proposedText: "Meet people who operated SaaS products.",
          rationale: "Repeated declines for lack of operations experience.",
          evidenceRefs: [DECLINE_EVIDENCE_ID, EVALUATION_EVIDENCE_ID],
        },
      ],
      dropped: 0,
    });
  });

  it("a hallucinated ref or kind is a seat drop, not a failure", async () => {
    const extract = vi.fn(async () => ({
      items: [
        {
          kind: "meet_add",
          currentText: "",
          proposedText: "Proposal with nonexistent evidence.",
          rationale: "Fabricated evidence.",
          evidenceRefs: [DECLINE_EVIDENCE_ID, "7e3f2a10-6c5d-4b8e-8f2a-1d2e3f4a5b06"],
        },
        {
          kind: "brief_rewrite",
          currentText: "",
          proposedText: "Rewrite everything.",
          rationale: "Unknown kind.",
          evidenceRefs: [DECLINE_EVIDENCE_ID, EVALUATION_EVIDENCE_ID],
        },
      ],
    }));
    const seated = await proposeBriefRevision(input(), { extract });
    expect(seated).toEqual({ items: [], dropped: 2 });
  });

  it("caps items at BRIEF_REVISION_ITEMS_MAX — the same value the prompt passes as maxItems", () => {
    const item = (i: number) => ({
      kind: "meet_add",
      currentText: "",
      proposedText: `Proposal ${i}.`,
      rationale: "The same reason recurs.",
      evidenceRefs: [DECLINE_EVIDENCE_ID, EVALUATION_EVIDENCE_ID],
    });
    const atMax = {
      items: Array.from({ length: BRIEF_REVISION_ITEMS_MAX }, (_, i) => item(i)),
    };
    expect(briefRevisionExtractionSchema.safeParse(atMax).success).toBe(true);
    const overMax = {
      items: Array.from({ length: BRIEF_REVISION_ITEMS_MAX + 1 }, (_, i) => item(i)),
    };
    // An over-limit array fails `generateObject` validation in the default
    // extract and lands on the existing null failure band (nothing stored,
    // tomorrow retries).
    expect(briefRevisionExtractionSchema.safeParse(overMax).success).toBe(false);
  });

  it("returns null on the LLM failure band (nothing storable)", async () => {
    const extract = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(await proposeBriefRevision(input(), { extract })).toBeNull();
  });

  it("returns null without calling the LLM when no evidence was supplied", async () => {
    const extract = vi.fn(async () => ({ items: [] }));
    expect(await proposeBriefRevision({ ...input(), evidence: [] }, { extract })).toBeNull();
    expect(extract).not.toHaveBeenCalled();
  });
});

describe("renderers", () => {
  it("projects evidence lines with id, kind, time and note (empty note named)", () => {
    const rendered = renderRevisionEvidence(input().evidence);
    expect(rendered).toBe(
      `- [decline:requirements_unmet] ${DECLINE_EVIDENCE_ID} (2026-07-30T00:00:00.000Z): Insufficient operations experience\n` +
        `- [evaluation:B] ${EVALUATION_EVIDENCE_ID} (2026-07-31T00:00:00.000Z): Little detail on operations`,
    );
    expect(
      renderRevisionEvidence([
        {
          id: DECLINE_EVIDENCE_ID,
          kind: "decline:company_unfit",
          note: "",
          occurredAt: "2026-07-30T00:00:00.000Z",
        },
      ]),
    ).toContain("(no note)");
  });

  it("projects criteria lines and names the empty case", () => {
    expect(renderRevisionCriteria(input().criteria)).toBe(
      "- [meet] meet-1: Can explain design decisions",
    );
    expect(renderRevisionCriteria([])).toBe("(none derived yet)");
  });
});

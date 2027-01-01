import { afterEach, describe, expect, it } from "vitest";
import { loadEdition } from "../loader";
import { loadInlineEdition, resetEditionState } from "../testing";
import { editionMetadataSlot } from "./metadata";
import {
  acceptsNewRelationship,
  acceptsNewRelationshipForJobs,
  type OrganizationRelationshipGate,
  organizationRelationshipGateSlot,
  type RelationshipAnswer,
  type RelationshipQuestion,
} from "./relationship-gate";

const METADATA = { name: "@matchwire/slots-relationship-gate-test", version: "0.0.1" };
const REFUSED: RelationshipAnswer = {
  accepts: false,
  refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
};

async function loadWith(gate: OrganizationRelationshipGate): Promise<void> {
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(organizationRelationshipGateSlot, gate);
  });
}

afterEach(() => {
  resetEditionState();
});

describe("organizationRelationshipGateSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(organizationRelationshipGateSlot.id).toBe("organization-relationship-gate");
    expect(organizationRelationshipGateSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:organization-relationship-gate"),
    );
  });
});

describe("the gate type — what a slot accepts at compile time", () => {
  it("an implementation may need less than the question, never more", () => {
    const gate: OrganizationRelationshipGate = {
      // @ts-expect-error — the slot hands over the question only; an implementation cannot require more.
      accepts: async (question: RelationshipQuestion & { readonly viewerId: string }) =>
        question.viewerId === "" ? REFUSED : { accepts: true },
      acceptsForJobs: async () => new Map(),
    };
    const needsLess: OrganizationRelationshipGate = {
      accepts: async () => ({ accepts: true }),
      acceptsForJobs: async () => new Map(),
    };
    void gate;
    void needsLess;
  });

  it("a refusal carries the mark for chosen jobs or leaves it out, and the mark says one thing", () => {
    const refusal = { reason: "test_ee_refusal", message: "test-ee refuses this one" };
    const plain: RelationshipAnswer = { accepts: false, refusal };
    const marked: RelationshipAnswer = {
      accepts: false,
      refusal: { ...refusal, appliesToChosenJobs: true },
    };
    const denied: RelationshipAnswer = {
      accepts: false,
      // @ts-expect-error — a refusal that does not reach chosen jobs leaves the mark out.
      refusal: { ...refusal, appliesToChosenJobs: false },
    };
    void plain;
    void marked;
    void denied;
  });
});

describe("acceptsNewRelationship — community accepts", () => {
  it("answers accept for either act without consulting anything", async () => {
    await loadEdition({ env: {} });
    await expect(
      acceptsNewRelationship({ organizationId: "org-1", action: "start" }),
    ).resolves.toEqual({ accepts: true });
    await expect(
      acceptsNewRelationship({ organizationId: "org-1", action: "propose", jobId: "job-1" }),
    ).resolves.toEqual({ accepts: true });
  });
});

describe("acceptsNewRelationship — a registered module answers", () => {
  it("can return individual refusals with either organization verdict", async () => {
    const jobRefusals = new Map([["job", REFUSED.refusal]]);
    await loadWith({
      accepts: async ({ action, includeJobRefusals }) => ({
        ...(action === "start" ? { accepts: true as const } : REFUSED),
        ...(includeJobRefusals && { jobRefusals }),
      }),
      acceptsForJobs: async () => new Map(),
    });
    for (const action of ["start", "propose"] as const) {
      const answer = await acceptsNewRelationship({
        organizationId: "org",
        action,
        includeJobRefusals: true,
      });
      expect(answer.jobRefusals).toBe(jobRefusals);
      expect(answer.accepts).toBe(action === "start");
    }
  });

  it("hands the question over as given and returns the module's answer as given", async () => {
    const asked: RelationshipQuestion[] = [];
    await loadWith({
      accepts: async (question) => {
        asked.push(question);
        return question.action === "propose" ? REFUSED : { accepts: true };
      },
      acceptsForJobs: async () => new Map(),
    });
    const start: RelationshipQuestion = { organizationId: "org-1", action: "start" };
    const propose: RelationshipQuestion = { organizationId: "org-1", action: "propose" };
    await expect(acceptsNewRelationship(start)).resolves.toEqual({ accepts: true });
    const refused = await acceptsNewRelationship(propose);
    expect(refused).toBe(REFUSED);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toBe(start);
    expect(asked[1]).toBe(propose);
  });

  it("rejects when the module throws — the reader catches nothing", async () => {
    const outage = new Error("the module could not answer");
    await loadWith({
      accepts: async () => {
        throw outage;
      },
      acceptsForJobs: async () => new Map(),
    });
    await expect(acceptsNewRelationship({ organizationId: "org-1", action: "start" })).rejects.toBe(
      outage,
    );
  });
});

describe("acceptsNewRelationshipForJobs", () => {
  it("community: every id handed in accepts, each id once, and nothing else", async () => {
    await loadEdition({ env: {} });
    const answers = await acceptsNewRelationshipForJobs({
      organizationId: "org-1",
      action: "start",
      jobIds: ["job-1", "job-2", "job-3"],
    });
    expect([...answers.keys()]).toEqual(["job-1", "job-2", "job-3"]);
    expect([...answers.values()]).toEqual([
      { accepts: true },
      { accepts: true },
      { accepts: true },
    ]);
  });

  it("community: no ids, no answers", async () => {
    await loadEdition({ env: {} });
    const answers = await acceptsNewRelationshipForJobs({
      organizationId: "org-1",
      action: "start",
      jobIds: [],
    });
    expect(answers.size).toBe(0);
  });

  it("a registered module's map is handed back as given, and a throw rejects", async () => {
    const map = new Map<string, RelationshipAnswer>([
      ["job-1", { accepts: true }],
      ["job-2", REFUSED],
    ]);
    await loadWith({ accepts: async () => ({ accepts: true }), acceptsForJobs: async () => map });
    await expect(
      acceptsNewRelationshipForJobs({
        organizationId: "org-1",
        action: "start",
        jobIds: ["job-1", "job-2"],
      }),
    ).resolves.toBe(map);
    const outage = new Error("the module could not answer");
    await loadWith({
      accepts: async () => ({ accepts: true }),
      acceptsForJobs: async () => {
        throw outage;
      },
    });
    await expect(
      acceptsNewRelationshipForJobs({
        organizationId: "org-1",
        action: "start",
        jobIds: ["job-1"],
      }),
    ).rejects.toBe(outage);
  });
});

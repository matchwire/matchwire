import { afterEach, describe, expect, it } from "vitest";
import { editionMetadataSlot } from "../slots/metadata";
import {
  acceptsNewRelationship,
  acceptsNewRelationshipForJobs,
  organizationRelationshipGateSlot,
  type RelationshipAnswer,
} from "../slots/relationship-gate";
import { loadInlineEdition, oneRelationshipGate, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/testing-relationship-gate-test", version: "0.0.1" };
const REFUSED: RelationshipAnswer = {
  accepts: false,
  refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
};

afterEach(() => {
  resetEditionState();
});

describe("oneRelationshipGate", () => {
  it("is a plain object with the two members and an empty call log", () => {
    const fake = oneRelationshipGate(() => ({ accepts: true }));
    expect(Object.getPrototypeOf(fake)).toBe(Object.prototype);
    expect(Object.keys(fake).sort()).toEqual(["accepts", "acceptsForJobs", "calls"]);
    expect(fake.calls).toEqual([]);
  });

  it("registered: the singular reader returns decide's answer and the question is logged as given", async () => {
    const fake = oneRelationshipGate((question) =>
      question.action === "propose" ? REFUSED : { accepts: true },
    );
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(organizationRelationshipGateSlot, fake);
    });
    const start = { organizationId: "org-1", action: "start" } as const;
    const propose = { organizationId: "org-2", action: "propose" } as const;
    await expect(acceptsNewRelationship(start)).resolves.toEqual({ accepts: true });
    await expect(acceptsNewRelationship(propose)).resolves.toBe(REFUSED);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toBe(start);
    expect(fake.calls[1]).toBe(propose);
  });

  it("registered: the plural reader asks decide once per id with that id in place of the list", async () => {
    const fake = oneRelationshipGate((question) =>
      question.jobId === "job-2" ? REFUSED : { accepts: true },
    );
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(organizationRelationshipGateSlot, fake);
    });
    const answers = await acceptsNewRelationshipForJobs({
      organizationId: "org-1",
      action: "start",
      jobIds: ["job-1", "job-2"],
    });
    expect([...answers.entries()]).toEqual([
      ["job-1", { accepts: true }],
      ["job-2", REFUSED],
    ]);
    expect(fake.calls).toEqual([
      { organizationId: "org-1", action: "start", jobId: "job-1" },
      { organizationId: "org-1", action: "start", jobId: "job-2" },
    ]);
    // Each question is its own object: a test may hold on to one.
    expect(fake.calls[0]).not.toBe(fake.calls[1]);
  });

  it("a decide that throws rejects the reader — the fake catches nothing either", async () => {
    const outage = new Error("decide could not answer");
    const fake = oneRelationshipGate(() => {
      throw outage;
    });
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(organizationRelationshipGateSlot, fake);
    });
    await expect(acceptsNewRelationship({ organizationId: "org-1", action: "start" })).rejects.toBe(
      outage,
    );
    await expect(
      acceptsNewRelationshipForJobs({ organizationId: "org-1", action: "start", jobIds: ["j"] }),
    ).rejects.toBe(outage);
  });

  it("two fakes keep separate logs", () => {
    const first = oneRelationshipGate(() => ({ accepts: true }));
    const second = oneRelationshipGate(() => ({ accepts: true }));
    expect(first.calls).not.toBe(second.calls);
  });
});

import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import { afterEach, describe, expect, it } from "vitest";
import { isNewMatchingPaused, jobsNotAccepting } from "./matching-pause";

/**
 * The worker tier's edition read: the pause, which is the one question of
 * the organization relationship gate asked for the act of starting (community
 * accepts, a registered gate's verdict is the answer, nothing else is
 * consulted).
 */

afterEach(() => {
  resetEditionState();
});

/** A fake EE that registers no gate: metadata alone. */
async function loadModuleWithoutGate(): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
  });
}

describe("isNewMatchingPaused", () => {
  it("community: false without consulting anything", async () => {
    resetEditionState();
    await loadEdition({ env: {} });
    expect(await isNewMatchingPaused("org-1")).toBe(false);
  });

  it("a gate that refuses the start pauses; one that accepts does not; the question names the organization", async () => {
    const refusing = oneRelationshipGate(() => ({
      accepts: false,
      refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
    }));
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, refusing);
    });
    expect(await isNewMatchingPaused("org-42")).toBe(true);
    expect(refusing.calls).toEqual([{ organizationId: "org-42", action: "start" }]);
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(
        organizationRelationshipGateSlot,
        oneRelationshipGate(() => ({ accepts: true })),
      );
    });
    expect(await isNewMatchingPaused("org-42")).toBe(false);
  });

  it("a module that registers no gate leaves the community answer", async () => {
    await loadModuleWithoutGate();
    expect(await isNewMatchingPaused("org-1")).toBe(false);
  });
});

describe("jobsNotAccepting", () => {
  const REFUSES = {
    accepts: false,
    refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
  } as const;

  async function loadGate(gate: ReturnType<typeof oneRelationshipGate>): Promise<void> {
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, gate);
    });
  }

  it("community: the empty set without consulting anything", async () => {
    resetEditionState();
    await loadEdition({ env: {} });
    expect(await jobsNotAccepting("org-1", ["job-1", "job-2"])).toEqual(new Set());
  });

  it("a registered gate: the ids it refuses, asked once per id for the act of starting", async () => {
    const gate = oneRelationshipGate(({ jobId }) =>
      jobId === "job-2" ? REFUSES : { accepts: true },
    );
    await loadGate(gate);
    expect(await jobsNotAccepting("org-42", ["job-1", "job-2", "job-3"])).toEqual(
      new Set(["job-2"]),
    );
    expect(gate.calls).toEqual([
      { organizationId: "org-42", action: "start", jobId: "job-1" },
      { organizationId: "org-42", action: "start", jobId: "job-2" },
      { organizationId: "org-42", action: "start", jobId: "job-3" },
    ]);
  });

  it("an organization the gate refuses: every id handed in", async () => {
    await loadGate(oneRelationshipGate(() => REFUSES));
    expect(await jobsNotAccepting("org-42", ["job-1", "job-2"])).toEqual(
      new Set(["job-1", "job-2"]),
    );
    expect(await jobsNotAccepting("org-42", [])).toEqual(new Set());
  });
});

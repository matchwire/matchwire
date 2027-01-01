import {
  type EditionRegistry,
  editionMetadataSlot,
  type OrganizationRelationshipGate,
  organizationRelationshipGateSlot,
  type RelationshipAnswer,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertAcceptsNewRelationshipForJob,
  assertNewMatchingNotPaused,
  discoveryExclusion,
  isJobExcluded,
  isNewMatchingPaused,
  matchingPauseRefusal,
  proposalJobRefusalFor,
  proposalOrganizationRefusalFor,
  proposalRefusalForJob,
  proposalRefusalForOrganization,
  startRefusalForOrganization,
} from "./matching-pause";
import { restoreCommunityEdition } from "./testing/paused-organizations";
import { ToolRefusedError } from "./tool";

// `matchingPauseRefusal` reads the job's state before it asks the edition.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: () => ({}) as never,
  getRequisitionState: async (_db: unknown, _context: unknown, jobId: string) =>
    jobId === "job-on-hold" ? "on_hold" : "open",
}));

/**
 * The MCP-tier reads of the one question of the organization relationship
 * gate, and their envelopes. Community accepts before any read; a registered
 * gate's verdict is this tier's answer. Both arms relay the module's
 * `reason` and sentence verbatim — the organization's and the job's alike.
 * What the real module does while sales are dark or its derivation fails is
 * the module's own rule, pinned on its side.
 */

afterEach(() => {
  resetEditionState();
});

const ACCEPTS: RelationshipAnswer = { accepts: true };
const REFUSES = {
  accepts: false,
  refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
} satisfies RelationshipAnswer;
const JOB_REFUSES: RelationshipAnswer = {
  accepts: false,
  refusal: { reason: "test_ee_job_refusal", message: "test-ee closes this one job" },
};

/** Refuses the job axis alone: the organization accepts, a question naming a job does not. */
const jobGate = () =>
  oneRelationshipGate(({ jobId }) => (jobId === undefined ? ACCEPTS : JOB_REFUSES));

/** A fake EE with the gate alone: the one question is all these reads consult. */
async function loadGate(gate: OrganizationRelationshipGate): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(organizationRelationshipGateSlot, gate);
  });
}

/** A fake EE that registers no gate: metadata alone. */
async function loadModuleWithoutGate(): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
  });
}

describe("isNewMatchingPaused", () => {
  it("resolves false in community without consulting anything", async () => {
    await restoreCommunityEdition();
    expect(await isNewMatchingPaused("org-1")).toBe(false);
  });

  it("asks the gate for the act of starting, with the organization, and returns its verdict", async () => {
    const gate = oneRelationshipGate(() => REFUSES);
    await loadGate(gate);
    expect(await isNewMatchingPaused("org-42")).toBe(true);
    expect(gate.calls).toEqual([{ organizationId: "org-42", action: "start" }]);
    await loadGate(oneRelationshipGate(() => ACCEPTS));
    expect(await isNewMatchingPaused("org-42")).toBe(false);
  });

  it("a module that registers no gate: the answer is community's", async () => {
    await loadModuleWithoutGate();
    expect(await isNewMatchingPaused("org-1")).toBe(false);
  });
});

describe("proposalRefusalForOrganization", () => {
  it("community: null, consulting nothing", async () => {
    await restoreCommunityEdition();
    expect(await proposalRefusalForOrganization("org-1")).toBeNull();
  });

  it("asks the gate for the act of proposing, with the organization alone, and hands its refusal back as given", async () => {
    const gate = oneRelationshipGate((question) =>
      question.action === "propose" ? REFUSES : ACCEPTS,
    );
    await loadGate(gate);
    expect(await proposalRefusalForOrganization("org-42")).toEqual({
      reason: "test_ee_refusal",
      message: "test-ee refuses this one",
    });
    expect(gate.calls).toEqual([{ organizationId: "org-42", action: "propose" }]);
  });

  it("hands a refusal marked for chosen jobs back with its mark", async () => {
    const marked = { ...REFUSES.refusal, appliesToChosenJobs: true } as const;
    await loadGate(oneRelationshipGate(() => ({ accepts: false, refusal: marked })));
    expect(await proposalRefusalForOrganization("org-42")).toEqual(marked);
  });

  it("a gate that accepts the proposal: null", async () => {
    await loadGate(oneRelationshipGate(() => ACCEPTS));
    expect(await proposalRefusalForOrganization("org-42")).toBeNull();
  });

  it("a module that registers no gate: the answer is community's", async () => {
    await loadModuleWithoutGate();
    expect(await proposalRefusalForOrganization("org-1")).toBeNull();
  });
});

describe("startRefusalForOrganization", () => {
  it("community: null, consulting nothing", async () => {
    await restoreCommunityEdition();
    expect(await startRefusalForOrganization("org-1")).toBeNull();
  });

  it("asks the gate for the act of starting, with the organization alone, and hands its refusal back as given", async () => {
    const gate = oneRelationshipGate(() => REFUSES);
    await loadGate(gate);
    expect(await startRefusalForOrganization("org-42")).toEqual({
      reason: "test_ee_refusal",
      message: "test-ee refuses this one",
    });
    expect(gate.calls).toEqual([{ organizationId: "org-42", action: "start" }]);
  });

  it("a gate that accepts: null", async () => {
    await loadGate(oneRelationshipGate(() => ACCEPTS));
    expect(await startRefusalForOrganization("org-42")).toBeNull();
  });

  it("a module that registers no gate: the answer is community's", async () => {
    await loadModuleWithoutGate();
    expect(await startRefusalForOrganization("org-1")).toBeNull();
  });
});

describe("assertNewMatchingNotPaused", () => {
  it("community passes without consulting anything", async () => {
    await restoreCommunityEdition();
    await expect(assertNewMatchingNotPaused("org-1")).resolves.toBeUndefined();
  });

  it("relays the module's reason and sentence verbatim when the organization is refused", async () => {
    const gate = oneRelationshipGate(() => REFUSES);
    await loadGate(gate);
    const thrown = await assertNewMatchingNotPaused("org-1").catch((error) => error);
    expect(thrown).toBeInstanceOf(ToolRefusedError);
    expect((thrown as ToolRefusedError).message).toBe("test-ee refuses this one");
    expect((thrown as ToolRefusedError).payload).toEqual({
      code: "refused",
      reason: "test_ee_refusal",
    });
    expect(gate.calls).toEqual([{ organizationId: "org-1", action: "start" }]);
  });

  it("passes silently when the module accepts", async () => {
    await loadGate(oneRelationshipGate(() => ACCEPTS));
    await expect(assertNewMatchingNotPaused("org-1")).resolves.toBeUndefined();
  });
});

describe("assertAcceptsNewRelationshipForJob", () => {
  it("community passes without consulting anything", async () => {
    await restoreCommunityEdition();
    await expect(assertAcceptsNewRelationshipForJob("org-1", "job-1")).resolves.toBeUndefined();
  });

  it("asks for the act of starting with the job, and relays the module's reason and sentence verbatim", async () => {
    const gate = jobGate();
    await loadGate(gate);
    const thrown = await assertAcceptsNewRelationshipForJob("org-1", "job-1").catch((e) => e);
    expect(thrown).toBeInstanceOf(ToolRefusedError);
    expect((thrown as ToolRefusedError).message).toBe("test-ee closes this one job");
    expect((thrown as ToolRefusedError).payload).toEqual({
      code: "refused",
      reason: "test_ee_job_refusal",
    });
    expect(gate.calls).toEqual([{ organizationId: "org-1", action: "start", jobId: "job-1" }]);
  });

  it("passes silently when the module accepts the job", async () => {
    await loadGate(oneRelationshipGate(() => ACCEPTS));
    await expect(assertAcceptsNewRelationshipForJob("org-1", "job-1")).resolves.toBeUndefined();
  });

  it("a module that throws rejects this tier too — nothing is caught here", async () => {
    const outage = new Error("pg: connection refused");
    await loadGate({
      accepts: async () => {
        throw outage;
      },
      acceptsForJobs: async () => new Map(),
    });
    await expect(assertAcceptsNewRelationshipForJob("org-1", "job-1")).rejects.toBe(outage);
  });
});

describe("isJobExcluded", () => {
  it("community: false, consulting nothing", async () => {
    await restoreCommunityEdition();
    expect(await isJobExcluded("org-1", "job-1", 3)).toBe(false);
  });

  it("asks for the act of starting with the job and the places held, and returns the verdict", async () => {
    const gate = jobGate();
    await loadGate(gate);
    expect(await isJobExcluded("org-1", "job-1", 2)).toBe(true);
    expect(gate.calls).toEqual([
      { organizationId: "org-1", action: "start", jobId: "job-1", heldPlaces: 2 },
    ]);
    await loadGate(oneRelationshipGate(() => ACCEPTS));
    expect(await isJobExcluded("org-1", "job-1", 0)).toBe(false);
  });
});

describe("proposalRefusalForJob", () => {
  it("community: null, consulting nothing", async () => {
    await restoreCommunityEdition();
    expect(await proposalRefusalForJob("org-1", "job-1")).toBeNull();
  });

  it("asks for the act of proposing with the job, and hands the module's refusal back as given", async () => {
    const gate = jobGate();
    await loadGate(gate);
    expect(await proposalRefusalForJob("org-1", "job-1")).toEqual({
      reason: "test_ee_job_refusal",
      message: "test-ee closes this one job",
    });
    expect(gate.calls).toEqual([{ organizationId: "org-1", action: "propose", jobId: "job-1" }]);
    await loadGate(oneRelationshipGate(() => ACCEPTS));
    expect(await proposalRefusalForJob("org-1", "job-1")).toBeNull();
  });
});

describe("a caller inside a transaction hands it over on the question", () => {
  it("the four helpers a choke point calls carry the handle as the question's `db`, and a caller that hands none sends the question without one", async () => {
    const gate = oneRelationshipGate(() => ACCEPTS);
    await loadGate(gate);
    const tx = { rollback: () => undefined };
    await isNewMatchingPaused("org-1", tx);
    await isJobExcluded("org-1", "job-1", 2, tx);
    await proposalOrganizationRefusalFor("org-1")(tx);
    await proposalJobRefusalFor("org-1")("job-1", tx);
    expect(gate.calls).toHaveLength(4);
    for (const question of gate.calls) expect(question.db).toBe(tx);

    const outside = oneRelationshipGate(() => ACCEPTS);
    await loadGate(outside);
    await isNewMatchingPaused("org-1");
    await isJobExcluded("org-1", "job-1", 2);
    await proposalOrganizationRefusalFor("org-1")();
    await proposalJobRefusalFor("org-1")("job-1");
    expect(outside.calls).toHaveLength(4);
    for (const question of outside.calls) expect("db" in question).toBe(false);
  });
});

describe("matchingPauseRefusal", () => {
  it("community: undefined for a recruiting job", async () => {
    await restoreCommunityEdition();
    expect(await matchingPauseRefusal("org-1", "job-1")).toBeUndefined();
  });

  it("stopped job: not_accepting, and the edition is never asked", async () => {
    const gate = oneRelationshipGate(() => REFUSES);
    await loadGate(gate);
    expect(await matchingPauseRefusal("org-1", "job-on-hold")).toEqual({
      code: "refused",
      reason: "not_accepting",
    });
    expect(gate.calls).toEqual([]);
  });

  it("paused organization: the module's reason for the organization, verbatim, and the job is never asked", async () => {
    const gate = oneRelationshipGate(() => REFUSES);
    await loadGate(gate);
    expect(await matchingPauseRefusal("org-1", "job-1")).toEqual({
      code: "refused",
      reason: "test_ee_refusal",
    });
    expect(gate.calls).toEqual([{ organizationId: "org-1", action: "start" }]);
  });

  it("accepting organization, refused job: the module's reason, verbatim", async () => {
    const gate = jobGate();
    await loadGate(gate);
    expect(await matchingPauseRefusal("org-1", "job-1")).toEqual({
      code: "refused",
      reason: "test_ee_job_refusal",
    });
    expect(gate.calls).toEqual([
      { organizationId: "org-1", action: "start" },
      { organizationId: "org-1", action: "start", jobId: "job-1" },
    ]);
  });

  it("a module that throws is thrown through, never read as an open gate", async () => {
    const outage = new Error("pg: connection refused");
    await loadGate({
      accepts: async ({ jobId }) => {
        if (jobId !== undefined) throw outage;
        return ACCEPTS;
      },
      acceptsForJobs: async () => new Map(),
    });
    await expect(matchingPauseRefusal("org-1", "job-1")).rejects.toBe(outage);
  });
});

it("asks for job refusals only when a person chose first and preserves both answers", async () => {
  const jobRefusals = new Map([["job", JOB_REFUSES.refusal]]);
  const gate = oneRelationshipGate(() => ({ ...REFUSES, jobRefusals }));
  await loadGate(gate);
  const check = proposalOrganizationRefusalFor("org");
  const tx = {};
  expect(await check(tx, true)).toEqual({ refusal: REFUSES.refusal, jobRefusals });
  expect(await check(tx, false)).toEqual(REFUSES.refusal);
  expect(gate.calls).toEqual([
    { organizationId: "org", action: "propose", db: tx, includeJobRefusals: true },
    { organizationId: "org", action: "propose", db: tx },
  ]);
  await loadGate(oneRelationshipGate(() => ACCEPTS));
  expect(await check(tx, true)).toBeNull();
});

it("keeps reasons private and propagates gate errors on discovery", async () => {
  const tx = {};
  const gate = oneRelationshipGate(() => ({
    accepts: true,
    jobRefusals: new Map([["stop", JOB_REFUSES.refusal]]),
  }));
  await loadGate(gate);
  expect(await discoveryExclusion("owner", tx)).toEqual(new Set(["stop"]));
  expect(gate.calls).toEqual([
    { organizationId: "owner", action: "start", db: tx, includeJobRefusals: true },
  ]);
  await loadGate(
    oneRelationshipGate(() => {
      throw new Error("unavailable");
    }),
  );
  await expect(discoveryExclusion("owner")).rejects.toThrow("unavailable");
});

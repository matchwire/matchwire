import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  type OrganizationRelationshipGate,
  organizationRelationshipGateSlot,
  type RelationshipAnswer,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneRelationshipGate,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  discoveryExclusion,
  isJobExcluded,
  isNewMatchingPaused,
  matchingPauseExclusion,
  newMatchingPauseMemo,
  proposalJobRefusalFor,
  proposalOrganizationRefusalFor,
  proposalRefusalForJob,
  proposalRefusalForOrganization,
} from "./matching-pause.server";

/**
 * The web tier's helpers over the organization relationship gate
 * (ADR-0133): community accepts before any read, and a registered gate's
 * verdict is the answer. Each case starts from the community edition, the
 * state production decides before the first request. The writes the gate
 * holds back are in `matching-pause.integration.test.ts`.
 */

const organizationId = "00000000-0000-4000-8000-000000000001";

beforeEach(async () => {
  resetEditionState();
  await loadEdition({ env: {} });
});
afterAll(() => {
  resetEditionState();
});

const ACCEPTS: RelationshipAnswer = { accepts: true };
const REFUSES: RelationshipAnswer = {
  accepts: false,
  refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
};

/** The job's arm refusing, in the module's own words. */
const JOB_REFUSES: RelationshipAnswer = {
  accepts: false,
  refusal: { reason: "test_ee_job_refusal", message: "test-ee closes this one job" },
};

/**
 * The one question's answer: `paused` refuses both acts (the zero-balance
 * stop), `reserved` refuses the proposal alone (the hold).
 */
function gateStub(paused: boolean, reserved = false): OneRelationshipGate {
  return oneRelationshipGate(({ action }) =>
    paused || (reserved && action === "propose") ? REFUSES : ACCEPTS,
  );
}

/** Boot a fake EE that registers its metadata and the one gate, nothing else. */
async function loadGate(gate: OrganizationRelationshipGate = gateStub(false)): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(organizationRelationshipGateSlot, gate);
  });
}

describe("web tier matching pause", () => {
  it("a registered gate that refuses the start: the helper reports paused — the gate's verdict", async () => {
    const gate = gateStub(true);
    await loadGate(gate);
    expect(await isNewMatchingPaused(organizationId)).toBe(true);
    expect(gate.calls).toEqual([{ organizationId, action: "start" }]);
  });

  it("a registered gate that accepts: the helper reports unpaused", async () => {
    await loadGate();
    expect(await isNewMatchingPaused(organizationId)).toBe(false);
  });

  it("community consults no pause at all (no gate registered)", async () => {
    // `beforeEach` already loaded the community edition — the helper must
    // resolve false without reaching for an extension that is not there.
    expect(await isNewMatchingPaused(organizationId)).toBe(false);
  });

  it("a module that registers no gate leaves the community answer", async () => {
    // Metadata alone: an EE is loaded, yet the one question has nobody to
    // answer it, so the core keeps accepting before any read.
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    });
    expect(await isNewMatchingPaused(organizationId)).toBe(false);
  });
});

describe("the option that leaves paused organizations out of a count", () => {
  it("is absent while no gate is registered, and hands over the gate's verdict once one is", async () => {
    expect(matchingPauseExclusion()).toEqual({});
    const gate = gateStub(true);
    await loadGate(gate);
    const { isOrganizationExcluded } = matchingPauseExclusion();
    const tx = { rollback: () => undefined };
    expect(await isOrganizationExcluded?.(organizationId, tx)).toBe(true);
    expect(gate.calls).toEqual([
      { organizationId, action: "start", db: tx, includeJobRefusals: true },
    ]);
  });
});

describe("the job's arm at the web tier", () => {
  it("isJobExcluded: community false; a registered gate is asked for the start with the job and the places held", async () => {
    expect(await isJobExcluded(organizationId, "job-1", 2)).toBe(false);
    const gate = oneRelationshipGate(({ jobId }) => (jobId === "job-1" ? JOB_REFUSES : ACCEPTS));
    await loadGate(gate);
    expect(await isJobExcluded(organizationId, "job-1", 2)).toBe(true);
    expect(await isJobExcluded(organizationId, "job-2", 0)).toBe(false);
    expect(gate.calls).toEqual([
      { organizationId, action: "start", jobId: "job-1", heldPlaces: 2 },
      { organizationId, action: "start", jobId: "job-2", heldPlaces: 0 },
    ]);
  });

  it("proposalRefusalForJob: community null; a registered gate's refusal comes back as given", async () => {
    expect(await proposalRefusalForJob(organizationId, "job-1")).toBeNull();
    const gate = oneRelationshipGate(({ jobId }) => (jobId === "job-1" ? JOB_REFUSES : ACCEPTS));
    await loadGate(gate);
    expect(await proposalRefusalForJob(organizationId, "job-1")).toEqual(JOB_REFUSES.refusal);
    expect(await proposalRefusalForJob(organizationId, "job-2")).toBeNull();
    expect(gate.calls).toEqual([
      { organizationId, action: "propose", jobId: "job-1" },
      { organizationId, action: "propose", jobId: "job-2" },
    ]);
  });
});

describe("a caller inside a transaction hands it over on the question", () => {
  it("the five helpers a choke point calls carry the handle as the question's `db`, and a caller that hands none sends the question without one", async () => {
    const gate = oneRelationshipGate(() => ACCEPTS);
    await loadGate(gate);
    const tx = { rollback: () => undefined };
    await isNewMatchingPaused(organizationId, tx);
    await isJobExcluded(organizationId, "job-1", 2, tx);
    await proposalOrganizationRefusalFor(organizationId)(tx);
    await proposalJobRefusalFor(organizationId)("job-1", tx);
    const memo = newMatchingPauseMemo();
    await memo(organizationId, tx);
    // The memo answers the second read itself: one question, with the first read's handle.
    await memo(organizationId, { rollback: () => undefined });
    expect(gate.calls).toHaveLength(5);
    for (const question of gate.calls) expect(question.db).toBe(tx);

    const outside = oneRelationshipGate(() => ACCEPTS);
    await loadGate(outside);
    await isNewMatchingPaused(organizationId);
    await isJobExcluded(organizationId, "job-1", 2);
    await proposalOrganizationRefusalFor(organizationId)();
    await proposalJobRefusalFor(organizationId)("job-1");
    await newMatchingPauseMemo()(organizationId);
    expect(outside.calls).toHaveLength(5);
    for (const question of outside.calls) expect("db" in question).toBe(false);
  });
});

describe("web tier proposal hold", () => {
  it("a registered gate that refuses the proposal alone: the helper hands the refusal back as given; a gate that accepts answers null", async () => {
    const gate = gateStub(false, true);
    await loadGate(gate);
    expect(await proposalRefusalForOrganization(organizationId)).toEqual(REFUSES.refusal);
    expect(gate.calls).toEqual([{ organizationId, action: "propose" }]);
    await loadGate();
    expect(await proposalRefusalForOrganization(organizationId)).toBeNull();
  });

  it("hands a refusal marked for chosen jobs back with its mark", async () => {
    const marked = {
      reason: "test_ee_refusal",
      message: "test-ee refuses this one",
      appliesToChosenJobs: true,
    } as const;
    await loadGate(oneRelationshipGate(() => ({ accepts: false, refusal: marked })));
    expect(await proposalRefusalForOrganization(organizationId)).toEqual(marked);
  });

  it("community consults no hold at all", async () => {
    expect(await proposalRefusalForOrganization(organizationId)).toBeNull();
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

it("reuses a job pause within a request and asks again on the next request", async () => {
  const gate = oneRelationshipGate(() => ({
    accepts: true,
    jobRefusals: new Map([["stop", JOB_REFUSES.refusal]]),
  }));
  await loadGate(gate);
  const request = newMatchingPauseMemo();
  expect(await request("owner")).toEqual(new Set(["stop"]));
  expect(await request("owner")).toEqual(new Set(["stop"]));
  expect(gate.calls).toHaveLength(1);
  await loadGate(oneRelationshipGate(() => ACCEPTS));
  expect(await newMatchingPauseMemo()("owner")).toBe(false);
});

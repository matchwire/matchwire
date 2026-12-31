import {
  type EditionRegistry,
  editionMetadataSlot,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolRefusedError, type ToolContext } from "./tool";
import { matchTool } from "./tools";

/**
 * The pause gate WIRING at each org-side discovery handler: with the
 * organization relationship gate refusing, every gated tool refuses with the
 * module's own words BEFORE the engine runs, and `match`'s person-anchored
 * arm (jobs for a person) passes the gate untouched. The helper itself is
 * covered in matching-pause.test.ts; this file pins the call sites.
 */

// `match` reads whether the caller sees the job and whether it recruits before
// it asks the edition. Both answers are given here, so the db stand-in below
// is reached by the engine alone.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getJobPosting: async () => ({}),
  getRequisitionState: async () => "open",
}));

class DbTouchedError extends Error {
  override name = "DbTouchedError";
}

/** A db stand-in that fails loudly: a gated refusal must happen before the engine's first query. */
const explodingDb = new Proxy(
  {},
  {
    get() {
      throw new DbTouchedError("handler touched the db before the pause gate refused");
    },
  },
);

const ctx = {
  db: explodingDb,
  viewer: { organizationId: "org-paused", viewerToken: "viewer-token" },
  credential: { scopes: ["*"], personId: null, realm: "employer" },
} as unknown as ToolContext;

/** The person's own connection: the one caller of the person-anchored arm. */
const personCtx = {
  db: explodingDb,
  viewer: { viewerToken: "viewer-token" },
  credential: { scopes: ["*"], personId: "person-1", realm: "candidate" },
} as unknown as ToolContext;

beforeEach(async () => {
  // The organization is refused and its jobs are not, so only the
  // organization's own question can refuse.
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(
      organizationRelationshipGateSlot,
      oneRelationshipGate(({ jobId }) =>
        jobId === undefined
          ? {
              accepts: false,
              refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
            }
          : { accepts: true },
      ),
    );
  });
});
afterEach(() => {
  resetEditionState();
});

describe("org-side discovery handlers refuse before the engine runs while paused", () => {
  it("match — job→persons arm", async () => {
    const thrown = await matchTool.handler({ jobId: "job-1" }, ctx).catch((error) => error);
    expect(thrown).toBeInstanceOf(ToolRefusedError);
    expect((thrown as ToolRefusedError).message).toBe("test-ee refuses this one");
    expect((thrown as ToolRefusedError).payload).toEqual({
      code: "refused",
      reason: "test_ee_refusal",
    });
  });
});

describe("the person-anchored match arm stays open while paused", () => {
  it("passes the gate and proceeds to the engine (the db probe, not the pause, is what stops it)", async () => {
    const thrown = await matchTool
      .handler({ personId: "person-1" }, personCtx)
      .catch((error) => error);
    expect(thrown).toBeInstanceOf(DbTouchedError);
  });
});

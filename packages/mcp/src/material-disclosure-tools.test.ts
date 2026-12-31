import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  grantMaterialShareTool,
  listMaterialDisclosureEventsTool,
  listMaterialDisclosuresTool,
  setMaterialDisclosurePolicyTool,
  withdrawMaterialShareTool,
} from "./material-disclosure-tools";

/** The two reads, the per-material policy write, and the two company verbs. */
const DISCLOSURE_TOOLS = [
  listMaterialDisclosuresTool,
  listMaterialDisclosureEventsTool,
  setMaterialDisclosurePolicyTool,
  grantMaterialShareTool,
  withdrawMaterialShareTool,
];

/**
 * The ADR-0117 vocabulary this unit's outputs must never carry, LOWERCASED
 * and matched against a lowercased serialization. The repository spells the
 * surface in camelCase (`intentExclusionCount`, `intentVisibilityExclusions`,
 * `deniedOrgId`), so a case-SENSITIVE `"exclusion"` / `"intent_visibility"`
 * needle matches none of the real field names and the sweep would judge
 * nothing.
 */
const INTENT_AXIS_TOKENS = [
  "opentowork",
  "sidejobdesire",
  "mobility",
  "exclusion",
  "intentvisibility",
  "deniedorg",
];

/** The needle list, calibrated on the real spellings it exists to catch. */
function assertIntentTokensBite(): void {
  for (const planted of [
    "openToWork",
    "intentExclusionCount",
    "intentVisibilityExclusions",
    "deniedOrgId",
    "sideJobDesire",
  ]) {
    expect(
      INTENT_AXIS_TOKENS.some((token) => planted.toLowerCase().includes(token)),
      `${planted} must be caught by the intent-axis needles`,
    ).toBe(true);
  }
}

describe("the material disclosure contracts", () => {
  it("no tool here carries an intent axis — the exclusion surface is structurally absent", () => {
    for (const tool of DISCLOSURE_TOOLS) {
      const serialized = JSON.stringify(
        z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
      );
      for (const token of INTENT_AXIS_TOKENS) {
        expect(serialized.toLowerCase(), `${tool.name} output schema`).not.toContain(token);
      }
      // The pin binds the SHAPE, not a description. Measured: adding an
      // `openToWork` field to an output schema turns this loop red, and so
      // does the /privacy hero's own `intentExclusionCount` — which a
      // case-SENSITIVE `"exclusion"` needle let through green.
      expect(serialized.length).toBeGreaterThan(200);
    }
    // The needles are calibrated on the repository's real camelCase
    // spellings, so a green above is the schemas' property, not the list's
    // blindness.
    assertIntentTokensBite();
  });

  it("the access arm's WIRE SCHEMA admits no accessor field at all", () => {
    // The shape, not a payload: the arm is a strict object, so this key list
    // is the complete set an agent can ever receive about a recorded access.
    // The stream stores no accessor identity, and this pin keeps the wire
    // from ever growing one.
    const wireSchemaJson = JSON.stringify(
      z.toJSONSchema(z.object(listMaterialDisclosureEventsTool.outputSchema), {
        unrepresentable: "any",
      }),
    );
    const serialized = JSON.parse(wireSchemaJson) as {
      properties: { events: { items: { anyOf: { properties: Record<string, unknown> }[] } } };
    };
    const arms = serialized.properties.events.items.anyOf;
    expect(arms).toHaveLength(2);
    const accessArm = arms.find((arm) => "action" in arm.properties);
    expect(accessArm, "the access arm is on the wire").toBeDefined();
    expect(Object.keys(accessArm?.properties ?? {}).sort()).toEqual([
      "action",
      "id",
      "materialLabel",
      "occurredAt",
      "organizationName",
      "source",
    ]);
    for (const token of ["accessor", "staff", "member", "viewerToken", "personToken"]) {
      expect(wireSchemaJson).not.toContain(token);
    }
  });
});

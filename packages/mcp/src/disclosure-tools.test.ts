import type { ConsentOverview } from "@matchwire/db";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { getDisclosureLedgerTool, toDisclosureLedgerOutput } from "./disclosure-tools";

/**
 * The mirror round-trip (spec AC3): `toDisclosureLedgerOutput` over a
 * representative consent overview parses under the tool's own output shapes,
 * and converting the ISO strings back to `Date`s reproduces the db read
 * EXACTLY — so every non-instant field passed through unchanged and the one
 * instant changed only its type. The fixture exercises both grantee arms
 * (an active grant carrying `consentRef`, a withdrawn-to-none entry without
 * one) and both history arms (a leveled grant, a level-null withdrawal).
 */

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const ROW_1 = "33333333-3333-4333-8333-333333333333";
const ROW_2 = "44444444-4444-4444-8444-444444444444";
const ROW_3 = "55555555-5555-4555-8555-555555555555";

const GRANTED_AT = new Date("2026-07-01T09:30:00.000Z");
const WITHDRAWN_AT = new Date("2026-07-14T12:00:00.000Z");
const CLOCK_CLOSED_AT = new Date("2026-07-20T03:00:00.000Z");

/** A representative overview: one active full grant, one withdrawn-to-none. */
function richOverview(): ConsentOverview {
  return {
    grantees: [
      {
        organizationId: ORG_A,
        organizationName: "Recipient A Ltd.",
        activeLevel: "full",
        consentRef: ROW_1,
      },
      { organizationId: ORG_B, organizationName: "Recipient B Ltd.", activeLevel: "none" },
    ],
    history: [
      {
        id: ROW_3,
        organizationId: ORG_B,
        organizationName: "Recipient B Ltd.",
        kind: "withdrawn",
        level: null,
        grantTrigger: null,
        endTrigger: "engagement_ended",
        occurredAt: CLOCK_CLOSED_AT,
      },
      {
        id: ROW_2,
        organizationId: ORG_B,
        organizationName: "Recipient B Ltd.",
        kind: "withdrawn",
        level: null,
        grantTrigger: null,
        endTrigger: null,
        occurredAt: WITHDRAWN_AT,
      },
      {
        // A seam-written grant carries its reason.
        id: ROW_1,
        organizationId: ORG_A,
        organizationName: "Recipient A Ltd.",
        kind: "granted",
        level: "full",
        grantTrigger: "application",
        endTrigger: null,
        occurredAt: GRANTED_AT,
      },
    ],
  };
}

/** ISO → Date, the inverse of the converter, for the round-trip identity. */
function fromOutput(out: ReturnType<typeof toDisclosureLedgerOutput>): unknown {
  return {
    grantees: out.grantees,
    history: out.history.map((entry) => ({ ...entry, occurredAt: new Date(entry.occurredAt) })),
  };
}

describe("toDisclosureLedgerOutput round-trip (AC3)", () => {
  it("a rich overview survives the round trip exactly, under the tool's own wire shapes", () => {
    const overview = richOverview();
    const out = toDisclosureLedgerOutput(overview);
    // The wire shape is exactly the published contract's two arrays.
    z.object({
      grantees: getDisclosureLedgerTool.outputSchema.grantees,
      history: getDisclosureLedgerTool.outputSchema.history,
    }).parse(out);
    // The one instant is the canonical one's ISO form…
    expect(out.history.map((entry) => entry.occurredAt)).toEqual([
      CLOCK_CLOSED_AT.toISOString(),
      WITHDRAWN_AT.toISOString(),
      GRANTED_AT.toISOString(),
    ]);
    // The two withdrawals share a kind and differ ONLY by provenance — the
    // promise ADR-0067 makes about `end_trigger`, measured on the wire.
    expect(out.history.map((entry) => [entry.kind, entry.endTrigger])).toEqual([
      ["withdrawn", "engagement_ended"],
      ["withdrawn", null],
      ["granted", null],
    ]);
    // …and converting it back reproduces the db read EXACTLY, order included,
    // so no non-instant field was reshaped, dropped, or re-derived.
    expect(fromOutput(out)).toEqual(overview);
  });

  it("carries exactly the db read's key sets at every nesting level", () => {
    const overview = richOverview();
    const out = toDisclosureLedgerOutput(overview);
    for (const [index, grantee] of out.grantees.entries()) {
      expect(Object.keys(grantee).sort()).toEqual(
        Object.keys(overview.grantees[index] as object).sort(),
      );
    }
    for (const [index, entry] of out.history.entries()) {
      expect(Object.keys(entry).sort()).toEqual(
        Object.keys(overview.history[index] as object).sort(),
      );
    }
    // The two arms really differ (with/without consentRef), so the loop above
    // measured both shapes rather than one twice.
    expect(Object.keys(out.grantees[0] ?? {})).toContain("consentRef");
    expect(Object.keys(out.grantees[1] ?? {})).not.toContain("consentRef");
  });
});

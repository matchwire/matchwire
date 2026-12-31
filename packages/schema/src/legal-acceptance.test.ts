import { describe, expect, test } from "vitest";
import {
  type LegalAcceptanceEvent,
  latestAcceptedVersions,
  legalAcceptanceEntranceSchema,
  legalDocumentKindSchema,
  recordLegalAcceptanceInputSchema,
  staleLegalDocuments,
} from "./legal-acceptance";

const PERSON = "11111111-1111-1111-1111-111111111111";

function event(overrides: Partial<LegalAcceptanceEvent> = {}): LegalAcceptanceEvent {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    personToken: PERSON,
    documentKind: "terms",
    documentVersion: "2026-09-01",
    occurredAt: new Date("2026-08-01T00:00:00Z"),
    createdAt: new Date("2026-08-01T00:00:00Z"),
    ...overrides,
  };
}

describe("vocabulary", () => {
  test("document kinds are exactly terms/privacy", () => {
    expect(legalDocumentKindSchema.options).toEqual(["terms", "privacy"]);
  });

  test("entrances are exactly the five creation values plus the two revision ceremonies", () => {
    expect(legalAcceptanceEntranceSchema.options).toEqual([
      "email",
      "social",
      "magic_link",
      "invite",
      "org_signup",
      "revision_consent",
      "revision_notice",
    ]);
  });

  test("record input admits both revision entrances (the interstitial's ceremonies)", () => {
    for (const entrance of ["revision_consent", "revision_notice"] as const) {
      expect(
        recordLegalAcceptanceInputSchema.parse({
          personId: PERSON,
          realm: "candidate",
          entrance,
          documents: [{ kind: "terms", version: "rev-2", url: "https://example.com/terms" }],
        }).entrance,
      ).toBe(entrance);
    }
  });

  test("record input requires at least one document and refuses empty versions", () => {
    expect(() =>
      recordLegalAcceptanceInputSchema.parse({
        personId: PERSON,
        realm: "candidate",
        entrance: "email",
        documents: [],
      }),
    ).toThrow();
    expect(() =>
      recordLegalAcceptanceInputSchema.parse({
        personId: PERSON,
        realm: "candidate",
        entrance: "email",
        documents: [{ kind: "terms", version: "", url: "https://example.com/terms" }],
      }),
    ).toThrow();
  });
});

describe("latestAcceptedVersions", () => {
  test("empty stream = nothing accepted (no record = not accepted)", () => {
    expect(latestAcceptedVersions([]).size).toBe(0);
  });

  test("latest event per kind wins, permutation-invariant", () => {
    const events = [
      event({ id: "00000000-0000-0000-0000-00000000000a", documentVersion: "v1" }),
      event({
        id: "00000000-0000-0000-0000-00000000000b",
        documentVersion: "v2",
        occurredAt: new Date("2026-08-02T00:00:00Z"),
        createdAt: new Date("2026-08-02T00:00:00Z"),
      }),
      event({
        id: "00000000-0000-0000-0000-00000000000c",
        documentKind: "privacy",
        documentVersion: "p1",
      }),
    ];
    for (const permuted of [events, [...events].reverse()]) {
      const state = latestAcceptedVersions(permuted);
      expect(state.get("terms")?.version).toBe("v2");
      expect(state.get("terms")?.acceptanceRef).toBe("00000000-0000-0000-0000-00000000000b");
      expect(state.get("privacy")?.version).toBe("p1");
    }
  });

  test("mixing persons throws (misuse is loud)", () => {
    expect(() =>
      latestAcceptedVersions([
        event(),
        event({ personToken: "22222222-2222-2222-2222-222222222222" }),
      ]),
    ).toThrow(RangeError);
  });
});

describe("staleLegalDocuments", () => {
  const configured = [
    { kind: "terms" as const, version: "2026-09-01" },
    { kind: "privacy" as const, version: "2026-09-01" },
  ];

  test("no events → every configured document is stale", () => {
    expect(staleLegalDocuments(configured, [])).toEqual(configured);
  });

  test("identifier equality only: a different identifier is stale in either direction", () => {
    const accepted = [
      event({ documentVersion: "2026-09-01" }),
      event({
        id: "00000000-0000-0000-0000-00000000000d",
        documentKind: "privacy",
        // "Newer-looking" than the configured one — still stale, because the
        // identifier is opaque and only equality counts.
        documentVersion: "2027-01-01",
      }),
    ];
    expect(staleLegalDocuments(configured, accepted)).toEqual([
      { kind: "privacy", version: "2026-09-01" },
    ]);
  });

  test("all accepted at the configured identifiers → nothing stale", () => {
    const accepted = [
      event(),
      event({ id: "00000000-0000-0000-0000-00000000000e", documentKind: "privacy" }),
    ];
    expect(staleLegalDocuments(configured, accepted)).toEqual([]);
  });
});

import type { MaterialConsentHistoryEntry, MaterialDisclosureHistoryEntry } from "@matchwire/db";
import { describe, expect, it } from "vitest";
import {
  type ConsentHistoryView,
  materialLedgerRows,
  pagePrivacyLedger,
  type PrivacyLedgerStreams,
  type RefusalHistoryView,
  requestLedgerRows,
} from "./privacy-ledger.server";

const EMPTY: PrivacyLedgerStreams = {
  consent: [],
  material: [],
  request: [],
  contact: [],
  refusal: [],
};

const at = (index: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();

function consentRows(count: number, prefix = "c"): ConsentHistoryView[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${String(index).padStart(3, "0")}`,
    organizationName: `Company ${index}`,
    kind: "granted" as const,
    level: "full" as const,
    grantTrigger: null,
    endTrigger: null,
    occurredAt: at(index),
  }));
}

function refusalRows(count: number): RefusalHistoryView[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `r${String(index).padStart(3, "0")}`,
    companyName: `Excluded company ${index}`,
    occurredAt: at(index),
  }));
}

describe("pagePrivacyLedger total ordering", () => {
  it("combines five streams by descending occurredAt then id and counts all entries", () => {
    const page = pagePrivacyLedger(
      {
        consent: [{ ...consentRows(1)[0]!, id: "c", occurredAt: at(3) }],
        material: [
          {
            id: "m",
            verb: "viewed",
            organizationName: "Company A",
            materialLabel: "Resume",
            grantTrigger: null,
            occurredAt: at(5),
          },
        ],
        request: [
          {
            id: "q:filed",
            verb: "requested_adhoc",
            kind: "resume",
            detail: null,
            organizationName: "Company A",
            jobId: "job-1",
            agreementId: null,
            jobTitle: "Sign maker",
            occurredAt: at(1),
          },
        ],
        contact: [
          {
            id: "s",
            organizationName: "Company A",
            subject: "email",
            grantTrigger: "scheduling",
            occurredAt: at(4),
          },
        ],
        refusal: [{ id: "r", companyName: "Company B", occurredAt: at(2) }],
      },
      { page: 1, pageSize: 50 },
    );
    expect(page.entries.map((entry) => entry.type)).toEqual([
      "material",
      "contact",
      "consent",
      "refusal",
      "request",
    ]);
    expect(page).toMatchObject({ total: 5, page: 1, pageCount: 1 });
  });

  it("breaks timestamp ties by descending code point order of ids independently of locale", () => {
    const page = pagePrivacyLedger(
      {
        ...EMPTY,
        consent: [
          { ...consentRows(1)[0]!, id: "a", occurredAt: at(0) },
          { ...consentRows(1)[0]!, id: "B", occurredAt: at(0) },
          { ...consentRows(1)[0]!, id: "b", occurredAt: at(0) },
        ],
      },
      { page: 1, pageSize: 50 },
    );
    expect(page.entries.map((entry) => entry.entry.id)).toEqual(["b", "a", "B"]);
  });

  it("returns three entries for pageSize 3 without changing total", () => {
    const page = pagePrivacyLedger(
      { ...EMPTY, consent: consentRows(4), refusal: refusalRows(2) },
      { page: 1, pageSize: 3 },
    );
    expect(page.entries).toHaveLength(3);
    expect(page.total).toBe(6);
    expect(page.pageCount).toBe(2);
    // The newest three, whatever their stream.
    expect(page.entries.map((entry) => entry.entry.occurredAt)).toEqual([at(3), at(2), at(1)]);
  });
});

describe("pagePrivacyLedger pagination", () => {
  const streams: PrivacyLedgerStreams = { ...EMPTY, consent: consentRows(51) };

  it("splits 51 entries into 50 and 1 with no newer entries on page two", () => {
    const first = pagePrivacyLedger(streams, { page: 1, pageSize: 50 });
    const second = pagePrivacyLedger(streams, { page: 2, pageSize: 50 });
    expect(first).toMatchObject({ total: 51, page: 1, pageCount: 2 });
    expect(first.entries).toHaveLength(50);
    expect(second).toMatchObject({ total: 51, page: 2, pageCount: 2 });
    expect(second.entries).toHaveLength(1);
    const oldestOnFirst = first.entries.at(-1)?.entry.occurredAt ?? "";
    const newestOnSecond = second.entries[0]?.entry.occurredAt ?? "";
    expect(oldestOnFirst >= newestOnSecond).toBe(true);
    // No row is on both pages, none is missing.
    const ids = [...first.entries, ...second.entries].map((entry) => entry.entry.id);
    expect(new Set(ids).size).toBe(51);
  });

  it("clamps overflow to the last page, invalid numbers to the first and empty results to page 1 of 1", () => {
    expect(pagePrivacyLedger(streams, { page: 99, pageSize: 50 })).toMatchObject({
      page: 2,
      pageCount: 2,
    });
    expect(pagePrivacyLedger(streams, { page: 0, pageSize: 50 })).toMatchObject({ page: 1 });
    expect(pagePrivacyLedger(streams, { page: Number.NaN, pageSize: 50 })).toMatchObject({
      page: 1,
    });
    expect(pagePrivacyLedger(EMPTY, { page: 7, pageSize: 50 })).toEqual({
      entries: [],
      total: 0,
      page: 1,
      pageCount: 1,
    });
  });

  it("uses one page for up to 50 entries", () => {
    const page = pagePrivacyLedger(
      { ...EMPTY, consent: consentRows(50) },
      { page: 1, pageSize: 50 },
    );
    expect(page).toMatchObject({ total: 50, pageCount: 1 });
    expect(page.entries).toHaveLength(50);
  });
});

describe("requestLedgerRows includes request context", () => {
  it("copies jobId, agreementId and jobTitle into request rows with null job fields for agreements", () => {
    const rows = requestLedgerRows([
      {
        id: "q",
        origin: "offer",
        kind: "identity",
        detail: null,
        stage: null,
        status: "open",
        resolution: null,
        organizationName: "Company A",
        jobId: null,
        agreementId: "agreement-1",
        jobTitle: null,
        createdAt: new Date(at(1)),
        resolvedAt: null,
      },
      {
        id: "p",
        origin: "adhoc",
        kind: "resume",
        detail: null,
        stage: null,
        status: "open",
        resolution: null,
        organizationName: "Company A",
        jobId: "job-1",
        agreementId: null,
        jobTitle: "Sign maker",
        createdAt: new Date(at(2)),
        resolvedAt: null,
      },
      {
        id: "s",
        origin: "company_stage",
        kind: "identity",
        detail: null,
        stage: null,
        status: "declined",
        resolution: null,
        organizationName: "Company A",
        jobId: "job-1",
        agreementId: null,
        jobTitle: "Sign maker",
        createdAt: new Date(at(3)),
        resolvedAt: new Date(at(4)),
      },
    ]);
    expect(rows.slice(2)).toMatchObject([
      // The organization's stage has its own sentence, never the hand request's.
      { id: "s:filed", verb: "requested_company_stage", kind: "identity", occurredAt: at(3) },
      { id: "s:resolved", verb: "declined", kind: "identity", occurredAt: at(4) },
    ]);
    expect(rows.slice(0, 2)).toEqual([
      {
        id: "q:filed",
        verb: "requested_offer",
        kind: "identity",
        detail: null,
        organizationName: "Company A",
        jobId: null,
        agreementId: "agreement-1",
        jobTitle: null,
        occurredAt: at(1),
      },
      {
        id: "p:filed",
        verb: "requested_adhoc",
        kind: "resume",
        detail: null,
        organizationName: "Company A",
        jobId: "job-1",
        agreementId: null,
        jobTitle: "Sign maker",
        occurredAt: at(2),
      },
    ]);
  });
});

describe("materialLedgerRows exclusions (R2)", () => {
  const act = (
    overrides: Partial<MaterialConsentHistoryEntry> &
      Pick<MaterialConsentHistoryEntry, "id" | "kind">,
  ): MaterialConsentHistoryEntry => ({
    materialId: "m-1",
    granteeOrganizationId: "org-a",
    policy: null,
    organizationName: "Company A",
    materialLabel: "Resume",
    grantTrigger: null,
    endTrigger: null,
    occurredAt: new Date(at(0)),
    ...overrides,
  });

  it("excludes policy_set from entries and totals", () => {
    const rows = materialLedgerRows(
      [
        act({ id: "p", kind: "policy_set", policy: "on_match", organizationName: null }),
        act({ id: "g", kind: "company_granted" }),
      ],
      [],
    );
    expect(rows.map((row) => row.verb)).toEqual(["company_granted"]);
    expect(pagePrivacyLedger({ ...EMPTY, material: rows }, { page: 1, pageSize: 3 }).total).toBe(1);
  });

  it("excludes automatic stops with end_trigger and retains explicit stops", () => {
    const rows = materialLedgerRows(
      [
        act({ id: "clock", kind: "company_withdrawn", endTrigger: "engagement_ended" }),
        act({ id: "self", kind: "company_withdrawn" }),
      ],
      [],
    );
    expect(rows.map((row) => row.id)).toEqual(["self"]);
    expect(rows[0]).toMatchObject({ verb: "company_withdrawn", grantTrigger: null });
  });

  it("includes every opening, view and download and preserves grant reasons", () => {
    const access = (id: string, action: MaterialDisclosureHistoryEntry["action"]) => ({
      id,
      action,
      materialId: "m-1",
      granteeOrganizationId: "org-a",
      organizationName: "Company A",
      materialLabel: "Resume",
      occurredAt: new Date(at(1)),
    });
    const rows = materialLedgerRows(
      [act({ id: "g", kind: "company_granted", grantTrigger: "request" })],
      [access("o", "opened"), access("v", "viewed"), access("d", "downloaded")],
    );
    expect(rows.map((row) => row.verb)).toEqual([
      "company_granted",
      "opened",
      "viewed",
      "downloaded",
    ]);
    expect(rows[0]?.grantTrigger).toBe("request");
    expect(rows.slice(1).every((row) => row.grantTrigger === null)).toBe(true);
  });
});

describe("materialLedgerRows combines simultaneous sharing and opening", () => {
  const grant = (
    overrides: Partial<MaterialConsentHistoryEntry> = {},
  ): MaterialConsentHistoryEntry => ({
    id: "g",
    kind: "company_granted",
    materialId: "m-1",
    granteeOrganizationId: "org-a",
    policy: null,
    organizationName: "Company A",
    materialLabel: "Resume",
    grantTrigger: "scheduling",
    endTrigger: null,
    occurredAt: new Date(at(0)),
    ...overrides,
  });
  const opened = (
    overrides: Partial<MaterialDisclosureHistoryEntry> = {},
  ): MaterialDisclosureHistoryEntry => ({
    id: "o",
    action: "opened",
    materialId: "m-1",
    granteeOrganizationId: "org-a",
    organizationName: "Company A",
    materialLabel: "Resume",
    occurredAt: new Date(at(0)),
    ...overrides,
  });

  it("counts a simultaneous opening and share for the same material and company once and keeps the reason", () => {
    const rows = materialLedgerRows([grant()], [opened()]);
    expect(rows).toEqual([
      {
        id: "g",
        verb: "company_granted",
        organizationName: "Company A",
        materialLabel: "Resume",
        grantTrigger: "scheduling",
        occurredAt: at(0),
      },
    ]);
    expect(pagePrivacyLedger({ ...EMPTY, material: rows }, { page: 1, pageSize: 3 }).total).toBe(1);
  });

  it("combines openings even with reasonless derived shares", () => {
    const rows = materialLedgerRows([grant({ grantTrigger: null })], [opened()]);
    expect(rows.map((row) => [row.verb, row.grantTrigger])).toEqual([["company_granted", null]]);
  });

  it("keeps openings with different times, companies or materials separate", () => {
    const rows = materialLedgerRows(
      [grant()],
      [
        opened({ id: "later", occurredAt: new Date(at(1)) }),
        opened({ id: "other-org", granteeOrganizationId: "org-b", organizationName: "Company B" }),
        opened({ id: "other-material", materialId: "m-2" }),
      ],
    );
    expect(rows.map((row) => row.id)).toEqual(["g", "later", "other-org", "other-material"]);
  });

  it("preserves simultaneous views and downloads and does not combine stops with openings", () => {
    const rows = materialLedgerRows(
      [grant({ id: "w", kind: "company_withdrawn", grantTrigger: null })],
      [opened(), opened({ id: "v", action: "viewed" }), opened({ id: "d", action: "downloaded" })],
    );
    expect(rows.map((row) => row.id)).toEqual(["w", "o", "v", "d"]);
  });
});

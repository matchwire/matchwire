import { describe, expect, it } from "vitest";
import {
  jobHeadChipOf,
  JOBS_PAGE_SIZE,
  jobsListHref,
  jobsOwnerFacetOf,
  jobsOwnerOf,
  jobsTabOf,
  jobsTabOfRow,
  rowMatchesOwner,
} from "./jobs-list-lens";

const P1 = "00000000-0000-4000-8000-000000000001";
const P2 = "00000000-0000-4000-8000-000000000002";
const VIEWER = "00000000-0000-4000-8000-000000000009";

describe("tab membership (AC1)", () => {
  it("groups published open and on_hold jobs under published", () => {
    expect(
      jobsTabOfRow({ requisitionState: "open", published: true, hasConvertedHire: false }),
    ).toBe("open");
    expect(
      jobsTabOfRow({ requisitionState: "on_hold", published: true, hasConvertedHire: false }),
    ).toBe("open");
  });

  it("groups unpublished open and on_hold jobs without hires under drafts", () => {
    expect(
      jobsTabOfRow({ requisitionState: "open", published: false, hasConvertedHire: false }),
    ).toBe("draft");
    expect(
      jobsTabOfRow({ requisitionState: "on_hold", published: false, hasConvertedHire: false }),
    ).toBe("draft");
  });

  it("groups filled and closed jobs regardless of visibility and unpublished jobs with hires under ended", () => {
    expect(
      jobsTabOfRow({ requisitionState: "filled", published: false, hasConvertedHire: true }),
    ).toBe("closed");
    expect(
      jobsTabOfRow({ requisitionState: "closed", published: true, hasConvertedHire: false }),
    ).toBe("closed");
    // The displayRequisitionState closure: raw open + unpublished + converted.
    expect(
      jobsTabOfRow({ requisitionState: "open", published: false, hasConvertedHire: true }),
    ).toBe("closed");
    // Republished dissolves the derivation: back to published.
    expect(
      jobsTabOfRow({ requisitionState: "open", published: true, hasConvertedHire: true }),
    ).toBe("open");
  });

  it("defaults unknown tab values to open for legacy URLs", () => {
    expect(jobsTabOf("open")).toBe("open");
    expect(jobsTabOf("draft")).toBe("draft");
    expect(jobsTabOf("closed")).toBe("closed");
    expect(jobsTabOf(null)).toBe("open");
    expect(jobsTabOf("")).toBe("open");
    expect(jobsTabOf("mine")).toBe("open");
    expect(jobsTabOf("all")).toBe("open");
  });
});

describe("owner filter normalization (AC2)", () => {
  const facet = [
    { value: "me", name: "Me" },
    { value: P1, name: "Hajime Hoshino" },
  ];

  it("accepts me and known facet personIds and drops unknown owners", () => {
    expect(jobsOwnerOf(new URLSearchParams("owner=me"), facet)).toBe("me");
    expect(jobsOwnerOf(new URLSearchParams(`owner=${P1}`), facet)).toBe(P1);
    expect(jobsOwnerOf(new URLSearchParams(`owner=${P2}`), facet)).toBeNull();
    expect(jobsOwnerOf(new URLSearchParams(""), facet)).toBeNull();
  });

  it("reads legacy filter=mine as owner=me unless owner is supplied", () => {
    expect(jobsOwnerOf(new URLSearchParams("filter=mine"), facet)).toBe("me");
    expect(jobsOwnerOf(new URLSearchParams(`filter=mine&owner=${P1}`), facet)).toBe(P1);
    // The retired lens's other value never meant an owner.
    expect(jobsOwnerOf(new URLSearchParams("filter=all"), facet)).toBeNull();
  });

  it("matches me by viewerIsOwner and personId by owners and includes every row without a filter", () => {
    const mine = { viewerIsOwner: true, owners: [{ personId: P1, name: "Hajime Hoshino" }] };
    const others = { viewerIsOwner: false, owners: [{ personId: P1, name: "Hajime Hoshino" }] };
    const unowned = { viewerIsOwner: false, owners: null };
    expect(rowMatchesOwner(mine, "me")).toBe(true);
    expect(rowMatchesOwner(others, "me")).toBe(false);
    expect(rowMatchesOwner(others, P1)).toBe(true);
    expect(rowMatchesOwner(others, P2)).toBe(false);
    expect(rowMatchesOwner(unowned, P1)).toBe(false);
    expect(rowMatchesOwner(unowned, null)).toBe(true);
  });
});

describe("owner facet (AC3)", () => {
  it("deduplicates owners across rows by personId and sorts by name using me for the viewer", () => {
    const rows = [
      { owners: [{ personId: P1, name: "Hajime Hoshino" }] },
      { owners: null },
      {
        owners: [
          { personId: P1, name: "Hajime Hoshino" },
          { personId: VIEWER, name: "Minoru Sato" },
        ],
      },
      { owners: [{ personId: P2, name: "Ao Aoki" }] },
    ];
    // Code-point ascending — the same order the SQL owners read uses.
    expect(jobsOwnerFacetOf(rows, VIEWER)).toEqual([
      { value: P2, name: "Ao Aoki" },
      { value: P1, name: "Hajime Hoshino" },
      { value: "me", name: "Minoru Sato" },
    ]);
  });

  it("never exposes the viewer personId as a facet value", () => {
    const facet = jobsOwnerFacetOf(
      [{ owners: [{ personId: VIEWER, name: "Minoru Sato" }] }],
      VIEWER,
    );
    expect(facet).toHaveLength(1);
    expect(facet.every((entry) => entry.value !== VIEWER)).toBe(true);
  });

  it("keeps namesakes distinct using personId to break ties", () => {
    const rows = [
      {
        owners: [
          { personId: P2, name: "Hajime Hoshino" },
          { personId: P1, name: "Hajime Hoshino" },
        ],
      },
    ];
    expect(jobsOwnerFacetOf(rows, VIEWER).map((entry) => entry.value)).toEqual([P1, P2]);
  });
});

describe("pagination (AC4)", () => {
  it("sets PAGE_SIZE to 20", () => {
    expect(JOBS_PAGE_SIZE).toBe(20);
  });

  it("preserves tab and owner while replacing page and omitting default parameters", () => {
    expect(jobsListHref({ tab: "open", owner: null })).toBe("/jobs");
    expect(jobsListHref({ tab: "open", owner: null, page: 1 })).toBe("/jobs");
    expect(jobsListHref({ tab: "draft", owner: null })).toBe("/jobs?tab=draft");
    expect(jobsListHref({ tab: "closed", owner: "me", page: 2 })).toBe(
      "/jobs?tab=closed&owner=me&page=2",
    );
    expect(jobsListHref({ tab: "open", owner: P1, page: 3 })).toBe(`/jobs?owner=${P1}&page=3`);
    // A tab/owner move simply omits `page`: the reset is by construction.
    expect(jobsListHref({ tab: "draft", owner: "me" })).toBe("/jobs?tab=draft&owner=me");
  });
});

describe("header chip mapping", () => {
  it("maps published open and on_hold jobs to open", () => {
    expect(
      jobHeadChipOf({ requisitionState: "open", published: true, hasConvertedHire: false }),
    ).toBe("open");
    expect(
      jobHeadChipOf({ requisitionState: "on_hold", published: true, hasConvertedHire: false }),
    ).toBe("open");
  });

  it("treats unpublished open and never-published closed jobs as drafts", () => {
    expect(
      jobHeadChipOf({ requisitionState: "open", published: false, hasConvertedHire: false }),
    ).toBe("draft");
    expect(
      jobHeadChipOf({ requisitionState: "closed", published: false, hasConvertedHire: false }),
    ).toBe("draft");
  });

  it("includes both explicit and derived filled jobs", () => {
    expect(
      jobHeadChipOf({ requisitionState: "filled", published: true, hasConvertedHire: true }),
    ).toBe("filled");
    expect(
      jobHeadChipOf({ requisitionState: "open", published: false, hasConvertedHire: true }),
    ).toBe("filled");
  });

  it("marks previously published closed jobs ended", () => {
    expect(
      jobHeadChipOf({ requisitionState: "closed", published: true, hasConvertedHire: false }),
    ).toBe("postingEnded");
  });
});

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyCompanyImportReview,
  type CompanyImportReviewSourceInput,
  type CompanyImportSelection,
  computeCompanyImportReview,
} from "./company-conflicts";
import type { CompanyProfile } from "./company-profile";
import { COMPANY_PROFILE_VERSION } from "./version";

/**
 * The company-face review pure functions cover news, duplicates, item-level fact conflicts (default = current
 * value), and the apply fold. The fast-check property pins the spec invariant: unless the reviewer picks a
 * draft value, applying a review never loses or changes a current value.
 */

function profile(overrides: Partial<CompanyProfile> = {}): CompanyProfile {
  return { schemaVersion: COMPANY_PROFILE_VERSION, ...overrides };
}

function source(
  fragment: CompanyImportReviewSourceInput["fragment"],
  overrides: Partial<CompanyImportReviewSourceInput> = {},
): CompanyImportReviewSourceInput {
  return { sourceId: crypto.randomUUID(), label: "Company website", fragment, ...overrides };
}

describe("computeCompanyImportReview — intro", () => {
  it("stands an intro draft only while the current intro is empty", () => {
    const review = computeCompanyImportReview(null, [source({ intro: "## About us\nSaaS" })]);
    expect(review.news).toEqual([
      expect.objectContaining({ kind: "intro", entryKey: "intro", text: "## About us\nSaaS" }),
    ]);
    expect(review.summary).toEqual({ drafts: 1, conflicts: 0 });
  });

  it("neither stands nor counts an incoming intro over a confirmed one", () => {
    const review = computeCompanyImportReview(profile({ intro: "Confirmed introduction" }), [
      source({ intro: "Imported company profile" }),
    ]);
    expect(review.news).toHaveLength(0);
    expect(review.conflicts).toHaveLength(0);
    expect(review.duplicates).toHaveLength(0);
    expect(review.summary).toEqual({ drafts: 0, conflicts: 0 });
  });

  it("dedupes intros across sources — the first source wins", () => {
    const review = computeCompanyImportReview(null, [
      source({ intro: "Company A profile" }, { label: "site" }),
      source({ intro: "Another profile" }, { label: "deck" }),
    ]);
    expect(review.news.filter((entry) => entry.kind === "intro")).toHaveLength(1);
    expect(review.duplicates).toEqual([expect.objectContaining({ entryKey: "intro" })]);
  });
});

describe("computeCompanyImportReview — facts", () => {
  const current = profile({
    facts: [
      { label: "Founded", value: "2013" },
      { label: "Headcount", value: "40 people" },
    ],
  });

  it("classifies new / duplicate / conflicting facts by normalized label", () => {
    const review = computeCompanyImportReview(current, [
      source({
        facts: [
          { label: "Office", value: "Tokyo" }, // unknown label → news
          { label: " Founded ", value: "2013" }, // same label (normalized), same value → duplicate
          { label: "Headcount", value: "55 people" }, // same label, different value → conflict
        ],
      }),
    ]);
    expect(review.news).toEqual([
      expect.objectContaining({ kind: "fact", label: "Office", value: "Tokyo" }),
    ]);
    expect(review.duplicates).toEqual([expect.objectContaining({ entryKey: "fact:founded" })]);
    expect(review.conflicts).toEqual([
      expect.objectContaining({
        entryKey: "fact:headcount",
        index: 1,
        label: "Headcount",
        currentValue: "40 people",
        draftValue: "55 people",
        sourceLabel: "Company website",
      }),
    ]);
    expect(review.summary).toEqual({ drafts: 1, conflicts: 1 });
  });

  it("skips entries already resolved in an earlier review pass", () => {
    const review = computeCompanyImportReview(current, [
      source(
        { facts: [{ label: "Office", value: "Tokyo" }] },
        { resolved: { "fact:office": "dismissed" } },
      ),
    ]);
    expect(review.news).toHaveLength(0);
    expect(review.summary.drafts).toBe(0);
  });
});

describe("computeCompanyImportReview — links", () => {
  it("never stands a known URL and dedupes across sources", () => {
    const current = profile({
      links: [{ label: "Recruiting", url: "https://example.com/recruit" }],
    });
    const review = computeCompanyImportReview(current, [
      source({
        links: [
          { label: "Careers page", url: "https://example.com/recruit" }, // known → silent
          { label: "Blog", url: "https://example.com/blog" }, // new → news
        ],
      }),
      source({ links: [{ label: "blog", url: "https://example.com/blog" }] }),
    ]);
    expect(review.news).toEqual([
      expect.objectContaining({ kind: "link", url: "https://example.com/blog" }),
    ]);
    expect(review.duplicates).toHaveLength(2);
  });
});

describe("applyCompanyImportReview", () => {
  const current = profile({
    intro: "Confirmed introduction",
    facts: [{ label: "Headcount", value: "40 people" }],
    links: [{ label: "Recruiting", url: "https://example.com/recruit" }],
  });

  it("appends selected news as { label, value } — the tray row's label stays on the draft (D-156)", () => {
    const review = computeCompanyImportReview(current, [
      source({
        facts: [{ label: "Office", value: "Tokyo" }],
        links: [{ label: "Blog", url: "https://example.com/blog" }],
      }),
    ]);
    const next = applyCompanyImportReview(current, review, [
      { entryKey: "fact:office" },
      { entryKey: "link:https://example.com/blog" },
    ]);
    expect(next.facts).toEqual([
      { label: "Headcount", value: "40 people" },
      { label: "Office", value: "Tokyo" },
    ]);
    for (const fact of next.facts ?? []) expect(Object.keys(fact)).toEqual(["label", "value"]);
    expect(next.links).toEqual([
      { label: "Recruiting", url: "https://example.com/recruit" },
      { label: "Blog", url: "https://example.com/blog" },
    ]);
    expect(next.intro).toBe("Confirmed introduction");
  });

  it("keeps the current value under the default conflict resolution", () => {
    const review = computeCompanyImportReview(current, [
      source({ facts: [{ label: "Headcount", value: "55 people" }] }),
    ]);
    const kept = applyCompanyImportReview(current, review, [{ entryKey: "fact:headcount" }]);
    expect(kept).toEqual(current);
    const keptExplicit = applyCompanyImportReview(current, review, [
      { entryKey: "fact:headcount", take: "current" },
    ]);
    expect(keptExplicit).toEqual(current);
  });

  it("replaces the value only when the reviewer takes the draft (no provenance stamped)", () => {
    const review = computeCompanyImportReview(current, [
      source({ facts: [{ label: "Headcount", value: "55 people" }] }),
    ]);
    const next = applyCompanyImportReview(current, review, [
      { entryKey: "fact:headcount", take: "draft" },
    ]);
    expect(next.facts).toEqual([{ label: "Headcount", value: "55 people" }]);
  });

  it("ignores unknown entry keys", () => {
    const review = computeCompanyImportReview(current, [source({})]);
    expect(applyCompanyImportReview(current, review, [{ entryKey: "fact:fictional" }])).toEqual(
      current,
    );
  });
});

const factArb = fc.record({
  label: fc.stringMatching(/^[a-z][a-z0-9]{0,10}$/),
  value: fc.stringMatching(/^[A-Za-z0-9]{1,12}$/),
});
const linkArb = fc
  .stringMatching(/^[a-z][a-z0-9]{0,10}$/)
  .map((slug) => ({ label: slug, url: `https://example.com/${slug}` }));

const currentArb = fc.record({
  intro: fc.option(fc.stringMatching(/^[A-Za-z0-9]{1,20}$/), { nil: undefined }),
  facts: fc.uniqueArray(factArb, {
    maxLength: 5,
    selector: (fact) => fact.label,
  }),
  links: fc.uniqueArray(linkArb, { maxLength: 4, selector: (link) => link.url }),
});
const fragmentArb = fc.record({
  intro: fc.option(fc.stringMatching(/^[A-Za-z0-9]{1,20}$/), { nil: undefined }),
  facts: fc.uniqueArray(factArb, { maxLength: 5, selector: (fact) => fact.label }),
  links: fc.uniqueArray(linkArb, { maxLength: 4, selector: (link) => link.url }),
});

it("never loses or changes a current value unless a draft value is chosen", () => {
  fc.assert(
    fc.property(currentArb, fragmentArb, fc.boolean(), (currentRaw, fragmentRaw, applyAll) => {
      const current = profile({
        ...(currentRaw.intro === undefined ? {} : { intro: currentRaw.intro }),
        ...(currentRaw.facts.length === 0 ? {} : { facts: currentRaw.facts }),
        ...(currentRaw.links.length === 0 ? {} : { links: currentRaw.links }),
      });
      const fragment = {
        ...(fragmentRaw.intro === undefined ? {} : { intro: fragmentRaw.intro }),
        ...(fragmentRaw.facts.length === 0 ? {} : { facts: fragmentRaw.facts }),
        ...(fragmentRaw.links.length === 0 ? {} : { links: fragmentRaw.links }),
      };
      const review = computeCompanyImportReview(current, [source(fragment)]);

      // Every selection except `take: "draft"`: news applied or not, conflicts defaulted or explicitly kept at
      // the current value.
      const selections: CompanyImportSelection[] = [
        ...(applyAll ? review.news.map((entry) => ({ entryKey: entry.entryKey })) : []),
        ...review.conflicts.map((entry) => ({
          entryKey: entry.entryKey,
          take: "current" as const,
        })),
      ];
      const next = applyCompanyImportReview(current, review, selections);

      const currentFacts = current.facts ?? [];
      expect((next.facts ?? []).slice(0, currentFacts.length)).toEqual(currentFacts);
      if (current.intro !== undefined) expect(next.intro).toBe(current.intro);
      const currentLinks = current.links ?? [];
      expect((next.links ?? []).slice(0, currentLinks.length)).toEqual(currentLinks);
    }),
  );
});

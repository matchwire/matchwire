import {
  candidateSearchFacetsForPosting,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
  OFFICE_FREQUENCY_LEVELS,
  officeFrequencyIndex,
} from "@matchwire/schema";
import fc from "fast-check";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { assemblePosting, fitCountSearch, postingDraft } from "./job-posting-editor";
import { JobPostingPreview } from "./job-posting-preview";
import {
  PAIR_LIST_CLASSES,
  PAIR_LIST_CONTAINER_CLASSES,
  PAIR_ROW_CLASSES,
  PAIR_TERM_CLASSES,
  PAIR_VALUE_CLASSES,
} from "./ui/pair-list";

/**
 * Static SSR covers conditional company Markdown, all twelve statutory pairs
 * with unset fallbacks, and fit-count mapping limited to implemented facets.
 * Live refetch behavior belongs to browser verification (ADR-0057).
 */

const FULL = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "### Mission\nKeep the service reliable",
  employmentType: "FULL_TIME",
  hiringOrganization: { name: "stored-name-ignored" },
  jobLocation: "JP-13",
  officeFrequency: { min: "office_1_2_days", max: "office_3_4_days" },
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 11_000_000, unit: "YEAR" },
  skillRequirements: [
    { name: "Kubernetes", necessity: "required" },
    { name: "Terraform", necessity: "preferred" },
  ],
  laborConditions: { placeOfWork: "Tokyo headquarters", socialInsurance: [] },
});

function render(companyIntro: string | null, posting = FULL): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <JobPostingPreview
        posting={posting}
        organizationName="Harukawa"
        companyIntro={companyIntro}
      />
    </I18nextProvider>,
  );
}

describe("job posting preview", () => {
  it("renders the company introduction as Markdown under a heading naming the company", () => {
    const markup = render("### About us\nWe work in procurement.");
    expect(markup).toContain('data-testid="preview-company-about"');
    expect(markup).toContain("会社について — Harukawa");
    expect(markup).toMatch(/<h3[^>]*>About us<\/h3>/);
  });

  it("omits the company section for an empty introduction", () => {
    for (const intro of [null, "", "   "]) {
      const markup = render(intro);
      expect(markup).not.toContain('data-testid="preview-company-about"');
      expect(markup).not.toContain("会社について");
    }
  });

  it("uses viewerOrganizationName as the employer name", () => {
    const markup = render(null);
    expect(markup).toMatch(/data-testid="preview-organization"[^>]*>Harukawa</);
    expect(markup).not.toContain("stored-name-ignored");
  });

  it("shows pay, location, attendance and employment chips with a Markdown description", () => {
    const markup = render(null);
    expect(markup).toContain("800万円〜1,100万円");
    expect(markup).toContain("東京都");
    expect(markup).toContain("出社は週1〜2日〜週3〜4日");
    expect(markup).toContain("正社員（フルタイム）");
    expect(markup).toMatch(/<h3[^>]*>Mission<\/h3>/);
    expect(markup).toContain("必須: Kubernetes");
    expect(markup).toContain("歓迎: Terraform");
  });

  it("renders twelve working condition pairs with values or missing indicators", () => {
    const markup = render(null);
    expect(markup).toMatch(/data-testid="preview-legal-place_of_work"[^>]*>Tokyo headquarters</);
    // An empty social-insurance array explicitly means not applicable, not unset.
    expect(markup).toMatch(/data-testid="preview-legal-social_insurance"[^>]*>該当なし</);
    expect(markup).toMatch(/data-testid="preview-legal-probation"[^>]*>未入力</);
    expect(markup).toMatch(/data-testid="preview-legal-smoking_policy"[^>]*>未入力</);
    expect(markup).toMatch(/data-testid="preview-legal-employer_name"[^>]*>Harukawa</);
    expect(markup.split('data-testid="preview-legal-').length - 1).toBe(12);
  });

  it("the twelve pairs are the shared pair list — the same part the public posting's conditions wear, never a copy", () => {
    const markup = render(null);
    const card = markup.slice(markup.indexOf('data-testid="preview-legal"'));
    const list = card.slice(0, card.indexOf("</dl>"));
    expect(list).toContain(
      `<div class="${PAIR_LIST_CONTAINER_CLASSES}"><dl class="${PAIR_LIST_CLASSES}">`,
    );
    expect(list.split(`<div class="${PAIR_ROW_CLASSES}">`).length - 1).toBe(12);
    expect(list.split(`<dt class="${PAIR_TERM_CLASSES}">`).length - 1).toBe(12);
    const values = list.match(/<dd class="[^"]*" data-testid="preview-legal-\w+"/g) ?? [];
    expect(values).toHaveLength(12);
    for (const value of values) expect(value).toContain(`class="${PAIR_VALUE_CLASSES} text-fg`);
  });
});

describe("mapping facets for the current candidate count", () => {
  const base = postingDraft(FULL);

  it("maps only required skills with all-of matching, location and annual pay by currency to the existing codec", () => {
    const search = new URLSearchParams(fitCountSearch(base));
    expect(search.getAll("skills")).toEqual(["Kubernetes"]);
    // Region entries expand to [region, country] — the room's comparison
    // table reads the same projection, so a "JP" (country) preference is
    // counted, not excluded.
    expect(search.getAll("desiredLocation")).toEqual(["JP-13", "JP"]);
    expect(search.getAll("desiredSalary")).toEqual(["JPY:8000000..11000000"]);
    // Occupation and work-arrangement facets are not implemented, so never
    // claim them in request parameters (keys() repeats per occurrence — fold).
    expect([...new Set(search.keys())].sort()).toEqual([
      "desiredLocation",
      "desiredSalary",
      "skills",
    ]);
  });

  it("expands and deduplicates regions in order instead of repeating raw values", () => {
    const multi = { ...base, jobLocations: ["JP-13", "JP-27"] };
    expect(new URLSearchParams(fitCountSearch(multi)).getAll("desiredLocation")).toEqual([
      "JP-13",
      "JP",
      "JP-27",
    ]);
  });

  it("expands country-only jobs into all catalog regions to include candidates specifying prefectures", () => {
    const entries = new URLSearchParams(fitCountSearch({ ...base, jobLocations: ["JP"] })).getAll(
      "desiredLocation",
    );
    // 47 prefectures behind the country head — a bare echo of the expansion
    // helper would be vacuous, so pin the shape with literals.
    expect(entries).toHaveLength(48);
    expect(entries[0]).toBe("JP");
    expect(entries).toContain("JP-13");
    expect(entries).toContain("JP-47");
  });

  it("omits location for unrestricted fully remote work using the comparison table rule", () => {
    const anywhere = {
      ...base,
      officeFrequency: { min: "remote_only", max: "office_monthly" } as const,
      applicantLocationType: "anywhere" as const,
    };
    const search = new URLSearchParams(fitCountSearch(anywhere));
    expect(search.getAll("desiredLocation")).toEqual([]);
    expect([...search.keys()].sort()).toEqual(["desiredSalary", "skills"]);
  });

  it("honors stored remote=full without officeFrequency for unrestricted locations", () => {
    const unsetRange = {
      ...base,
      officeFrequency: undefined,
      applicantLocationType: "anywhere" as const,
    };
    // The stored legacy value passes through exactly as assemblePosting
    // derives it; without it the axis stays (the draft states no full-remote).
    expect(
      new URLSearchParams(fitCountSearch(unsetRange, "full")).getAll("desiredLocation"),
    ).toEqual([]);
    expect(
      new URLSearchParams(fitCountSearch(unsetRange, "hybrid")).getAll("desiredLocation"),
    ).toEqual(["JP-13", "JP"]);
  });

  it("excludes preferred skills from the predicate", () => {
    const search = new URLSearchParams(fitCountSearch({ ...base, jobLocations: [] }));
    expect(search.getAll("skills")).not.toContain("Terraform");
  });

  it("multiplies monthly JPY by twelve to match annual room values", () => {
    const monthly = {
      ...base,
      salaryUnit: "MONTH" as const,
      salaryMin: "500000",
      salaryMax: "800000",
    };
    expect(new URLSearchParams(fitCountSearch(monthly)).getAll("desiredSalary")).toEqual([
      "JPY:6000000..9600000",
    ]);
  });

  it("includes the currency for annual pay outside JPY", () => {
    const usd = { ...base, salaryCurrency: "USD", salaryMin: "100000", salaryMax: "150000" };
    expect(new URLSearchParams(fitCountSearch(usd)).getAll("desiredSalary")).toEqual([
      "USD:100000..150000",
    ]);
  });

  it("omits annual pay for hourly jobs without assuming working hours", () => {
    const hourly = { ...base, salaryUnit: "HOUR" as const };
    const search = new URLSearchParams(fitCountSearch(hourly));
    expect(search.getAll("desiredSalary")).toEqual([]);
    expect([...new Set(search.keys())].sort()).toEqual(["desiredLocation", "skills"]);
  });

  it("maps a minimum alone to [min,min] instead of an unbounded range", () => {
    const minOnly = { ...base, salaryMax: "" };
    expect(new URLSearchParams(fitCountSearch(minOnly)).getAll("desiredSalary")).toEqual([
      "JPY:8000000..8000000",
    ]);
  });

  it("omits invalid fractional, negative, reversed, excessive or unsupported currency ranges before sending", () => {
    for (const broken of [
      { ...base, salaryMin: "12.5" },
      { ...base, salaryMin: "-1" },
      { ...base, salaryMin: "abc" },
      // min > max: the mid-edit state while a bound is being retyped.
      { ...base, salaryMax: "50000" },
      // Beyond safe integers a bound stringifies in exponent notation.
      { ...base, salaryMin: "10000000000000000000000", salaryMax: "" },
      { ...base, salaryCurrency: "yen" },
    ]) {
      expect(new URLSearchParams(fitCountSearch(broken)).getAll("desiredSalary")).toEqual([]);
    }
  });

  it("counts all candidates with an empty query for empty criteria", () => {
    expect(
      fitCountSearch({
        ...base,
        skillsRequired: [],
        jobLocations: [],
        salaryMin: "",
        salaryMax: "",
      }),
    ).toBe("");
  });

  it("property: fitCountSearch desiredLocation always matches the canonical facet projection", () => {
    const levelArb = fc.constantFrom(...OFFICE_FREQUENCY_LEVELS);
    const officeFrequencyArb = fc.option(
      fc
        .tuple(levelArb, levelArb)
        .map(([a, b]) =>
          officeFrequencyIndex(a) <= officeFrequencyIndex(b)
            ? { min: a, max: b }
            : { min: b, max: a },
        ),
      { nil: undefined },
    );
    const jobLocationsArb = fc.uniqueArray(
      fc.constantFrom("JP-13", "JP-27", "JP-47", "JP", "US", "US-CA", "TW", "TW-TPE"),
      { maxLength: 5 },
    );
    const applicantTypeArb = fc.constantFrom<"" | "anywhere" | "countries">(
      "",
      "anywhere",
      "countries",
    );
    const storedRemoteArb = fc.constantFrom<JobPosting["remote"]>(
      undefined,
      "full",
      "hybrid",
      "none",
    );
    fc.assert(
      fc.property(
        jobLocationsArb,
        officeFrequencyArb,
        applicantTypeArb,
        storedRemoteArb,
        fc.uniqueArray(fc.constantFrom("JP", "US", "TW"), { maxLength: 2 }),
        (
          jobLocations,
          officeFrequency,
          applicantLocationType,
          storedRemote,
          applicantCountries,
        ) => {
          const initial = jobPostingSchema.parse({
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE",
            description: "Body",
            hiringOrganization: { name: "Harukawa" },
            ...(storedRemote === undefined ? {} : { remote: storedRemote }),
          });
          const draft = {
            ...postingDraft(initial),
            jobLocations,
            officeFrequency,
            applicantLocationType,
            applicantCountries,
          };
          const sent = new URLSearchParams(fitCountSearch(draft, initial.remote)).getAll(
            "desiredLocation",
          );
          const canonical =
            candidateSearchFacetsForPosting(assemblePosting(initial, draft)).desiredLocation ?? [];
          expect(sent).toEqual(canonical);
        },
      ),
    );
  });
});

describe("contact information", () => {
  it("places preview-contact after statutory fields with tel: and mailto: links and a note", () => {
    const withContact = jobPostingSchema.parse({
      ...FULL,
      contact: {
        phone: "03-1234-5678",
        email: "hr@harukawa.example",
        note: "Direct recruiting contact",
      },
    });
    const markup = render(null, withContact);
    const legal = markup.indexOf('data-testid="preview-legal"');
    const contact = markup.indexOf('data-testid="preview-contact"');
    expect(legal).toBeGreaterThan(-1);
    expect(contact).toBeGreaterThan(legal);
    expect(markup).toContain("問い合わせ先");
    expect(markup).toContain('href="tel:03-1234-5678"');
    expect(markup).toContain('href="mailto:hr@harukawa.example"');
    expect(markup).toContain("Direct recruiting contact");
  });

  it("omits preview-contact without contact data", () => {
    const markup = render(null);
    expect(markup).not.toContain('data-testid="preview-contact"');
    expect(markup).not.toContain("問い合わせ先");
  });
});

import type { JobFacts } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { JobFactsCard } from "./job-facts-card";

/**
 * Shared job-facts card covers title and company, summary, a compact row of
 * disclosed facts, quiet occupation chips, ended-posting state, and missing-job
 * fallback. Formatting comes from label modules, so assertions match catalog copy.
 */

const fullFacts: JobFacts = {
  title: "Founding Engineer",
  summary: "Build the marketplace.",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
  remote: "hybrid",
  employmentType: "FULL_TIME",
  jobLocation: "JP-13",
  occupations: [
    { id: "00000000-0000-4000-8000-00000000a001", name: "Software Engineer" },
    { id: "00000000-0000-4000-8000-00000000a002", name: "Generalist" },
  ],
  published: true,
};

function render(job: JobFacts | null, companyName?: string | null): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <JobFactsCard job={job} companyName={companyName} />
    </I18nextProvider>,
  );
}

describe("summarizing accessible job postings in JobFactsCard", () => {
  it("shows title, company, summary, pay, remote work, employment type, location and occupation chips", () => {
    const markup = render(fullFacts, "Acme Ltd.");
    expect(markup).toContain('data-testid="job-facts"');
    expect(markup).toContain("Founding Engineer — Acme Ltd.");
    expect(markup).toContain('data-testid="job-facts-summary"');
    expect(markup).toContain("Build the marketplace.");
    // Every compact fact uses an existing salary, remote, employment, or
    // region label helper.
    expect(markup).toContain('data-testid="job-facts-row"');
    expect(markup).toContain("600万円〜900万円・一部リモート・正社員（フルタイム）・東京都");
    // Each occupation's name, one quiet chip per entry.
    expect(markup).toContain('data-testid="job-facts-occupations"');
    expect(markup).toContain("Software Engineer");
    expect(markup).toContain("Generalist");
    expect(markup).not.toContain('data-testid="job-facts-unpublished"');
  });

  it("uses one quiet outlined chip per occupation without Tier1 or Tier2 fills (D-135)", () => {
    const markup = render(fullFacts, null);
    const block =
      /<p[^>]*data-testid="job-facts-occupations"[^>]*>(.*?)<\/p>/.exec(markup)?.[1] ?? "";
    expect(block).not.toBe("");
    const chips = block.match(/<span[^>]*>/g) ?? [];
    expect(chips).toHaveLength(fullFacts.occupations?.length ?? 0);
    for (const chip of chips) {
      expect(chip).toContain("border-border-soft");
      expect(chip).not.toContain("bg-wire-tint");
      expect(chip).not.toContain("bg-ink-tint");
    }
  });

  it("lists multiple jobLocations and labels country-wide coverage explicitly", () => {
    const multi = render({ ...fullFacts, jobLocations: ["JP-13", "JP-27"] });
    expect(multi).toContain("東京都・大阪府");
    const country = render({ ...fullFacts, jobLocation: undefined, jobLocations: ["JP"] });
    expect(country).toContain("日本（全体）");
    expect(country).not.toContain(">JP<");
  });

  it("shows the title without a separator when companyName is absent", () => {
    const markup = render(fullFacts, null);
    expect(markup).toContain("Founding Engineer");
    expect(markup).not.toContain("Founding Engineer — ");
  });

  it("joins disclosed fields only and omits an empty details row", () => {
    const remoteOnly = render({
      title: "t",
      summary: null,
      remote: "full",
      published: true,
    });
    expect(remoteOnly).toContain("フルリモート");
    expect(remoteOnly).not.toContain("・");
    const bare = render({ title: "t", summary: null, published: true });
    expect(bare).not.toContain('data-testid="job-facts-row"');
    expect(bare).not.toContain('data-testid="job-facts-summary"');
    expect(bare).not.toContain('data-testid="job-facts-occupations"');
  });

  it("shows the closed listing chip for published: false", () => {
    const markup = render({ ...fullFacts, published: false });
    expect(markup).toContain('data-testid="job-facts-unpublished"');
    expect(markup).toContain("掲載終了");
  });

  it("shows fallback copy for a missing job", () => {
    const markup = render(null, "Acme Ltd.");
    expect(markup).toContain('data-testid="job-facts-gone"');
    expect(markup).toContain("求人票の掲載は終了しました");
    expect(markup).not.toContain('data-testid="job-facts"');
  });
});

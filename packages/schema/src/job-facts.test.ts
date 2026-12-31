import { describe, expect, it } from "vitest";
import { deriveJobFacts, JOB_SUMMARY_MAX_LENGTH, jobFactsSchema } from "./job-facts";
import { JOB_POSTING_VERSION } from "./version";

/**
 * The job-facts fragment supports full and partial postings, enforces the 160-code-point excerpt
 * boundary, parses degraded documents field by field (fold, never throw), and carries the published visibility
 * fact. DB-free.
 */

const fullPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Build the marketplace.",
  hiringOrganization: { name: "matchwire" },
  baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000 },
  remote: "hybrid",
  employmentType: "FULL_TIME",
  jobLocation: "JP-13",
  occupations: [{ id: "00000000-0000-4000-8000-0000000000e1", name: "Software Engineer" }],
};

describe("deriveJobFacts table cases", () => {
  it("returns every highlight from a complete posting", () => {
    const facts = deriveJobFacts({
      title: "Founding Engineer",
      posting: fullPosting,
      publishedAt: new Date(),
    });
    expect(facts).toEqual({
      title: "Founding Engineer",
      summary: "Build the marketplace.",
      baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
      remote: "hybrid",
      employmentType: "FULL_TIME",
      jobLocation: "JP-13",
      occupations: [{ id: "00000000-0000-4000-8000-0000000000e1", name: "Software Engineer" }],
      published: true,
    });
    expect(jobFactsSchema.parse(facts)).toEqual(facts);
  });

  it("folds absent optional fields to undefined and a missing description to null", () => {
    const facts = deriveJobFacts({
      title: "Founding Engineer",
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Founding Engineer",
        hiringOrganization: { name: "matchwire" },
      },
      publishedAt: new Date(),
    });
    expect(facts).toEqual({ title: "Founding Engineer", summary: null, published: true });
  });

  it("truncates the summary at the 160-code-point boundary (code points, not UTF-16 units)", () => {
    // Surrogate-pair characters: 160 of them are 320 UTF-16 units — the cap
    // must count code points rather than UTF-16 units.
    const atLimit = "😀".repeat(JOB_SUMMARY_MAX_LENGTH);
    const over = `${atLimit} a`;
    const posting = (description: string) => ({ ...fullPosting, description });
    expect(
      deriveJobFacts({ title: "t", posting: posting(atLimit), publishedAt: null }).summary,
    ).toBe(atLimit);
    expect(deriveJobFacts({ title: "t", posting: posting(over), publishedAt: null }).summary).toBe(
      `${atLimit}…`,
    );
  });

  it("carries the plural jobLocations beside the deprecated single field", () => {
    const facts = deriveJobFacts({
      title: "Founding Engineer",
      posting: { ...fullPosting, jobLocations: ["JP", "US-CA"] },
      publishedAt: new Date(),
    });
    expect(facts.jobLocations).toEqual(["JP", "US-CA"]);
    expect(facts.jobLocation).toBe("JP-13");
    expect(jobFactsSchema.parse(facts)).toEqual(facts);
  });

  it("folds degraded fields to undefined without throwing (field-level lenient parse)", () => {
    const facts = deriveJobFacts({
      title: "Founding Engineer",
      posting: {
        ...fullPosting,
        description: 42, // wrong type → summary null
        baseSalary: { currency: "JPY", min: "Six million" }, // wrong type → undefined
        remote: "sometimes", // outside the enum → undefined
        employmentType: "GIG", // outside the enum → undefined
        jobLocation: 13, // wrong type → undefined
        jobLocations: ["Tokyo"], // malformed code → undefined
        occupations: [{ id: "not-a-uuid" }], // degraded entry → whole axis undefined
      },
      publishedAt: new Date(),
    });
    expect(facts).toEqual({ title: "Founding Engineer", summary: null, published: true });
  });

  it("survives a non-object posting document (null / scalar) — everything folds", () => {
    for (const posting of [null, undefined, "garbage", 7]) {
      expect(deriveJobFacts({ title: "t", posting, publishedAt: null })).toEqual({
        title: "t",
        summary: null,
        published: false,
      });
    }
  });

  it("published ⇔ publishedAt non-null (ADR-0082 visibility fact)", () => {
    expect(
      deriveJobFacts({ title: "t", posting: fullPosting, publishedAt: new Date() }).published,
    ).toBe(true);
    expect(deriveJobFacts({ title: "t", posting: fullPosting, publishedAt: null }).published).toBe(
      false,
    );
  });
});

describe("contact never rides the facts fragment (ADR-0216)", () => {
  it("jobFactsSchema's key set — identity pin, no contact", () => {
    expect(Object.keys(jobFactsSchema.shape)).toEqual([
      "title",
      "summary",
      "baseSalary",
      "remote",
      "employmentType",
      "jobLocation",
      "jobLocations",
      "occupations",
      "published",
    ]);
  });

  it("a posting with a contact derives the same facts as one without", () => {
    const publishedAt = new Date();
    const without = deriveJobFacts({
      title: "Founding Engineer",
      posting: fullPosting,
      publishedAt,
    });
    const withContact = deriveJobFacts({
      title: "Founding Engineer",
      posting: {
        ...fullPosting,
        contact: {
          phone: "03-1234-5678",
          email: "hr@example.com",
          note: "Direct recruiting contact",
        },
      },
      publishedAt,
    });
    expect(withContact).toEqual(without);
    expect("contact" in withContact).toBe(false);
  });

  it("a posting with an employer address derives the same facts as one without — the address reaches no fact", () => {
    const publishedAt = new Date();
    const without = deriveJobFacts({
      title: "Founding Engineer",
      posting: fullPosting,
      publishedAt,
    });
    const withAddress = deriveJobFacts({
      title: "Founding Engineer",
      posting: {
        ...fullPosting,
        hiringOrganization: {
          ...fullPosting.hiringOrganization,
          address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
        },
      },
      publishedAt,
    });
    expect(withAddress).toEqual(without);
    expect(JSON.stringify(withAddress)).not.toContain("Marunouchi");
  });
});

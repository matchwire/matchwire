import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as schemaIndex from "../index";
import { type JobPosting, jobPostingSchema } from "../job";
import {
  PUBLIC_JOB_POSTING_FIELDS,
  type PublicJobPublication,
  publicJobPostingView,
} from "../job-public-view";
import { JOB_POSTING_VERSION } from "../version";
import {
  GOOGLE_JOB_POSTING_KEYS,
  type GoogleJobPosting,
  toGoogleJobPosting,
} from "./google-job-posting";

const JOB_ID = "00000000-0000-4000-8000-000000000101";
const URL = `https://matchwire.example/public/jobs/${JOB_ID}`;
const ORIGINAL = "2026-09-01T00:00:00.000Z";
const DEADLINE = "2027-03-31T14:59:59.000Z";
const UPDATED = "2026-09-10T03:00:00.000Z";

const BASE = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Product Engineer",
  description:
    "### Responsibilities\nHelp grow an AI-native **talent marketplace**.\n- Design\n- Operations",
  occupations: [{ id: "00000000-0000-4000-8000-0000000000e1", name: "Software Engineer" }],
  hiringOrganization: {
    name: "VRT Ltd.",
    sameAs: "https://vrt.example",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@example.com", phone: "03-1234-5678", note: "Recruiter" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13", "JP-27"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
  laborConditions: { placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo" },
} as const;

function model(overrides: Record<string, unknown> = {}): PublicJobPublication {
  const raw: Record<string, unknown> = { ...BASE, ...overrides };
  for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete raw[key];
  const posting: JobPosting = jobPostingSchema.parse(raw);
  return {
    jobId: JOB_ID,
    view: publicJobPostingView(posting),
    originalPublishedAt: ORIGINAL,
    validThrough: DEADLINE,
    postingUpdatedAt: UPDATED,
  };
}

function project(overrides: Record<string, unknown> = {}): GoogleJobPosting | null {
  return toGoogleJobPosting(model(overrides), { url: URL });
}

describe("toGoogleJobPosting — the full document", () => {
  it("emits the fixed head, the HTML description, the employer's dates, every location as a Place, and the contact", () => {
    expect(project()).toEqual({
      "@context": "https://schema.org",
      "@type": "JobPosting",
      title: "Product Engineer",
      description:
        "<h3>Responsibilities</h3><p>Help grow an AI-native <strong>talent marketplace</strong>.</p><ul><li>Design</li><li>Operations</li></ul>",
      datePosted: ORIGINAL,
      validThrough: DEADLINE,
      hiringOrganization: {
        "@type": "Organization",
        name: "VRT Ltd.",
        sameAs: "https://vrt.example",
      },
      identifier: { "@type": "PropertyValue", name: "matchwire", value: JOB_ID },
      url: URL,
      employmentType: "FULL_TIME",
      jobLocation: [
        {
          "@type": "Place",
          address: { "@type": "PostalAddress", addressCountry: "JP", addressRegion: "JP-13" },
        },
        {
          "@type": "Place",
          address: { "@type": "PostalAddress", addressCountry: "JP", addressRegion: "JP-27" },
        },
      ],
      baseSalary: {
        "@type": "MonetaryAmount",
        currency: "JPY",
        value: {
          "@type": "QuantitativeValue",
          minValue: 8_000_000,
          maxValue: 14_000_000,
          unitText: "YEAR",
        },
      },
      applicationContact: {
        "@type": "ContactPoint",
        email: "careers@example.com",
        telephone: "03-1234-5678",
      },
    });
  });

  it("the description is renderMarkdownBlocksHtml over the view's description — one grammar for the page and the markup", () => {
    const scripted = project({ description: "Body</script><script>alert(1)</script>" });
    expect(scripted?.description).toBe(
      "<p>Body&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>",
    );
  });
});

describe("work locations (AC2)", () => {
  it("a whole-country location is a country-only address — no addressRegion", () => {
    expect(project({ jobLocations: ["JP"] })?.jobLocation).toEqual([
      { "@type": "Place", address: { "@type": "PostalAddress", addressCountry: "JP" } },
    ]);
  });

  it("one region is still an array; a mixed list keeps order and each entry's own shape", () => {
    expect(project({ jobLocations: ["JP-13"] })?.jobLocation).toHaveLength(1);
    expect(project({ jobLocations: ["JP", "JP-27"] })?.jobLocation).toEqual([
      { "@type": "Place", address: { "@type": "PostalAddress", addressCountry: "JP" } },
      {
        "@type": "Place",
        address: { "@type": "PostalAddress", addressCountry: "JP", addressRegion: "JP-27" },
      },
    ]);
  });

  it("the legacy single jobLocation reaches the projection through the view's plural list", () => {
    expect(project({ jobLocations: undefined, jobLocation: "JP-13" })?.jobLocation).toEqual([
      {
        "@type": "Place",
        address: { "@type": "PostalAddress", addressCountry: "JP", addressRegion: "JP-13" },
      },
    ]);
  });

  it("no location → no jobLocation key (a TELECOMMUTE posting with countries)", () => {
    const remote = project({
      jobLocations: undefined,
      remote: "full",
      applicantLocation: { type: "countries", countries: ["JP", "US"] },
    });
    expect(remote).not.toBeNull();
    expect(Object.hasOwn(remote as object, "jobLocation")).toBe(false);
  });
});

describe("remote and applicant countries (AC2)", () => {
  it("TELECOMMUTE only for remote === full; hybrid, none and absent emit no jobLocationType", () => {
    expect(project({ remote: "full" })?.jobLocationType).toBe("TELECOMMUTE");
    for (const remote of ["hybrid", "none", undefined]) {
      const document = project({ remote }) as object;
      expect(Object.hasOwn(document, "jobLocationType"), String(remote)).toBe(false);
    }
  });

  it("applicantLocationRequirements only for type countries, order preserved; anywhere and absent emit no key and no sentinel", () => {
    expect(
      project({ applicantLocation: { type: "countries", countries: ["US", "JP"] } })
        ?.applicantLocationRequirements,
    ).toEqual([
      { "@type": "Country", name: "US" },
      { "@type": "Country", name: "JP" },
    ]);
    for (const applicantLocation of [{ type: "anywhere" }, undefined]) {
      const document = project({ applicantLocation }) as object;
      expect(Object.hasOwn(document, "applicantLocationRequirements")).toBe(false);
      expect(JSON.stringify(document)).not.toContain("Anywhere");
    }
  });
});

describe("markup suppression (AC3)", () => {
  it("no location and no TELECOMMUTE+countries → null: world remote, anywhere, undisclosed", () => {
    expect(project({ jobLocations: undefined })).toBeNull();
    expect(project({ jobLocations: undefined, remote: "full" })).toBeNull();
    expect(
      project({ jobLocations: undefined, remote: "full", applicantLocation: { type: "anywhere" } }),
    ).toBeNull();
    expect(
      project({
        jobLocations: undefined,
        remote: "hybrid",
        applicantLocation: { type: "countries", countries: ["JP"] },
      }),
    ).toBeNull();
  });

  it("a location alone, or TELECOMMUTE with countries alone, carries markup", () => {
    expect(project({ jobLocations: ["JP"], remote: undefined })).not.toBeNull();
    expect(
      project({
        jobLocations: undefined,
        remote: "full",
        applicantLocation: { type: "countries", countries: ["JP"] },
      }),
    ).not.toBeNull();
  });
});

describe("salary and dates (AC4)", () => {
  it("copies one side, both sides and all three units without estimation", () => {
    expect(
      project({ baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" } })?.baseSalary,
    ).toEqual({
      "@type": "MonetaryAmount",
      currency: "JPY",
      value: { "@type": "QuantitativeValue", minValue: 5_000_000, unitText: "YEAR" },
    });
    expect(
      project({ baseSalary: { currency: "USD", max: 12_000, unit: "MONTH" } })?.baseSalary,
    ).toEqual({
      "@type": "MonetaryAmount",
      currency: "USD",
      value: { "@type": "QuantitativeValue", maxValue: 12_000, unitText: "MONTH" },
    });
    expect(
      project({ baseSalary: { currency: "JPY", min: 1_500, max: 2_000, unit: "HOUR" } })
        ?.baseSalary,
    ).toEqual({
      "@type": "MonetaryAmount",
      currency: "JPY",
      value: { "@type": "QuantitativeValue", minValue: 1_500, maxValue: 2_000, unitText: "HOUR" },
    });
  });

  it("a salary with neither bound, or no salary, emits no baseSalary key", () => {
    expect(
      Object.hasOwn(
        project({ baseSalary: { currency: "JPY", unit: "YEAR" } }) as object,
        "baseSalary",
      ),
    ).toBe(false);
    expect(Object.hasOwn(project({ baseSalary: undefined }) as object, "baseSalary")).toBe(false);
  });

  it("the contact carries email and telephone only; the note stays on the page", () => {
    expect(project({ contact: { email: "a@example.com" } })?.applicationContact).toEqual({
      "@type": "ContactPoint",
      email: "a@example.com",
    });
    expect(
      project({ contact: { phone: "03-0000-0000", note: "Recruiter" } })?.applicationContact,
    ).toEqual({
      "@type": "ContactPoint",
      telephone: "03-0000-0000",
    });
    expect(Object.hasOwn(project({ contact: undefined }) as object, "applicationContact")).toBe(
      false,
    );
  });
});

describe("negative pins (AC5)", () => {
  const BANNED = [
    "additionalProperty",
    "directApply",
    "occupationalCategory",
    "occupations",
    "materialRequirements",
    "schemaVersion",
    "assigneeOnly",
    "organizationId",
    "version",
    "candidate",
    "note",
    "postingUpdatedAt",
  ];

  it("the emitted key set is a subset of the fixed allowlist; none of the banned names appears anywhere in the JSON", () => {
    const document = project() as GoogleJobPosting;
    expect(
      Object.keys(document).every((key) =>
        (GOOGLE_JOB_POSTING_KEYS as readonly string[]).includes(key),
      ),
    ).toBe(true);
    const json = JSON.stringify(document);
    for (const name of BANNED) expect(json, name).not.toContain(`"${name}"`);
    // The organization body is name (+ sameAs) only: the address line is on
    // the HTML, never in the markup (Place.address is the work location, a
    // different key on a different node).
    expect(Object.keys(document.hiringOrganization).sort()).toEqual(["@type", "name", "sameAs"]);
    expect(json).not.toContain("Marunouchi Building");
    expect(json).not.toContain("Recruiter");
    expect(json).not.toContain("Software Engineer");
    expect(json).not.toContain("resume");
  });

  it("property: whichever public keys a posting states, the output keys stay inside the allowlist and no banned name appears", () => {
    const optional = PUBLIC_JOB_POSTING_FIELDS.filter(
      (field) => !["title", "description", "hiringOrganization"].includes(field),
    );
    fc.assert(
      fc.property(
        fc.subarray([...optional]),
        fc.constantFrom("full", "hybrid", "none"),
        (dropped, remote) => {
          const overrides: Record<string, unknown> = { remote };
          for (const field of dropped) overrides[field] = undefined;
          const document = project(overrides);
          if (document === null) return;
          expect(
            Object.keys(document).every((key) =>
              (GOOGLE_JOB_POSTING_KEYS as readonly string[]).includes(key),
            ),
          ).toBe(true);
          const json = JSON.stringify(document);
          for (const name of BANNED) expect(json).not.toContain(`"${name}"`);
          expect(Object.hasOwn(document.hiringOrganization, "address")).toBe(false);
        },
      ),
    );
  });
});

describe("package surface", () => {
  it("the key allowlist is exported from the package index", () => {
    expect(schemaIndex.GOOGLE_JOB_POSTING_KEYS).toBe(GOOGLE_JOB_POSTING_KEYS);
  });
});

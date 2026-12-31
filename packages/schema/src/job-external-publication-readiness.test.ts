import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as schemaIndex from "./index";
import { type JobPosting, jobPostingSchema } from "./job";
import {
  JOB_EXTERNAL_PUBLICATION_ITEM_IDS,
  type JobExternalPublicationItemId,
  jobExternalPublicationReadiness,
  jobExternalPublicationReadinessSchema,
} from "./job-external-publication-readiness";
import { jobPostingPublishReadiness } from "./job-publish-readiness";
import { JOB_POSTING_VERSION } from "./version";

const ADDRESS = "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo";

/** Every disclosure item met and every work location in Japan. */
const disclosed: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire", address: ADDRESS },
  contact: { phone: "03-1234-5678" },
  jobLocations: ["JP-13"],
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: { placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo" },
});

const unmetIds = (posting: JobPosting): JobExternalPublicationItemId[] =>
  jobExternalPublicationReadiness(posting)
    .items.filter((item) => !item.met)
    .map((item) => item.id);

const withLocations = (locations: Partial<Pick<JobPosting, "jobLocation" | "jobLocations">>) =>
  jobPostingSchema.parse({
    ...disclosed,
    jobLocation: undefined,
    jobLocations: undefined,
    ...locations,
  });

/** Per-item flips: each entry breaks exactly ONE disclosure item of the disclosed posting. */
const FLIPS: ReadonlyArray<[JobExternalPublicationItemId, (p: JobPosting) => JobPosting]> = [
  ["employer_address", (p) => ({ ...p, hiringOrganization: { name: p.hiringOrganization.name } })],
  ["employer_contact", (p) => ({ ...p, contact: undefined })],
  ["wage", (p) => ({ ...p, baseSalary: undefined })],
  ["place_of_work", (p) => ({ ...p, laborConditions: undefined })],
];

describe("jobExternalPublicationReadiness — direct-display policy version 1", () => {
  it("the item vocabulary is the six recruiting-entity disclosure items plus the JP condition, in render order — identity pin", () => {
    expect([...JOB_EXTERNAL_PUBLICATION_ITEM_IDS]).toEqual([
      "employer_name",
      "employer_address",
      "employer_contact",
      "work_content",
      "place_of_work",
      "wage",
      "japan_work_location",
    ]);
  });

  it("a posting with the six items and a Japanese work location is ready, every item met, in the locked order", () => {
    const readiness = jobExternalPublicationReadiness(disclosed);
    expect(readiness.ready).toBe(true);
    expect(readiness.items).toEqual(
      JOB_EXTERNAL_PUBLICATION_ITEM_IDS.map((id) => ({ id, met: true })),
    );
  });

  it.each(FLIPS)("dropping the content behind %s leaves exactly that item unmet", (id, flip) => {
    const flipped = jobPostingSchema.parse(flip(structuredClone(disclosed)));
    expect(unmetIds(flipped)).toEqual([id]);
    expect(jobExternalPublicationReadiness(flipped).ready).toBe(false);
  });

  it("the shared items and the JP condition are judged on a minimal posting too — nothing throws on absent fields", () => {
    const minimal = jobPostingSchema.parse({
      schemaVersion: JOB_POSTING_VERSION,
      title: "Founding Engineer",
      description: "Help build the AI-native talent marketplace.",
      hiringOrganization: { name: "matchwire" },
    });
    expect(unmetIds(minimal)).toEqual([
      "employer_address",
      "employer_contact",
      "place_of_work",
      "wage",
      "japan_work_location",
    ]);
  });

  it("the Zod mirror accepts the function's output and rejects an unknown item id or an extra key", () => {
    const readiness = jobExternalPublicationReadiness(disclosed);
    expect(jobExternalPublicationReadinessSchema.parse(readiness)).toEqual(readiness);
    expect(
      jobExternalPublicationReadinessSchema.safeParse({
        ready: false,
        items: [{ id: "inquiry_desk", met: false }],
      }).success,
    ).toBe(false);
    expect(
      jobExternalPublicationReadinessSchema.safeParse({ ...readiness, policyVersion: 1 }).success,
    ).toBe(false);
  });

  it("re-exports the readiness surface from the package index", () => {
    expect(schemaIndex.JOB_EXTERNAL_PUBLICATION_ITEM_IDS).toBe(JOB_EXTERNAL_PUBLICATION_ITEM_IDS);
  });
});

describe("japan_work_location — the initial JP cohort condition", () => {
  it("is unmet for a foreign location and for a mixed list", () => {
    expect(unmetIds(withLocations({ jobLocations: ["US-CA"] }))).toEqual(["japan_work_location"]);
    expect(unmetIds(withLocations({ jobLocations: ["JP-13", "US-CA"] }))).toEqual([
      "japan_work_location",
    ]);
    expect(unmetIds(withLocations({}))).toEqual(["japan_work_location"]);
  });

  it("is met for the whole country, for several prefectures, and for the deprecated single field alone", () => {
    expect(unmetIds(withLocations({ jobLocations: ["JP"] }))).toEqual([]);
    expect(unmetIds(withLocations({ jobLocations: ["JP-13", "JP-27"] }))).toEqual([]);
    expect(unmetIds(withLocations({ jobLocation: "JP-13" }))).toEqual([]);
  });
});

describe("the four shared items read the market gate (the condition exists exactly once)", () => {
  const SHARED = ["employer_name", "work_content", "place_of_work", "wage"] as const;

  // Of the four shared ids only wage and place_of_work can actually swing on a
  // PARSED posting — name and description are schema-guaranteed non-empty, so
  // employer_name and work_content are met on every generated document. The
  // description axis is kept so the property still reads over the whole
  // shared set rather than a hand-picked pair.
  const arbitraryPosting = fc
    .record({
      description: fc.constantFrom("Help build the AI-native talent marketplace.", "x"),
      address: fc.option(fc.constant(ADDRESS), { nil: undefined }),
      contact: fc.option(fc.constant({ email: "hr@example.com" }), { nil: undefined }),
      baseSalary: fc.option(
        fc.constantFrom(
          { currency: "JPY", min: 8_000_000, unit: "YEAR" },
          { currency: "JPY", max: 14_000_000, unit: "YEAR" },
          { currency: "JPY", unit: "YEAR" },
        ),
        { nil: undefined },
      ),
      placeOfWork: fc.option(fc.constant("1-1-1 Marunouchi, Chiyoda, Tokyo"), { nil: undefined }),
      jobLocations: fc.option(
        fc.constantFrom(["JP-13"], ["JP"], ["US-CA"], ["JP-13", "US-CA"], ["JP-13", "JP-27"]),
        { nil: undefined },
      ),
    })
    .map(({ description, address, contact, baseSalary, placeOfWork, jobLocations }) =>
      jobPostingSchema.parse({
        schemaVersion: JOB_POSTING_VERSION,
        title: "Founding Engineer",
        description,
        hiringOrganization: { name: "matchwire", ...(address === undefined ? {} : { address }) },
        ...(contact === undefined ? {} : { contact }),
        ...(baseSalary === undefined ? {} : { baseSalary }),
        ...(placeOfWork === undefined ? {} : { laborConditions: { placeOfWork } }),
        ...(jobLocations === undefined ? {} : { jobLocations }),
      }),
    );

  it("for any posting, each shared id's met state equals jobPostingPublishReadiness's for the same id", () => {
    fc.assert(
      fc.property(arbitraryPosting, (posting) => {
        const market = new Map(
          jobPostingPublishReadiness(posting).items.map((item) => [item.id, item.met]),
        );
        const external = new Map(
          jobExternalPublicationReadiness(posting).items.map((item) => [item.id, item.met]),
        );
        for (const id of SHARED) {
          expect(external.get(id), id).toBe(market.get(id));
        }
      }),
    );
  });
});

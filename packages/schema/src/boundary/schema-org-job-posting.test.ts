import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  EDUCATION_LEVELS,
  type JobPosting,
  jobPostingSchema,
  LANGUAGE_LEVELS,
  SKILL_NECESSITIES,
} from "../job";
import {
  CERTIFICATION_REQUIREMENTS_PROPERTY_ID,
  EDUCATION_REQUIREMENT_PROPERTY_ID,
  EXPERIENCE_REQUIREMENT_PROPERTY_ID,
  JOB_LOCATIONS_PROPERTY_ID,
  LABOR_CONDITIONS_PROPERTY_ID,
  LANGUAGE_REQUIREMENTS_PROPERTY_ID,
  RELOCATION_SUPPORT_PROPERTY_ID,
  REMOTE_PROPERTY_ID,
  SCHEMA_VERSION_PROPERTY_ID,
  type SchemaOrgCredentialCategory,
  SKILL_REQUIREMENTS_PROPERTY_ID,
  toSchemaOrgJobPosting,
  VISA_SPONSORSHIP_PROPERTY_ID,
} from "./schema-org-job-posting";
import { JOB_POSTING_VERSION } from "../version";

const posting: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  employmentType: "FULL_TIME",
  hiringOrganization: { name: "matchwire", sameAs: "https://matchwire.dev" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  skills: ["TypeScript", "PostgreSQL"],
  laborConditions: {
    placeOfWork: "1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: false },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

describe("toSchemaOrgJobPosting", () => {
  it("emits JSON-LD with the standard-field mapping", () => {
    expect(toSchemaOrgJobPosting(posting)).toEqual({
      "@context": "https://schema.org",
      "@type": "JobPosting",
      title: "Founding Engineer",
      description: "Help build the AI-native talent marketplace.",
      employmentType: "FULL_TIME",
      hiringOrganization: {
        "@type": "Organization",
        name: "matchwire",
        sameAs: "https://matchwire.dev",
      },
      jobLocation: {
        "@type": "Place",
        address: { "@type": "PostalAddress", addressCountry: "JP", addressRegion: "JP-13" },
      },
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
      skills: ["TypeScript", "PostgreSQL"],
      additionalProperty: [
        { "@type": "PropertyValue", propertyID: SCHEMA_VERSION_PROPERTY_ID, value: "3.0.0" },
        {
          "@type": "PropertyValue",
          propertyID: LABOR_CONDITIONS_PROPERTY_ID,
          value: JSON.stringify(posting.laborConditions),
        },
      ],
    });
  });

  it("omits absent optional fields instead of emitting undefined keys", () => {
    const minimal = jobPostingSchema.parse({
      schemaVersion: JOB_POSTING_VERSION,
      title: "Engineer",
      description: "Build things.",
      hiringOrganization: { name: "matchwire" },
    });
    const document = toSchemaOrgJobPosting(minimal);
    expect(document).toEqual({
      "@context": "https://schema.org",
      "@type": "JobPosting",
      title: "Engineer",
      description: "Build things.",
      hiringOrganization: { "@type": "Organization", name: "matchwire" },
      additionalProperty: [
        { "@type": "PropertyValue", propertyID: SCHEMA_VERSION_PROPERTY_ID, value: "3.0.0" },
      ],
    });
    expect(Object.keys(document)).not.toContain("employmentType");
    expect(Object.keys(document.hiringOrganization)).not.toContain("sameAs");
  });

  it("locks the propertyID URIs to the ADR-0065 namespace (MATCHWIRE_PROPERTY_URI_BASE)", () => {
    expect(SCHEMA_VERSION_PROPERTY_ID).toBe("https://matchwire.dev/schema/property/schemaVersion");
    expect(LABOR_CONDITIONS_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/laborConditions",
    );
    expect(REMOTE_PROPERTY_ID).toBe("https://matchwire.dev/schema/property/remote");
    expect(VISA_SPONSORSHIP_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/visaSponsorship",
    );
    expect(RELOCATION_SUPPORT_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/relocationSupport",
    );
    expect(LANGUAGE_REQUIREMENTS_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/languageRequirements",
    );
    expect(EXPERIENCE_REQUIREMENT_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/experienceRequirement",
    );
    expect(EDUCATION_REQUIREMENT_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/educationRequirement",
    );
    expect(CERTIFICATION_REQUIREMENTS_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/certificationRequirements",
    );
    expect(SKILL_REQUIREMENTS_PROPERTY_ID).toBe(
      "https://matchwire.dev/schema/property/skillRequirements",
    );
  });

  describe("jobLocations projection", () => {
    const withFields = (fields: object) => jobPostingSchema.parse({ ...posting, ...fields });
    const carryOf = (document: ReturnType<typeof toSchemaOrgJobPosting>) =>
      document.additionalProperty.find(
        (property) => property.propertyID === JOB_LOCATIONS_PROPERTY_ID,
      );

    it("locks the propertyID URI", () => {
      expect(JOB_LOCATIONS_PROPERTY_ID).toBe("https://matchwire.dev/schema/property/jobLocations");
    });

    it("a one-region list projects exactly as the legacy single field, with no carry", () => {
      const single = withFields({ jobLocation: undefined, jobLocations: ["JP-13"] });
      const document = toSchemaOrgJobPosting(single);
      expect(document.jobLocation).toEqual(toSchemaOrgJobPosting(posting).jobLocation);
      expect(carryOf(document)).toBeUndefined();
    });

    it("a multi-region list projects the FIRST region as the Place and carries the whole list", () => {
      const multi = withFields({ jobLocation: undefined, jobLocations: ["JP-27", "JP-13"] });
      const document = toSchemaOrgJobPosting(multi);
      expect(document.jobLocation?.address.addressRegion).toBe("JP-27");
      expect(carryOf(document)?.value).toBe(JSON.stringify(["JP-27", "JP-13"]));
    });

    it("a country-only list emits NO Place (addressRegion cannot carry a country) and carries the list", () => {
      const country = withFields({ jobLocation: undefined, jobLocations: ["JP"] });
      const document = toSchemaOrgJobPosting(country);
      expect(Object.keys(document)).not.toContain("jobLocation");
      expect(carryOf(document)?.value).toBe(JSON.stringify(["JP"]));
    });

    it("a mixed country+region list uses the first REGION entry for the Place", () => {
      const mixed = withFields({ jobLocation: undefined, jobLocations: ["JP", "US-CA"] });
      const document = toSchemaOrgJobPosting(mixed);
      expect(document.jobLocation?.address.addressRegion).toBe("US-CA");
      expect(carryOf(document)?.value).toBe(JSON.stringify(["JP", "US-CA"]));
    });
  });

  describe("remote / applicantLocation projection", () => {
    const withFields = (fields: object) => jobPostingSchema.parse({ ...posting, ...fields });

    it('remote: "full" emits jobLocationType "TELECOMMUTE"', () => {
      const document = toSchemaOrgJobPosting(withFields({ remote: "full" }));
      expect(document.jobLocationType).toBe("TELECOMMUTE");
    });

    it('applicantLocation { type: "anywhere" } emits the "Anywhere" Country sentinel', () => {
      const document = toSchemaOrgJobPosting(
        withFields({ applicantLocation: { type: "anywhere" } }),
      );
      expect(document.applicantLocationRequirements).toEqual([
        { "@type": "Country", name: "Anywhere" },
      ]);
    });
  });

  describe("visaSponsorship / relocationSupport projection", () => {
    const withFields = (fields: object) => jobPostingSchema.parse({ ...posting, ...fields });
    const groups = [
      { field: "visaSponsorship", propertyID: VISA_SPONSORSHIP_PROPERTY_ID },
      { field: "relocationSupport", propertyID: RELOCATION_SUPPORT_PROPERTY_ID },
    ] as const;

    it("a present group rides additionalProperty as ONE opaque-JSON entry under its locked URI", () => {
      for (const { field, propertyID } of groups) {
        for (const group of [
          { available: true },
          { available: false },
          { available: true, detail: "Conditions apply" },
        ]) {
          const properties = toSchemaOrgJobPosting(
            withFields({ [field]: group }),
          ).additionalProperty;
          expect(properties.filter((p) => p.propertyID === propertyID)).toEqual([
            { "@type": "PropertyValue", propertyID, value: JSON.stringify(group) },
          ]);
        }
      }
    });

    it("neither field changes any standard document key", () => {
      const grown = withFields({
        remote: "full",
        applicantLocation: { type: "anywhere" },
        visaSponsorship: { available: true, detail: "Help with work visa applications" },
        relocationSupport: { available: false },
      });
      const baseline = toSchemaOrgJobPosting(
        withFields({ remote: "full", applicantLocation: { type: "anywhere" } }),
      );
      const document = toSchemaOrgJobPosting(grown);
      const { additionalProperty: _grownExtras, ...grownStandard } = document;
      const { additionalProperty: _baseExtras, ...baselineStandard } = baseline;
      expect(grownStandard).toEqual(baselineStandard);
      expect(document.jobLocationType).toBe("TELECOMMUTE");
      expect(document.applicantLocationRequirements).toEqual([
        { "@type": "Country", name: "Anywhere" },
      ]);
      expect(document.jobLocation).toEqual(baseline.jobLocation);
    });
  });

  describe("languageRequirements projection", () => {
    const withFields = (fields: object) => jobPostingSchema.parse({ ...posting, ...fields });
    const requirements = [
      { language: "ja", level: "business", detail: "Equivalent to JLPT N1" },
      { language: "en", level: "conversational" },
    ];

    it("the field changes no standard document key — qualifications stays unwritten", () => {
      const baseFields = { remote: "full", applicantLocation: { type: "anywhere" } };
      const baseline = toSchemaOrgJobPosting(withFields(baseFields));
      const document = toSchemaOrgJobPosting(
        withFields({ ...baseFields, languageRequirements: requirements }),
      );
      const { additionalProperty: _grownExtras, ...grownStandard } = document;
      const { additionalProperty: _baseExtras, ...baselineStandard } = baseline;
      expect(grownStandard).toEqual(baselineStandard);
      expect(Object.keys(document)).not.toContain("qualifications");
      expect(Object.keys(baseline)).not.toContain("qualifications");
    });
  });

  describe("application requirements projection", () => {
    const withFields = (fields: object) => jobPostingSchema.parse({ ...posting, ...fields });

    describe("experienceRequirement", () => {
      it("a present value sets the standard body with monthsOfExperience = minYears * 12 (0 included)", () => {
        for (const [minYears, months] of [
          [0, 0],
          [3, 36],
          [50, 600],
        ]) {
          const document = toSchemaOrgJobPosting(
            withFields({ experienceRequirement: { minYears } }),
          );
          expect(document.experienceRequirements, String(minYears)).toEqual({
            "@type": "OccupationalExperienceRequirements",
            monthsOfExperience: months,
          });
        }
      });

      it("detail never enters the standard body (exact-shape assertion)", () => {
        const document = toSchemaOrgJobPosting(
          withFields({
            experienceRequirement: { minYears: 5, detail: "Management experience welcome" },
          }),
        );
        expect(document.experienceRequirements).toEqual({
          "@type": "OccupationalExperienceRequirements",
          monthsOfExperience: 60,
        });
      });
    });

    describe("educationRequirement", () => {
      /** Google's exact credentialCategory tokens per canonical level (fixed table). */
      const expectedTokens: Record<string, SchemaOrgCredentialCategory> = {
        high_school: "high school",
        associate: "associate degree",
        bachelor: "bachelor degree",
        master: "postgraduate degree",
        doctorate: "postgraduate degree",
      };

      it("each token-mappable minLevel maps to Google's exact credentialCategory (loop over the ladder)", () => {
        for (const minLevel of EDUCATION_LEVELS) {
          if (minLevel === "none") continue;
          const document = toSchemaOrgJobPosting(
            withFields({ educationRequirement: { minLevel } }),
          );
          expect(document.educationRequirements, minLevel).toEqual({
            "@type": "EducationalOccupationalCredential",
            credentialCategory: expectedTokens[minLevel],
          });
        }
      });

      it("minLevel none omits the standard education field but remains in the extension", () => {
        const educationRequirement = { minLevel: "none", detail: "No degree required" };
        const document = toSchemaOrgJobPosting(withFields({ educationRequirement }));
        expect(Object.keys(document)).not.toContain("educationRequirements");
        expect(
          document.additionalProperty.filter(
            (p) => p.propertyID === EDUCATION_REQUIREMENT_PROPERTY_ID,
          ),
        ).toEqual([
          {
            "@type": "PropertyValue",
            propertyID: EDUCATION_REQUIREMENT_PROPERTY_ID,
            value: JSON.stringify(educationRequirement),
          },
        ]);
      });
    });

    describe("certificationRequirements", () => {
      const requirements = [
        { name: "IT Fundamentals", issuer: "IPA", url: "https://www.ipa.go.jp/shiken/" },
        { name: "AWS SAA", detail: "Available after joining" },
      ];

      it("the field changes no standard document key — qualifications stays unwritten", () => {
        const baseFields = { remote: "full", applicantLocation: { type: "anywhere" } };
        const baseline = toSchemaOrgJobPosting(withFields(baseFields));
        const document = toSchemaOrgJobPosting(
          withFields({ ...baseFields, certificationRequirements: requirements }),
        );
        const { additionalProperty: _grownExtras, ...grownStandard } = document;
        const { additionalProperty: _baseExtras, ...baselineStandard } = baseline;
        expect(grownStandard).toEqual(baselineStandard);
        expect(Object.keys(document)).not.toContain("qualifications");
        expect(Object.keys(baseline)).not.toContain("qualifications");
      });
    });
  });

  describe("projection context", () => {
    const publishedAt = new Date("2026-07-01T09:00:00.000Z");
    const validThrough = new Date("2027-01-01T00:00:00.000Z");

    it("a full context emits ISO 8601 datePosted/validThrough and directApply verbatim (false preserved)", () => {
      const document = toSchemaOrgJobPosting(posting, {
        publishedAt,
        validThrough,
        directApply: false,
      });
      expect(document.datePosted).toBe("2026-07-01T09:00:00.000Z");
      expect(document.validThrough).toBe("2027-01-01T00:00:00.000Z");
      expect(document.directApply).toBe(false);
    });

    it("a single-argument call emits none of the context keys (backward compatible)", () => {
      // The exact-shape fixture at the top of this file pins the full
      // context-less output; this pins that no context key joins it.
      const keys = Object.keys(toSchemaOrgJobPosting(posting));
      expect(keys).not.toContain("datePosted");
      expect(keys).not.toContain("validThrough");
      expect(keys).not.toContain("directApply");
    });

    it("an empty context {} behaves identically to no context", () => {
      expect(toSchemaOrgJobPosting(posting, {})).toEqual(toSchemaOrgJobPosting(posting));
    });
  });
});

// ---------------------------------------------------------------------------
// Export property (fast-check, ADR-0045)
// ---------------------------------------------------------------------------

const trimmedString = fc
  .string({ minLength: 1, maxLength: 30 })
  .map((s) => (s.trim().length > 0 ? s.trim() : "x"));

const hhMm = fc
  .tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
  .map(([h, m]) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);

const salaryBounds = fc
  .tuple(fc.nat({ max: 50_000_000 }), fc.nat({ max: 50_000_000 }))
  .map(([a, b]) => (a <= b ? { min: a, max: b } : { min: b, max: a }));

const laborConditions = fc.record(
  {
    placeOfWork: trimmedString,
    placeOfWorkChangeScope: trimmedString,
    workScopeChange: trimmedString,
    contractPeriod: fc.record(
      {
        type: fc.constantFrom("indefinite", "fixed_term"),
        endDate: fc.constantFrom("2027", "2027-03", "2027-03-31"),
        renewalCriteria: trimmedString,
      },
      { requiredKeys: ["type"] },
    ),
    probation: fc.record(
      { exists: fc.boolean(), detail: trimmedString },
      { requiredKeys: ["exists"] },
    ),
    workingHours: fc.record(
      {
        start: hhMm,
        end: hhMm,
        breakMinutes: fc.nat({ max: 180 }),
        overtime: fc.boolean(),
        holidays: trimmedString,
      },
      { requiredKeys: ["start", "end", "overtime"] },
    ),
    socialInsurance: fc.uniqueArray(
      fc.constantFrom(
        "health_insurance",
        "employees_pension",
        "employment_insurance",
        "workers_compensation",
      ),
      { maxLength: 4 },
    ),
    smokingPolicy: fc.record(
      {
        measures: fc.constantFrom(
          "no_smoking_indoors",
          "designated_smoking_area",
          "smoking_allowed",
          "other",
        ),
        note: trimmedString,
      },
      { requiredKeys: ["measures"] },
    ),
  },
  { requiredKeys: [] },
);

const rawPosting = fc.record(
  {
    schemaVersion: fc.constantFrom("3.0.0", "3.1.0", "3.2.3", "3.10.0"),
    title: trimmedString,
    description: trimmedString,
    employmentType: fc.constantFrom("FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"),
    hiringOrganization: fc.record(
      {
        name: trimmedString,
        sameAs: fc.constant("https://matchwire.dev"),
        address: fc.constant("10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo"),
      },
      { requiredKeys: ["name"] },
    ),
    jobLocation: fc.constantFrom("JP-13", "JP-01", "JP-27", "US-CA", "DE-BE"),
    remote: fc.constantFrom("none", "hybrid", "full"),
    applicantLocation: fc.oneof(
      fc.constant({ type: "anywhere" }),
      fc
        .uniqueArray(fc.constantFrom("JP", "US", "DE", "GB", "SG"), {
          minLength: 1,
          maxLength: 5,
        })
        .map((countries) => ({ type: "countries", countries })),
    ),
    baseSalary: fc
      .tuple(salaryBounds, fc.constantFrom("YEAR", "MONTH", "HOUR"))
      .map(([bounds, unit]) => ({ ...bounds, currency: "JPY", unit })),
    skills: fc.array(fc.string({ maxLength: 15 }), { maxLength: 3 }),
    laborConditions,
    visaSponsorship: fc.record(
      { available: fc.boolean(), detail: trimmedString },
      { requiredKeys: ["available"] },
    ),
    relocationSupport: fc.record(
      { available: fc.boolean(), detail: trimmedString },
      { requiredKeys: ["available"] },
    ),
    languageRequirements: fc.uniqueArray(
      fc.record(
        {
          language: fc.constantFrom("ja", "en", "de", "fr", "zh"),
          level: fc.constantFrom(...LANGUAGE_LEVELS),
          detail: trimmedString,
        },
        { requiredKeys: ["language", "level"] },
      ),
      { minLength: 1, maxLength: 5, selector: (entry) => entry.language },
    ),
    experienceRequirement: fc.record(
      { minYears: fc.nat({ max: 50 }), detail: trimmedString },
      { requiredKeys: ["minYears"] },
    ),
    educationRequirement: fc.record(
      { minLevel: fc.constantFrom(...EDUCATION_LEVELS), detail: trimmedString },
      { requiredKeys: ["minLevel"] },
    ),
    certificationRequirements: fc.uniqueArray(
      fc.record(
        {
          name: trimmedString,
          issuer: trimmedString,
          url: fc.constant("https://example.com/certification"),
          detail: trimmedString,
        },
        { requiredKeys: ["name"] },
      ),
      { minLength: 1, maxLength: 4, selector: (entry) => entry.name },
    ),
    skillRequirements: fc.uniqueArray(
      fc.record(
        {
          name: trimmedString,
          necessity: fc.constantFrom(...SKILL_NECESSITIES),
          minProficiency: fc.record({
            scale: fc.constant("mw7"),
            level: fc.integer({ min: 1, max: 7 }),
          }),
          detail: trimmedString,
        },
        { requiredKeys: ["name", "necessity"] },
      ),
      { minLength: 1, maxLength: 4, selector: (entry) => entry.name },
    ),
  },
  { requiredKeys: ["schemaVersion", "title", "description", "hiringOrganization"] },
);

/** Arbitrary VALID canonical postings (parse also fills salary defaults). */
const canonicalPosting = rawPosting.map((raw) => jobPostingSchema.parse(raw));

/** Arbitrary surface-owned projection contexts with any subset present. */
const projectionContext = fc.record(
  {
    publishedAt: fc.date({ noInvalidDate: true }),
    validThrough: fc.date({ noInvalidDate: true }),
    directApply: fc.boolean(),
  },
  { requiredKeys: [] },
);

describe("export property", () => {
  it("every standard field round-trips value-equal from the emitted document", () => {
    fc.assert(
      fc.property(canonicalPosting, (source) => {
        const document = toSchemaOrgJobPosting(source);
        expect(document.title).toBe(source.title);
        expect(document.description).toBe(source.description);
        expect(document.employmentType).toBe(source.employmentType);
        expect(document.hiringOrganization.name).toBe(source.hiringOrganization.name);
        expect(document.hiringOrganization.sameAs).toBe(source.hiringOrganization.sameAs);
        expect(document.hiringOrganization.address).toBe(source.hiringOrganization.address);
        expect(document.jobLocation?.address.addressRegion).toBe(source.jobLocation);
        if (source.jobLocation !== undefined) {
          expect(document.jobLocation?.address.addressCountry).toBe(source.jobLocation.slice(0, 2));
        }
        expect(document.baseSalary?.currency).toBe(source.baseSalary?.currency);
        expect(document.baseSalary?.value.minValue).toBe(source.baseSalary?.min);
        expect(document.baseSalary?.value.maxValue).toBe(source.baseSalary?.max);
        expect(document.baseSalary?.value.unitText).toBe(source.baseSalary?.unit);
        expect(document.skills).toEqual(source.skills);
      }),
    );
  });

  it("projects remote and applicantLocation losslessly", () => {
    fc.assert(
      fc.property(canonicalPosting, (source) => {
        const document = toSchemaOrgJobPosting(source);
        expect("jobLocationType" in document).toBe(source.remote === "full");
        // The lossless additionalProperty carry equals the source enum.
        const remoteProperty = document.additionalProperty.find(
          (property) => property.propertyID === REMOTE_PROPERTY_ID,
        );
        expect(remoteProperty?.value).toBe(source.remote);
        // applicantLocationRequirements reconstructs the canonical value.
        const requirements = document.applicantLocationRequirements;
        const reconstructed =
          requirements === undefined
            ? undefined
            : requirements.length === 1 && requirements[0]?.name === "Anywhere"
              ? { type: "anywhere" }
              : { type: "countries", countries: requirements.map((country) => country.name) };
        expect(reconstructed).toEqual(source.applicantLocation);
      }),
    );
  });

  it("emits visaSponsorship and relocationSupport iff present and round-trips them through JSON", () => {
    fc.assert(
      fc.property(canonicalPosting, (source) => {
        const properties = toSchemaOrgJobPosting(source).additionalProperty;
        for (const { field, propertyID } of [
          { field: "visaSponsorship", propertyID: VISA_SPONSORSHIP_PROPERTY_ID },
          { field: "relocationSupport", propertyID: RELOCATION_SUPPORT_PROPERTY_ID },
        ] as const) {
          const matches = properties.filter((property) => property.propertyID === propertyID);
          if (source[field] === undefined) {
            expect(matches).toEqual([]);
          } else {
            expect(matches).toHaveLength(1);
            expect(JSON.parse(matches[0]?.value ?? "")).toEqual(source[field]);
          }
        }
      }),
    );
  });

  it("emits languageRequirements iff present and reconstructs array order through JSON", () => {
    fc.assert(
      fc.property(canonicalPosting, (source) => {
        const matches = toSchemaOrgJobPosting(source).additionalProperty.filter(
          (property) => property.propertyID === LANGUAGE_REQUIREMENTS_PROPERTY_ID,
        );
        if (source.languageRequirements === undefined) {
          expect(matches).toEqual([]);
        } else {
          expect(matches).toHaveLength(1);
          // toEqual on arrays is order-sensitive: value-equal AND order-preserving.
          expect(JSON.parse(matches[0]?.value ?? "")).toEqual(source.languageRequirements);
        }
      }),
    );
  });

  it("round-trips application-requirement carries and tracks standard-key emission conditions", () => {
    fc.assert(
      fc.property(canonicalPosting, (source) => {
        const document = toSchemaOrgJobPosting(source);
        // Each carry entry exists iff its canonical field does, and
        // JSON.parse reconstructs the canonical value deep-equal
        // (toEqual on the certifications array is order-sensitive).
        for (const { field, propertyID } of [
          { field: "experienceRequirement", propertyID: EXPERIENCE_REQUIREMENT_PROPERTY_ID },
          { field: "educationRequirement", propertyID: EDUCATION_REQUIREMENT_PROPERTY_ID },
          {
            field: "certificationRequirements",
            propertyID: CERTIFICATION_REQUIREMENTS_PROPERTY_ID,
          },
        ] as const) {
          const matches = document.additionalProperty.filter(
            (property) => property.propertyID === propertyID,
          );
          if (source[field] === undefined) {
            expect(matches).toEqual([]);
          } else {
            expect(matches).toHaveLength(1);
            expect(JSON.parse(matches[0]?.value ?? "")).toEqual(source[field]);
          }
        }
        // Standard experienceRequirements: present iff the canonical field
        // is, with monthsOfExperience = minYears * 12 exactly.
        expect("experienceRequirements" in document).toBe(
          source.experienceRequirement !== undefined,
        );
        if (source.experienceRequirement !== undefined) {
          expect(document.experienceRequirements?.monthsOfExperience).toBe(
            source.experienceRequirement.minYears * 12,
          );
        }
        // Standard educationRequirements: present iff the canonical field is
        // present AND token-mappable ("none" has no Google token).
        expect("educationRequirements" in document).toBe(
          source.educationRequirement !== undefined &&
            source.educationRequirement.minLevel !== "none",
        );
      }),
    );
  });

  it("round-trips skillRequirements in order iff present and leaves document.skills unchanged", () => {
    fc.assert(
      fc.property(canonicalPosting, (source) => {
        const document = toSchemaOrgJobPosting(source);
        const matches = document.additionalProperty.filter(
          (property) => property.propertyID === SKILL_REQUIREMENTS_PROPERTY_ID,
        );
        if (source.skillRequirements === undefined) {
          expect(matches).toEqual([]);
        } else {
          expect(matches).toHaveLength(1);
          // toEqual on arrays is order-sensitive: value-equal AND order-preserving.
          expect(JSON.parse(matches[0]?.value ?? "")).toEqual(source.skillRequirements);
        }
        // The existing `skills` emission (and every other standard key) is
        // untouched by the field: projecting without it yields a
        // byte-identical standard document.
        const { skillRequirements: _dropped, ...withoutField } = source;
        const baseline = toSchemaOrgJobPosting(withoutField as JobPosting);
        expect(JSON.stringify(document.skills)).toBe(JSON.stringify(baseline.skills));
        const { additionalProperty: _grownExtras, ...grownStandard } = document;
        const { additionalProperty: _baseExtras, ...baselineStandard } = baseline;
        expect(JSON.stringify(grownStandard)).toBe(JSON.stringify(baselineStandard));
      }),
    );
  });

  it("round-trips context fields without disturbing the context-less projection", () => {
    fc.assert(
      fc.property(canonicalPosting, projectionContext, (source, context) => {
        const document = toSchemaOrgJobPosting(source, context);
        // Each date key exists iff supplied and round-trips to the same instant.
        expect("datePosted" in document).toBe(context.publishedAt !== undefined);
        if (context.publishedAt !== undefined) {
          expect(new Date(document.datePosted ?? "").getTime()).toBe(context.publishedAt.getTime());
        }
        expect("validThrough" in document).toBe(context.validThrough !== undefined);
        if (context.validThrough !== undefined) {
          expect(new Date(document.validThrough ?? "").getTime()).toBe(
            context.validThrough.getTime(),
          );
        }
        // directApply exists iff supplied and round-trips value-equal (false too).
        expect("directApply" in document).toBe(context.directApply !== undefined);
        expect(document.directApply).toBe(context.directApply);
        // Every previously projected field plus additionalProperty is unaffected.
        const {
          datePosted: _posted,
          validThrough: _through,
          directApply: _direct,
          ...standard
        } = document;
        expect(standard).toEqual(toSchemaOrgJobPosting(source));
      }),
    );
  });

  it("JSON.parse of the laborConditions property equals the source group", () => {
    fc.assert(
      fc.property(canonicalPosting, (source) => {
        const properties = toSchemaOrgJobPosting(source).additionalProperty;
        const conditions = properties.find(
          (property) => property.propertyID === LABOR_CONDITIONS_PROPERTY_ID,
        );
        if (source.laborConditions === undefined) {
          expect(conditions).toBeUndefined();
        } else {
          expect(conditions).toBeDefined();
          expect(JSON.parse(conditions?.value ?? "")).toEqual(source.laborConditions);
        }
        const version = properties.find(
          (property) => property.propertyID === SCHEMA_VERSION_PROPERTY_ID,
        );
        expect(version?.value).toBe(source.schemaVersion);
      }),
    );
  });
});

describe("contact → applicationContact (v1.13.0)", () => {
  it("a present contact projects to the standard ContactPoint — telephone / email / name(note); absent channels omit keys", () => {
    const full = jobPostingSchema.parse({
      ...posting,
      contact: {
        phone: "03-1234-5678",
        email: "hr@example.com",
        note: "Direct recruiting contact",
      },
    });
    expect(toSchemaOrgJobPosting(full).applicationContact).toEqual({
      "@type": "ContactPoint",
      telephone: "03-1234-5678",
      email: "hr@example.com",
      name: "Direct recruiting contact",
    });
    const phoneOnly = jobPostingSchema.parse({ ...posting, contact: { phone: "03-1234-5678" } });
    expect(toSchemaOrgJobPosting(phoneOnly).applicationContact).toEqual({
      "@type": "ContactPoint",
      telephone: "03-1234-5678",
    });
  });

  it("an absent contact emits no applicationContact key, and additionalProperty is identical either way — no new URI", () => {
    const base = toSchemaOrgJobPosting(posting);
    expect("applicationContact" in base).toBe(false);
    const grown = toSchemaOrgJobPosting(
      jobPostingSchema.parse({ ...posting, contact: { email: "hr@example.com" } }),
    );
    expect(grown.additionalProperty).toEqual(base.additionalProperty);
    const { applicationContact: _contact, ...grownRest } = grown;
    expect(grownRest).toEqual(base);
  });
});

describe("hiringOrganization.address → Organization.address (v1.14.0)", () => {
  const address = "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo";

  it("a present address projects as the Text value of Organization.address; every other output is identical to the address-less fixture", () => {
    const base = toSchemaOrgJobPosting(posting);
    const grown = toSchemaOrgJobPosting(
      jobPostingSchema.parse({
        ...posting,
        hiringOrganization: { ...posting.hiringOrganization, address },
      }),
    );
    expect(grown.hiringOrganization).toEqual({
      "@type": "Organization",
      name: "matchwire",
      sameAs: "https://matchwire.dev",
      address,
    });
    const { hiringOrganization: _grownOrganization, ...grownRest } = grown;
    const { hiringOrganization: _baseOrganization, ...baseRest } = base;
    expect(grownRest).toEqual(baseRest);
    expect(grown.additionalProperty).toEqual(base.additionalProperty);
  });

  it("an absent address emits no address key", () => {
    expect("address" in toSchemaOrgJobPosting(posting).hiringOrganization).toBe(false);
  });
});

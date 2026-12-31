import { describe, expect, it } from "vitest";
import { candidateProfileSchema } from "./candidate";
import { jpExtensionFields, MATCHWIRE_PROPERTY_URI_BASE } from "./extension-namespace";
import {
  CANDIDATE_PROFILE_SCHEMA_ID,
  JOB_POSTING_SCHEMA_ID,
  MATCHWIRE_SCHEMA_URI_BASE,
} from "./version";

/** Fields of the canonical profile that standard JSON Resume carries. */
const STANDARD_FIELDS = [
  "schemaVersion",
  "basics",
  "work",
  "education",
  "skills",
  "certificates",
  "awards",
  "publications",
  "projects",
  "volunteer",
  "interests",
];

describe("locked extension namespace", () => {
  it("uses the matchwire.dev URI namespace", () => {
    expect(MATCHWIRE_SCHEMA_URI_BASE).toBe("https://matchwire.dev/schema");
    expect(MATCHWIRE_PROPERTY_URI_BASE).toBe("https://matchwire.dev/schema/property");
    expect(CANDIDATE_PROFILE_SCHEMA_ID).toBe("https://matchwire.dev/schema/candidate-profile/4");
    expect(JOB_POSTING_SCHEMA_ID).toBe("https://matchwire.dev/schema/job-posting/3");
  });

  it("maps every JP first-class field of the schema shape — no more, no less", () => {
    const jpFieldsFromShape = Object.keys(candidateProfileSchema.shape)
      .filter((key) => !STANDARD_FIELDS.includes(key))
      .sort();
    expect(Object.keys(jpExtensionFields).sort()).toEqual(jpFieldsFromShape);
    expect(jpFieldsFromShape).toEqual([
      "availability",
      "currentSalary",
      "desiredEmploymentTypes",
      "desiredLocations",
      "desiredOccupations",
      "desiredOfficeFrequency",
      "desiredSalaries",
      "languages",
      "mobility",
      "openToWork",
      "sideJobDesire",
    ]);
  });

  it("locks each field to an x_matchwire key and a propertyID URI under the namespace", () => {
    for (const [field, mapping] of Object.entries(jpExtensionFields)) {
      expect(mapping.xMatchwireKey).toBe(field);
      expect(mapping.propertyId).toBe(`${MATCHWIRE_PROPERTY_URI_BASE}/${field}`);
      expect(mapping.propertyId.startsWith("https://matchwire.dev/schema/property/")).toBe(true);
    }
  });
});

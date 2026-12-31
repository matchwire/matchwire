import { assessCandidateAgainstPosting } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { posting, profile, sqlAdmitsByTable } from "./testing/posting-candidate-alignment-table";

/** The table's per-polarity rows through the display fold; the SQL walk is the integration lane's. */

/** The integration fixture posting: it declares every axis but employment. */
const fourAxis = posting({
  occupations: [
    { id: "00000000-0000-4000-8000-0000000e0002", name: "Engineer" },
    { id: "00000000-0000-4000-8000-0000000f0002", name: "Generalist" },
  ],
  jobLocation: "JP-13",
  remote: "hybrid",
  baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 9_000_000 },
});

describe("posting-to-facet SQL results equal the TypeScript matrix per axis, polarity and declaration", () => {
  it("missing declarations follow the matrix by excluding strict axes and passing lenient ones", () => {
    // The bare profile declares nothing. The posting states every axis but
    // employment. The display reports undeclared on every axis while the
    // predicate splits by polarity — the exact divergence the table pins.
    const bare = profile("Mapping table bare profile");
    const assessment = assessCandidateAgainstPosting(bare, fourAxis);
    expect(assessment).toEqual({
      occupation: "not_declared",
      location: "not_declared",
      salary: "not_declared",
      workstyle: "not_declared",
      // Reversed roles: the posting leaves employmentType undeclared, and
      // it sits on the facet-absent side — never an exclusion.
      employment: "not_declared",
    });
    expect(sqlAdmitsByTable(assessment)).toBe(false);

    // Salary/workstyle-only posting: the same undeclared profile stays
    // admitted (both unknown axes are lenient in the predicate).
    const lenientOnly = posting({
      officeFrequency: { min: "office_3_4_days", max: "office_daily" },
      baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 9_000_000 },
    });
    const lenientAssessment = assessCandidateAgainstPosting(bare, lenientOnly);
    expect(lenientAssessment).toEqual({
      occupation: "no_condition",
      location: "no_condition",
      salary: "not_declared",
      workstyle: "not_declared",
      employment: "not_declared",
    });
    expect(sqlAdmitsByTable(lenientAssessment)).toBe(true);

    // Employment-only posting: the candidate's silence means no condition (the
    // candidate holds this condition, so it cannot be undeclared), and the
    // lenient predicate admits it. An explicit nonmember falls outside and fails.
    const employmentOnly = posting({ employmentType: "FULL_TIME" });
    const employmentAssessment = assessCandidateAgainstPosting(bare, employmentOnly);
    expect(employmentAssessment).toEqual({
      occupation: "no_condition",
      location: "no_condition",
      salary: "no_condition",
      workstyle: "no_condition",
      employment: "no_condition",
    });
    expect(sqlAdmitsByTable(employmentAssessment)).toBe(true);
    const contractorOnly = profile("Mapping table contract only", {
      desiredEmploymentTypes: ["CONTRACTOR"],
    });
    const outsideAssessment = assessCandidateAgainstPosting(contractorOnly, employmentOnly);
    expect(outsideAssessment.employment).toBe("outside");
    expect(sqlAdmitsByTable(outsideAssessment)).toBe(false);
  });
});

import {
  addCandidateRefusal,
  closeDb,
  grantConsent,
  revokeCandidateRefusal,
  jobs,
  marketSnapshotForJobs,
  organizations,
  orgMemberships,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  anonymousHandleOf,
  type CandidateProfile,
  candidateProfileSchema,
  candidateSearchFacetsForPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  countDiscoveryCandidates,
  loadCandidateRoom,
  loadStaffPersonIds,
} from "./candidates.server";

/**
 * With a real database (ADR-0056), the surviving candidate reads hold their
 * contracts: the fit-count aggregate applies the same facet translation and
 * viewer exclusions the engine reads apply, and the staff-marker lookup is
 * one bounded read over given ids.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
  // Point the web tier's getDb() at the cloned test database.
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

/** Minimal viewer person (also a browse card — every organization person is). */
async function seedViewer() {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "Recruiter",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Recruiter" } },
      })
      .returning(),
  );
}

/** A parseable candidate resume with facet-relevant fields. */
function facetResume(
  name: string,
  fields: {
    skills?: string[];
    openToWork?: boolean;
    mobility?: string;
    desiredLocations?: string[];
    desiredOccupations?: Array<{ id: string; name: string }>;
    desiredOfficeFrequency?: { min: string; max: string };
    desiredSalaries?: Array<{ currency: string; min: number; max?: number }>;
    desiredEmploymentTypes?: string[];
  } = {},
): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    ...(fields.skills !== undefined && {
      skills: fields.skills.map((skill) => ({ name: skill, provenance: "provided" })),
    }),
    ...(fields.openToWork !== undefined && { openToWork: fields.openToWork }),
    ...(fields.mobility !== undefined && { mobility: fields.mobility }),
    ...(fields.desiredLocations !== undefined && { desiredLocations: fields.desiredLocations }),
    ...(fields.desiredOccupations !== undefined && {
      desiredOccupations: fields.desiredOccupations,
    }),
    ...(fields.desiredOfficeFrequency !== undefined && {
      desiredOfficeFrequency: fields.desiredOfficeFrequency,
    }),
    ...(fields.desiredSalaries !== undefined && {
      desiredSalaries: fields.desiredSalaries.map((row) => ({ ...row, unit: "YEAR" })),
    }),
    ...(fields.desiredEmploymentTypes !== undefined && {
      desiredEmploymentTypes: fields.desiredEmploymentTypes,
    }),
  });
}

describe("loadCandidateRoom identity block", () => {
  it("the view carries avatarUrl, null while storage is off — the display-raster presign is the only source (ADR-0158)", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Taro Candidate", resume: facetResume("Taro Candidate") })
        .returning(),
    );
    // The avatar seat exists only on the identified arm (ADR-0200): the
    // fixture opens it with the person's own full grant.
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: context().organizationId,
      level: "full",
    });
    const room = await loadCandidateRoom(context(), person.id, "ja");
    expect(room?.view.kind).toBe("identified");
    // This lane runs storage-unconfigured: the seat exists and answers null
    // (initials chip) — never a URL derived from `avatar_ref`.
    expect(room?.view.kind === "identified" ? room.view.avatarUrl : undefined).toBeNull();
  });

  it("without a full grant the room renders the anonymous arm: no name, no avatar seat, a stable handle (ADR-0200)", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Hana Anonymous", resume: facetResume("Hana Anonymous") })
        .returning(),
    );
    const room = await loadCandidateRoom(context(), person.id, "ja");
    expect(room?.view.kind).toBe("anonymous");
    if (room?.view.kind === "anonymous") {
      expect(room.view.handle).toBe(anonymousHandleOf(person.id));
    }
    // The serialized view carries no basics-derived value anywhere.
    expect(JSON.stringify(room?.view)).not.toContain("Hana Anonymous");
  });

  it("extra sections remain outside the employer-facing view", async () => {
    const resume = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Candidate" },
      publications: [{ name: "Publication", summary: "Hidden summary" }],
      projects: [{ name: "project", description: "Hidden description" }],
      volunteer: [{ organization: "NPO", summary: "Hidden summary" }],
    });
    const person = first(
      await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
    );
    const room = await loadCandidateRoom(context(), person.id, "ja");
    expect(room).not.toBeNull();
    expect(room?.view).not.toHaveProperty("publications");
    expect(room?.view).not.toHaveProperty("projects");
    expect(room?.view).not.toHaveProperty("volunteer");
  });
});

describe("loadCandidateRoom employment preferences while openToWork (EE18)", () => {
  const openResume = (desiredEmploymentTypes?: readonly string[]) =>
    candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Candidate" },
      mobility: "actively_looking",
      openToWork: true,
      ...(desiredEmploymentTypes !== undefined && { desiredEmploymentTypes }),
    });

  async function seedWith(desiredEmploymentTypes?: readonly string[]) {
    return first(
      await t.db
        .insert(persons)
        .values({ name: "Taro Candidate", resume: openResume(desiredEmploymentTypes) })
        .returning(),
    );
  }

  it("preserves the stated order of preferences while openToWork", async () => {
    const person = await seedWith(["TEMPORARY", "FULL_TIME"]);
    const room = await loadCandidateRoom(context(), person.id, "ja");
    expect(room?.view.preferences?.desiredEmploymentTypes).toEqual(["TEMPORARY", "FULL_TIME"]);
  });

  it("omits absent keys to prevent empty rows since empty arrays are no longer stored", async () => {
    const absent = await seedWith();
    const absentRoom = await loadCandidateRoom(context(), absent.id, "ja");
    expect(absentRoom?.view.preferences).not.toHaveProperty("desiredEmploymentTypes");
  });

  it("omits all preferences outside openToWork even when values exist (EE18)", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Candidate",
          resume: candidateProfileSchema.parse({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Taro Candidate" },
            mobility: "not_looking",
            desiredEmploymentTypes: ["FULL_TIME"],
          }),
        })
        .returning(),
    );
    const room = await loadCandidateRoom(context(), person.id, "ja");
    expect(room?.view.preferences).toBeUndefined();
    expect(room?.view.intent).toBeUndefined();
  });

  it("hides intent and preferences from blocked organizations as if unavailable and restores both on unblock", async () => {
    const person = await seedWith(["FULL_TIME"]);
    const baseline = await loadCandidateRoom(context(), person.id, "ja");
    expect(baseline?.view.intent?.mobility).toBe("actively_looking");
    expect(baseline?.view.preferences?.desiredEmploymentTypes).toEqual(["FULL_TIME"]);

    const refusal = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });
    const denied = await loadCandidateRoom(context(), person.id, "ja");
    // A person hidden in the list stays hidden in details. Both intent and its
    // dependent preferences omit their keys just as when openToWork is off.
    expect(denied?.view.intent).toBeUndefined();
    expect(denied?.view.preferences).toBeUndefined();
    expect(denied?.view && Object.keys(denied.view).sort()).toEqual(
      baseline?.view &&
        Object.keys(baseline.view)
          .filter((key) => key !== "intent" && key !== "preferences")
          .sort(),
    );

    await revokeCandidateRefusal(t.db, {
      personId: person.id,
      refusalId: refusal.id,
    });
    expect(await loadCandidateRoom(context(), person.id, "ja")).toEqual(baseline);
  });
});

describe("loadCandidateRoom after removal of organization field settings", () => {
  const projectableResume = () =>
    candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Candidate" },
      work: [{ name: "ACME Ltd.", position: "SRE", provenance: "provided" }],
      skills: [{ name: "TypeScript", provenance: "provided" }],
      mobility: "actively_looking",
      openToWork: true,
      desiredLocations: ["JP-13"],
      desiredEmploymentTypes: ["FULL_TIME"],
    });

  it("builds every section from one document under full access with only the consent projection remaining (ADR-0200)", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Taro Candidate", resume: projectableResume() })
        .returning(),
    );
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: context().organizationId,
      level: "full",
    });

    const room = await loadCandidateRoom(context(), person.id, "ja");
    // The document is intent-stripped even at full (ADR-0117): intent
    // reaches the view only through the gated seat below.
    const { mobility: _m, openToWork: _o, ...stripped } = projectableResume();
    expect(room?.profile).toEqual(stripped);
    expect(room?.view.skills).toEqual(projectableResume().skills);
    expect(room?.view.intent?.mobility).toBe("actively_looking");
  });
});

describe("count exclusions and the staff-badge lookup", () => {
  async function seedNamed(name: string, overrides: Record<string, unknown> = {}) {
    return first(
      await t.db
        .insert(persons)
        .values({
          name,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name }, ...overrides },
        })
        .returning(),
    );
  }

  it("no self, no closed org member: the open member (staff-badged) and the plain candidate count; the lookup marks only the member", async () => {
    const viewer = await seedViewer();
    const closedAdmin = await seedNamed("Closed Admin");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: closedAdmin.id, role: "admin" });
    const openRecruiter = await seedNamed("Visible Recruiter", { openToWork: true });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: openRecruiter.id, role: "member" });
    const candidate = await seedNamed("Regular Candidate");

    // The aggregate applies the shared exclusions: not the viewer, not a
    // closed org member — so the open member and the plain candidate count.
    expect(await countDiscoveryCandidates({}, viewer.id)).toBe(2);
    // One bounded lookup marks the legitimately visible member.
    expect(await loadStaffPersonIds(context(), [openRecruiter.id, candidate.id])).toEqual([
      openRecruiter.id,
    ]);
  });
});

describe("matches the ?job= anchor count to market fit through the shared mapping", () => {
  it("countCandidateProfiles over candidateSearchFacetsForPosting agrees numerically with marketSnapshotForJobs fit on a fixture without the asymmetric arms", async () => {
    // The posting states occupation + location + work style + employment type
    // and NO baseSalary, NO requiredSkills, NO applicantLocation.countries:
    // exactly the axes the facet mapping and the market statement share (the
    // salary and skills arms are the documented asymmetries, dodged by
    // construction, not merged — employment rides the SAME shipped builder on
    // both sides, so it belongs in the shared frame).
    const viewer = await seedViewer();
    const sre = { id: "00000000-0000-4000-8000-00000000b001", name: "SRE" };
    const posting = jobPostingSchema.parse({
      schemaVersion: JOB_POSTING_VERSION,
      title: "SRE",
      description: "SRE opening",
      hiringOrganization: { name: "matchwire" },
      occupations: [sre],
      jobLocation: "JP-13",
      officeFrequency: { min: "office_monthly", max: "office_3_4_days" },
      employmentType: "FULL_TIME",
    });
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: posting.title,
          posting,
          publishedAt: new Date(),
        })
        .returning(),
    );
    // In-frame: occupation matches, location matches (region), office
    // overlaps, employment absent/declared-matching (lenient).
    // Out-of-frame: wrong occupation / no occupation / disjoint office range /
    // declared non-intersecting employment types.
    await t.db.insert(persons).values(
      (
        [
          {
            desiredOccupations: [sre],
            desiredLocations: ["JP-13"],
            desiredOfficeFrequency: { min: "office_monthly", max: "office_daily" },
          },
          {
            desiredOccupations: [sre],
            desiredLocations: ["JP"],
            desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"],
          }, // country pref, office lenient, employment declared-matching
          { desiredOccupations: [sre], desiredLocations: ["JP-01"] }, // location out
          { desiredLocations: ["JP-13"] }, // no occupation → fail closed, out
          {
            desiredOccupations: [sre],
            desiredLocations: ["JP-13"],
            desiredOfficeFrequency: { min: "office_daily", max: "office_daily" },
          }, // office disjoint, out
          {
            desiredOccupations: [sre],
            desiredLocations: ["JP-13"],
            desiredEmploymentTypes: ["INTERN"],
          }, // employment declared, non-intersecting → out on BOTH sides
        ] as Array<Parameters<typeof facetResume>[1]>
      ).map((fields, i) => ({
        name: `Candidate ${i}`,
        resume: facetResume(`Candidate ${i}`, fields),
      })),
    );

    const facets = candidateSearchFacetsForPosting(posting);
    const anchorCount = await countDiscoveryCandidates(facets, viewer.id);
    const snapshot = await marketSnapshotForJobs(
      t.db,
      context(),
      { side: "staff", personId: null },
      [job.id],
    );
    expect(anchorCount).toBe(2);
    expect(snapshot.jobs[0]?.fit).toBe(anchorCount);
  });
});

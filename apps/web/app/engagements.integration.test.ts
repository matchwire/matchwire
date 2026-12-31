import { randomUUID } from "node:crypto";
import {
  closeDb,
  fileMaterialRequest,
  fulfillContactRequestByGrant,
  jobs,
  organizations,
  orgMemberships,
  persons,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { counterpartHoldsContacts } from "./engagements.server";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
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
});

describe("counterpartHoldsContacts", () => {
  it("false with no ledger row; true once the person's explicit request answer wrote one (grant_trigger=request)", async () => {
    const organizationId = first(
      await t.db.insert(organizations).values({ name: "Closed Page Ltd." }).returning(),
    ).id;
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Candidate",
          email: `taro-${randomUUID()}@example.com`,
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Taro Candidate" },
          } as CandidateProfile,
        })
        .returning(),
    );
    const staff = first(
      await t.db
        .insert(persons)
        .values({
          name: "Hana Staff",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Hana Staff" },
          } as CandidateProfile,
        })
        .returning(),
    );
    // The asker sits on the organization's roster — the seam refuses anyone
    // else (ADR-0185).
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: staff.id, role: "member" });
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding Engineer",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
            // biome-ignore lint/suspicious/noExplicitAny: partial posting fixture
          } as any,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await openCandidacyForTest(t.db, { personId: person.id, jobId });
    expect(await counterpartHoldsContacts({ personId: person.id, jobId })).toBe(false);

    // No reach fired the contact defaults (the pair only applied): the staff
    // hand's ask opens, and the person's explicit answer is the ledger's only row.
    const filed = await fileMaterialRequest(
      t.db,
      { organizationId },
      { jobId, personId: person.id, kind: "email" },
      staff.id,
    );
    expect(filed.request.status).toBe("open");
    await fulfillContactRequestByGrant(t.db, {
      requestId: filed.request.id,
      actorPersonId: person.id,
    });
    expect(await counterpartHoldsContacts({ personId: person.id, jobId })).toBe(true);
  });
});

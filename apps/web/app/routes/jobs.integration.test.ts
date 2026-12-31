import { randomUUID } from "node:crypto";
import {
  saveJobPeople,
  setJobAssigneeOnly,
  closeDb,
  createStaffInvitation,
  getDb,
  jobStaffAssignments,
  MATCH_ROUND_SURFACE,
  organizations,
  orgMemberships,
  persons,
  publishJobPosting,
  recordShownImpressions,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import { derivedFilledJob, PUBLISHABLE_POSTING } from "../testing/derived-filled-job";
import { loader } from "./jobs";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), the ledger derives filled from a converted
 * candidacy even when the stored seat remains open. After unpublish, the row
 * must report filled, ended publication, and the hire fact rather than open or
 * pre-publication. Rendering and pure derivation have separate coverage.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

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
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie and personId. */
async function staffSession(): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const person = first(await t.db.select().from(persons).where(eq(persons.email, email)));
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

type LedgerLoaderData = {
  tab: string;
  owner: string | null;
  facet: Array<{ value: string; name: string }>;
  counts: { open: number; draft: number; closed: number };
  totalCount: number;
  page: number;
  pageCount: number;
  summary: { total: number; from: number; to: number };
  rows: Array<{
    jobId: string;
    displayState: string;
    published: boolean;
    convertedCount: number;
    latestHireStartDate: string | null;
    owners: Array<{ name: string; avatarUrl: string | null }> | null;
    week: { considered: number | null; interested: number; replied: number } | null;
  }>;
};

async function runLoader(cookie: string, url = "http://localhost/jobs"): Promise<LedgerLoaderData> {
  const request = new Request(url, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, params: {}, context } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  return result as LedgerLoaderData;
}

function expectDefaultTabWithoutRows(open: LedgerLoaderData) {
  expect(open.tab).toBe("open");
  expect(open.rows).toEqual([]);
  expect(open.summary).toEqual({ total: 0, from: 1, to: 0 });
}

describe("ledger display states and tabs", () => {
  it("counts filled unpublished jobs under ended and drafts under drafts", async () => {
    const { cookie } = await staffSession();
    const jobId = await derivedFilledJob(organizationId, "2026-06-01");
    // A draft without a conversion remains the negative control.
    const { jobId: draftId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);

    const closed = await runLoader(cookie, "http://localhost/jobs?tab=closed");
    expect(closed.tab).toBe("closed");
    expect(closed.counts).toEqual({ open: 0, draft: 1, closed: 1 });
    expect(closed.totalCount).toBe(2);
    const row = closed.rows.find((candidate) => candidate.jobId === jobId);
    expect(row).toMatchObject({
      displayState: "filled",
      published: false,
      convertedCount: 1,
      latestHireStartDate: "2026-06-01",
    });

    const draft = await runLoader(cookie, "http://localhost/jobs?tab=draft");
    expect(draft.rows.map((candidate) => candidate.jobId)).toEqual([draftId]);
    expect(draft.rows[0]).toMatchObject({ displayState: "open", published: false });

    // The default tab is published; both rows sit elsewhere. An unknown ?tab
    // folds there too (old URLs keep working).
    const open = await runLoader(cookie);
    expectDefaultTabWithoutRows(open);
    const folded = await runLoader(cookie, "http://localhost/jobs?tab=unknown");
    expect(folded.tab).toBe("open");
  });
});

describe("this week's numbers", () => {
  it("counts the matches of each published row and leaves drafts without a week", async () => {
    const { cookie } = await staffSession();
    const jobIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      jobIds.push((await createPosting({ organizationId }, PUBLISHABLE_POSTING)).jobId);
    }
    const [matched, unmatched, draft] = jobIds as [string, string, string];
    for (const jobId of [matched, unmatched]) {
      await publishJobPosting(
        getDb(),
        { organizationId },
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1 },
      );
    }
    await recordShownImpressions(getDb(), null, {
      viewerToken: randomUUID(),
      itemKind: "job",
      surface: MATCH_ROUND_SURFACE,
      rankerVersion: "test-ranker",
      refs: [matched],
    });
    const open = await runLoader(cookie);
    expect(new Map(open.rows.map((row) => [row.jobId, row.week]))).toEqual(
      new Map([
        [matched, { considered: 1, interested: 0, replied: 0 }],
        [unmatched, { considered: null, interested: 0, replied: 0 }],
      ]),
    );
    const drafts = await runLoader(cookie, "http://localhost/jobs?tab=draft");
    expect(drafts.rows.map((row) => [row.jobId, row.week])).toEqual([[draft, null]]);
  });
});

describe("pagination", () => {
  it("splits 21 jobs into 20 and one with correct ranges and clamps overflow and invalid pages", async () => {
    const { cookie } = await staffSession();
    const jobIds: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      const { jobId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);
      jobIds.push(jobId);
    }

    // All 21 are drafts; the ledger orders (created_at DESC, id ASC).
    const page1 = await runLoader(cookie, "http://localhost/jobs?tab=draft");
    expect(page1.page).toBe(1);
    expect(page1.pageCount).toBe(2);
    expect(page1.rows).toHaveLength(20);
    expect(page1.summary).toEqual({ total: 21, from: 1, to: 20 });

    // The boundary: page 2 carries EXACTLY the 21st row — the oldest insert.
    const page2 = await runLoader(cookie, "http://localhost/jobs?tab=draft&page=2");
    expect(page2.rows.map((row) => row.jobId)).toEqual([jobIds[0]]);
    expect(page2.summary).toEqual({ total: 21, from: 21, to: 21 });
    // No overlap and no gap across the cut.
    expect(page1.rows.map((row) => row.jobId)).not.toContain(jobIds[0]);
    expect([...page1.rows, ...page2.rows].map((row) => row.jobId).sort()).toEqual(
      [...jobIds].sort(),
    );

    // Clamps: past the end lands on the last page, NaN on the first.
    const over = await runLoader(cookie, "http://localhost/jobs?tab=draft&page=99");
    expect(over.page).toBe(2);
    expect(over.rows.map((row) => row.jobId)).toEqual([jobIds[0]]);
    const nan = await runLoader(cookie, "http://localhost/jobs?tab=draft&page=abc");
    expect(nan.page).toBe(1);
    expect(nan.rows).toHaveLength(20);
  });
});

describe("owner filter and facet", () => {
  it("filters by viewer or personId, derives facets across rows and maps legacy mine to me", async () => {
    const { cookie, personId } = await staffSession();
    const { jobId: mineId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);
    const { jobId: othersId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);
    // Owner = the owner role; the second job belongs to someone else. Owners
    // are always seated members in production (saveJobPeople refuses
    // not_org_member), and the ledger read gates on membership (ADR-0149),
    // so the colleague's seat is part of the realistic seed.
    const other = first(
      await t.db
        .insert(persons)
        .values({
          name: "Another Recruiter",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Another Recruiter" },
          },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: other.id, role: "member" });
    await t.db.insert(jobStaffAssignments).values([
      { organizationId, jobId: mineId, personId, role: "owner" },
      { organizationId, jobId: othersId, personId: other.id, role: "owner" },
      // Owner means the owner role alone: an interviewer seat joins nothing.
      { organizationId, jobId: othersId, personId, role: "interviewer" },
    ]);

    // Both postings are drafts, so the rows live on the draft tab.
    const mine = await runLoader(cookie, "http://localhost/jobs?tab=draft&owner=me");
    expect(mine.owner).toBe("me");
    // §6-1 true counts under the CURRENT lens: only the owned draft remains.
    expect(mine.counts).toEqual({ open: 0, draft: 1, closed: 0 });
    expect(mine.rows.map((row) => row.jobId)).toEqual([mineId]);

    // A colleague's personId narrows to their rows.
    const theirs = await runLoader(cookie, `http://localhost/jobs?tab=draft&owner=${other.id}`);
    expect(theirs.owner).toBe(other.id);
    expect(theirs.rows.map((row) => row.jobId)).toEqual([othersId]);

    // The alias must cover the entire payload. A facet value could expose the viewer's ID too.
    expect(theirs.facet).toEqual([
      { value: other.id, name: "Another Recruiter" },
      { value: "me", name: "Staff Member" },
    ]);
    expect(JSON.stringify(theirs)).not.toContain(personId);
    expect(theirs.rows[0]?.owners).toEqual([{ name: "Another Recruiter", avatarUrl: null }]);

    // The retired lens keeps working: ?filter=mine reads as owner=me.
    const legacy = await runLoader(cookie, "http://localhost/jobs?tab=draft&filter=mine");
    expect(legacy.owner).toBe("me");
    expect(legacy.rows.map((row) => row.jobId)).toEqual([mineId]);

    // A value outside the facet folds to no filter.
    const folded = await runLoader(
      cookie,
      "http://localhost/jobs?tab=draft&owner=00000000-0000-4000-8000-00000000dead",
    );
    expect(folded.owner).toBeNull();
    expect(folded.rows).toHaveLength(2);
  });
});

describe("assignee-only jobs in the ledger (ADR-0149)", () => {
  it("exposes restricted rows and counts only to assignees and matches SQL and client owner filters", async () => {
    const assignee = await staffSession();
    const stranger = await staffSession();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);
    await saveJobPeople(
      getDb(),
      { organizationId },
      {
        jobId,
        actorPersonId: assignee.personId,
        people: { owners: [assignee.personId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      getDb(),
      { organizationId },
      {
        jobId,
        assigneeOnly: true,
        actorPersonId: assignee.personId,
      },
    );
    const { jobId: normalId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);

    type Row = LedgerLoaderData["rows"][number] & {
      assigneeOnly?: boolean;
      viewerIsAssignee?: boolean;
    };
    // Both postings are drafts, so the gated set shows on the draft tab.
    const forAssignee = await runLoader(assignee.cookie, "http://localhost/jobs?tab=draft");
    const rows = forAssignee.rows as Row[];
    expect(rows.map((row) => row.jobId).sort()).toEqual([jobId, normalId].sort());
    const confidentialRow = rows.find((row) => row.jobId === jobId);
    expect(confidentialRow?.assigneeOnly).toBe(true);
    expect(confidentialRow?.viewerIsAssignee).toBe(true);
    expect(forAssignee.totalCount).toBe(2);
    // The mine axis is the SQL-derived owner flag (R10): the owner lens
    // narrows to the assignment row without rebuilding it from names.
    const mineView = await runLoader(assignee.cookie, "http://localhost/jobs?tab=draft&owner=me");
    expect(mineView.rows.map((row) => row.jobId)).toEqual([jobId]);
    expect(mineView.counts).toEqual({ open: 0, draft: 1, closed: 0 });

    const forStranger = await runLoader(stranger.cookie, "http://localhost/jobs?tab=draft");
    expect(forStranger.rows.map((row) => row.jobId)).toEqual([normalId]);
    expect(forStranger.totalCount).toBe(1);
    expect(forStranger.counts).toEqual({ open: 0, draft: 1, closed: 0 });
  });
});

import { randomUUID } from "node:crypto";
import {
  closeDb,
  jobExternalPublicationChanges,
  jobExternalPublications,
  jobs,
  jobVersions,
  orgMemberships,
  organizations,
  persons,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  JOB_POSTING_VERSION,
  type JobPosting,
  publicJobPath,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  grantExternalPublicationForJob,
  loadJobExternalPublication,
  publicJobUrl,
  type StaffActor,
  withdrawExternalPublicationForJob,
} from "./job-external-publication.server";
import { loadJobPosting } from "./jobs.server";

/**
 * Real-database coverage (ADR-0056) of the web tier's internet-listing
 * helpers: the `ui` reference the session builds leaves an `actor_kind =
 * 'ui'` history row with both credential columns null (ADR-0080), the typed
 * results mirror the choke's conflict / refusal / authority answers, the
 * loader view carries the readiness and the ONE public path, and the form's
 * calendar dates widen to instants in the device zone.
 */

const READY_POSTING: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: {
    name: "matchwire",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@matchwire.example" },
  jobLocations: ["JP-13"],
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: { placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo" },
};

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let actor: StaffActor;
let validThrough: string;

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
    await t.db.insert(organizations).values({ name: "listing organization" }).returning(),
  ).id;
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Staff Person",
        email: `staff-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Staff Person" } },
      })
      .returning(),
  );
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  const user = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        personId: person.id,
        organizationId,
        name: "Staff Person",
        email: `staff-user-${randomUUID()}@example.com`,
      })
      .returning(),
  );
  actor = { organizationId, personId: person.id, authUserId: user.id };
  validThrough = first(
    (
      await t.db.execute(
        sql`SELECT to_char((clock_timestamp() + interval '1 year') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      )
    ).rows as { at: string }[],
  ).at;
});

async function insertJob(posting: JobPosting, published: boolean): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: posting.title,
        posting,
        publishedAt: published ? new Date() : null,
      })
      .returning(),
  );
  await t.db.insert(jobVersions).values({ organizationId, jobId: job.id, version: 1, posting });
  return job.id;
}

const grantInput = (jobId: string, patch: Record<string, unknown> = {}) => ({
  jobId,
  expectedPermissionVersion: 0,
  expectedPostingVersion: 1,
  originalPublishedAt: "2026-09-01T00:00:00+09:00",
  validThrough,
  ...patch,
});

async function history() {
  return t.db
    .select({
      operation: jobExternalPublicationChanges.operation,
      actorKind: jobExternalPublicationChanges.actorKind,
      credentialId: jobExternalPublicationChanges.credentialId,
      clientId: jobExternalPublicationChanges.clientId,
    })
    .from(jobExternalPublicationChanges)
    .orderBy(asc(jobExternalPublicationChanges.version));
}

describe("the ui reference (AC4)", () => {
  it("a grant from the session leaves an `actor_kind = 'ui'` row with both credential columns null, and a withdraw the same", async () => {
    const jobId = await insertJob(READY_POSTING, true);
    const granted = await grantExternalPublicationForJob(actor, grantInput(jobId));
    expect(granted).toMatchObject({
      ok: true,
      changed: true,
      permission: { mode: "indexable", version: 1, permissionStatus: "permitted" },
    });
    const withdrawn = await withdrawExternalPublicationForJob(actor, {
      jobId,
      expectedPermissionVersion: 1,
    });
    expect(withdrawn).toMatchObject({
      ok: true,
      changed: true,
      permission: { mode: "market-only", version: 2, stopReason: "withdrawn" },
    });
    expect(await history()).toEqual([
      { operation: "grant", actorKind: "ui", credentialId: null, clientId: null },
      { operation: "withdraw", actorKind: "ui", credentialId: null, clientId: null },
    ]);
    // Market publication is untouched by either hand.
    expect(
      first(await t.db.select().from(jobs).where(eq(jobs.id, jobId))).publishedAt,
    ).not.toBeNull();
  });
});

describe("the typed results", () => {
  it("a stale version on either axis is a conflict naming the axis, and no row moves (AC7)", async () => {
    const jobId = await insertJob(READY_POSTING, true);
    expect(
      await grantExternalPublicationForJob(
        actor,
        grantInput(jobId, { expectedPermissionVersion: 4 }),
      ),
    ).toEqual({ conflict: { axis: "permission", expectedVersion: 4, latestVersion: 0 } });
    expect(
      await grantExternalPublicationForJob(actor, grantInput(jobId, { expectedPostingVersion: 2 })),
    ).toEqual({ conflict: { axis: "posting", expectedVersion: 2, latestVersion: 1 } });
    expect(await history()).toEqual([]);
    expect(await t.db.select().from(jobExternalPublications)).toEqual([]);
  });

  it("another organization's job and an unknown id refuse job_not_found (the route gate answers before this in practice)", async () => {
    const other = first(await t.db.insert(organizations).values({ name: "other" }).returning()).id;
    const foreign = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: other,
          title: READY_POSTING.title,
          posting: READY_POSTING,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await t.db
      .insert(jobVersions)
      .values({ organizationId: other, jobId: foreign, version: 1, posting: READY_POSTING });
    expect(await grantExternalPublicationForJob(actor, grantInput(foreign))).toEqual({
      refused: "job_not_found",
    });
    expect(await grantExternalPublicationForJob(actor, grantInput(randomUUID()))).toEqual({
      refused: "job_not_found",
    });
  });

  it("a session whose staff seat no longer authorizes the write (the user row gone) is the opaque authority refusal (AC6)", async () => {
    const jobId = await insertJob(READY_POSTING, true);
    await t.db.delete(staffAuthUsers).where(eq(staffAuthUsers.id, actor.authUserId));
    expect(await grantExternalPublicationForJob(actor, grantInput(jobId))).toEqual({
      refused: "authority_refused",
    });
    expect(await history()).toEqual([]);
  });
});

describe("the loader view (AC2, AC9)", () => {
  it("carries the permission, the readiness, the posting version, the market publication and the URL from the ONE path builder", async () => {
    const jobId = await insertJob(READY_POSTING, true);
    const record = await loadJobPosting({ organizationId }, actor.personId, jobId);
    if (record === null) throw new Error("the posting must be visible");
    const view = await loadJobExternalPublication(
      { organizationId },
      actor.personId,
      record,
      "https://app.matchwire.example",
    );
    expect(view).toMatchObject({
      permission: { permissionStatus: "not-permitted", version: 0 },
      readiness: { ready: true },
      postingVersion: 1,
      publicUrl: `https://app.matchwire.example/public/jobs/${jobId}`,
    });
    expect(view?.publishedAt).not.toBeNull();
    // AC2: the same string the MCP read builds — publicJobPath joined to the origin.
    expect(view?.publicUrl).toBe(
      new URL(publicJobPath(jobId), "https://app.matchwire.example").href,
    );
    expect(publicJobUrl("https://app.matchwire.example/", jobId)).toBe(view?.publicUrl);
  });

  it("an address-less posting reads ready: false with employer_address unmet; saving an address flips it (AC9)", async () => {
    const addressless: JobPosting = { ...READY_POSTING, hiringOrganization: { name: "matchwire" } };
    const jobId = await insertJob(addressless, true);
    const before = await loadJobPosting({ organizationId }, actor.personId, jobId);
    if (before === null) throw new Error("visible");
    const shortView = await loadJobExternalPublication(
      { organizationId },
      actor.personId,
      before,
      "https://app.matchwire.example",
    );
    expect(shortView?.readiness.ready).toBe(false);
    expect(shortView?.readiness.items.filter((item) => !item.met).map((item) => item.id)).toEqual([
      "employer_address",
    ]);
    await t.db.update(jobs).set({ posting: READY_POSTING }).where(eq(jobs.id, jobId));
    const after = await loadJobPosting({ organizationId }, actor.personId, jobId);
    if (after === null) throw new Error("visible");
    const readyView = await loadJobExternalPublication(
      { organizationId },
      actor.personId,
      after,
      "https://app.matchwire.example",
    );
    expect(readyView?.readiness.ready).toBe(true);
  });
});

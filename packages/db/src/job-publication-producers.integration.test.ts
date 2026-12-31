import {
  bearerKeyExtensionSlot,
  type JobListingCommit,
  jobListingAfterCommitSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import { JOB_POSTING_VERSION, type JobPosting } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  grantJobExternalPublication,
  withdrawJobExternalPublication,
} from "./job-external-publication";
import {
  createJobPosting,
  publishJobPosting,
  saveJobPosting,
  unpublishJobPosting,
} from "./job-posting";
import { latestJobPublicationEvent } from "./job-publication-outbox";
import { transitionRequisition } from "./pipeline";
import {
  type ExternalPublicationFixture,
  grantInput,
  publicationKeyExtension,
  publicationReference,
  seedExternalPublication,
} from "./testing/external-publication-fixture";
import { createTestDb, truncateAll, type TestDb } from "./testing/harness";

/**
 * The producers (ADR-0234, AC10): every choke that changes an input
 * of the public judgement appends one outbox event inside its own
 * transaction — grant, save, the requisition transition, unpublish /
 * publish, withdraw — and a choke that changes nothing (a no-op re-publish,
 * a transition on a never-granted job) appends nothing.
 */

let t: TestDb;
let fixture: ExternalPublicationFixture;

const READY: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Design and operate search and matching infrastructure.",
  hiringOrganization: {
    name: "VRT Discovery Ltd.",
    address: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo",
  },
  contact: { email: "careers@vrt-find.example" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
  // The statutory publish items in full: the market publish gate judges them.
  laborConditions: {
    placeOfWork: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
};

const STAFF = { side: "staff" as const, personId: null };

async function series(jobId: string): Promise<string[]> {
  return (
    await t.db.execute<{ line: string }>(
      sql`SELECT public_version || ':' || kind AS line
        FROM job_publication_outbox WHERE job_id = ${jobId} ORDER BY public_version`,
    )
  ).rows.map((row) => (row as { line: string }).line);
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  fixture = await seedExternalPublication(t);
});

describe("the chokes append the outbox event in their own transaction", () => {
  async function subscribe() {
    const hook = oneAfterCommitHook<JobListingCommit>();
    onTestFinished(restoreCommunityEdition);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(jobListingAfterCommitSlot, [hook]);
    });
    return hook;
  }

  it.each(["saved", "published", "transitioned"])(
    "attributes a listing first visible when %s to the final action",
    async (last) => {
      const hook = await subscribe();
      const context = { organizationId: fixture.org };
      const viewer = { side: "staff" as const, personId: fixture.staff.id };
      const { jobId } = await createJobPosting(t.db, context, {
        posting: last === "transitioned" ? READY : { ...READY, contact: undefined },
      });
      await publishJobPosting(t.db, context, viewer, { jobId, expectedVersion: 1 });
      if (last === "transitioned")
        await transitionRequisition(t.db, context, viewer, { jobId, to: "closed" });
      await grantJobExternalPublication(
        t.db,
        publicationReference(fixture, "ui"),
        grantInput(fixture, { jobId, expectedPostingVersion: 1 }),
      );
      if (last === "published")
        await unpublishJobPosting(t.db, context, viewer, { jobId, expectedVersion: 1 });
      expect(hook.calls).toEqual([]);
      const action = { source: "mcp" as const, operation: {}, jobId };
      if (last !== "transitioned")
        await saveJobPosting(t.db, context, viewer, {
          ...action,
          operation: last === "saved" ? action.operation : {},
          expectedVersion: 1,
          posting: READY,
        });
      if (last === "published")
        await publishJobPosting(t.db, context, viewer, { ...action, expectedVersion: 2 });
      if (last === "transitioned")
        await transitionRequisition(t.db, context, viewer, { ...action, to: "open" });
      expect(await series(jobId)).toEqual(["1:updated"]);
      expect(hook.calls).toMatchObject([
        { jobId, personId: viewer.personId, source: "mcp", publicVersion: 1 },
      ]);
      expect(hook.calls[0]?.operation).toBe(action.operation);
    },
  );

  it("attributes just the first public version to the staff action that made it visible", async () => {
    const hook = await subscribe();
    const reference = publicationReference(fixture, "ui");
    const context = { organizationId: fixture.org };
    const viewer = { side: "staff" as const, personId: fixture.staff.id };
    const { jobId } = await createJobPosting(t.db, context, { posting: READY });
    await publishJobPosting(t.db, context, viewer, { jobId, expectedVersion: 1 });
    const grant = grantInput(fixture, { jobId, expectedPostingVersion: 1 });
    await grantJobExternalPublication(t.db, reference, grantInput(fixture), {});
    await expect(
      t.db.transaction(async (tx) => {
        await grantJobExternalPublication(tx, reference, grant, {});
        throw new Error("cancel");
      }),
    ).rejects.toThrow("cancel");
    expect(hook.calls).toEqual([]);
    const operation = {};
    await grantJobExternalPublication(t.db, reference, grant, operation);
    const first = await latestJobPublicationEvent(t.db, jobId);
    await saveJobPosting(t.db, context, viewer, {
      jobId,
      expectedVersion: 1,
      posting: READY,
      source: "ui",
      operation: {},
    });
    await unpublishJobPosting(t.db, context, viewer, { jobId, expectedVersion: 2 });
    await publishJobPosting(t.db, context, viewer, {
      jobId,
      expectedVersion: 2,
      source: "ui",
      operation: {},
    });
    expect(hook.calls).toEqual([
      {
        organizationId: fixture.org,
        jobId,
        publicVersion: 1,
        writtenAt: first?.occurredAt.toISOString(),
        personId: fixture.staff.id,
        operation,
        source: "ui",
      },
    ]);
    expect(hook.calls[0]?.operation).toBe(operation);
  });
  it("keeps a listing authorized by an unbound credential unattributed", async () => {
    const hook = oneAfterCommitHook<JobListingCommit>();
    onTestFinished(restoreCommunityEdition);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(
        bearerKeyExtensionSlot,
        publicationKeyExtension(fixture, { boundTo: null }),
      );
      registry.register(jobListingAfterCommitSlot, [hook]);
    });
    const context = { organizationId: fixture.org };
    const { jobId } = await createJobPosting(t.db, context, { posting: READY });
    await publishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 1 });
    await grantJobExternalPublication(
      t.db,
      publicationReference(fixture, "api"),
      grantInput(fixture, { jobId, expectedPostingVersion: 1 }),
    );
    expect(await series(jobId)).toEqual(["1:updated"]);
    expect(hook.calls).toEqual([]);
  });

  it("publish → nothing (never granted); grant → updated; save → updated; close → removed; unpublish while closed → nothing; open → updated; re-grant → updated; withdraw → removed", async () => {
    const context = { organizationId: fixture.org };
    const { jobId } = await createJobPosting(t.db, context, { posting: READY });
    await publishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 1 });
    await transitionRequisition(t.db, context, STAFF, { jobId, to: "on_hold" });
    await transitionRequisition(t.db, context, STAFF, { jobId, to: "open" });
    // Nothing before the first grant: a URL never announced has no series.
    expect(await series(jobId)).toEqual([]);

    const reference = publicationReference(fixture, "ui");
    const granted = await grantJobExternalPublication(
      t.db,
      reference,
      grantInput(fixture, { jobId, expectedPostingVersion: 1 }),
    );
    expect(granted.changed).toBe(true);
    expect(await series(jobId)).toEqual(["1:updated"]);
    // The delivery instants are stamped by the outbox writer, and only there.
    expect(granted.permission.firstPublishedAt).not.toBeNull();
    expect(granted.permission.contentUpdatedAt).toBe(granted.permission.firstPublishedAt);

    await saveJobPosting(t.db, context, STAFF, {
      jobId,
      expectedVersion: 1,
      posting: { ...READY, description: `${READY.description} Update.` },
    });
    expect(await series(jobId)).toEqual(["1:updated", "2:updated"]);

    await transitionRequisition(t.db, context, STAFF, { jobId, to: "closed" });
    expect((await latestJobPublicationEvent(t.db, jobId))?.kind).toBe("removed");
    expect(await series(jobId)).toEqual(["1:updated", "2:updated", "3:removed"]);

    // No change to deliver while the URL is already removed.
    await unpublishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 2 });
    await publishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 2 });
    expect(await series(jobId)).toHaveLength(3);

    await transitionRequisition(t.db, context, STAFF, { jobId, to: "open" });
    expect(await series(jobId)).toEqual(["1:updated", "2:updated", "3:removed", "4:updated"]);
    // A no-op re-publish changes nothing; a re-grant after the posting changed
    // is a new permission version and one more updated.
    await publishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 2 });
    expect(await series(jobId)).toHaveLength(4);
    const regranted = await grantJobExternalPublication(
      t.db,
      reference,
      grantInput(fixture, { jobId, expectedPermissionVersion: 1, expectedPostingVersion: 2 }),
    );
    expect(regranted.changed).toBe(true);
    expect(await latestJobPublicationEvent(t.db, jobId)).toMatchObject({
      publicVersion: 5,
      kind: "updated",
    });
    // The same request again is the choke's no-op: no version, no event.
    const same = await grantJobExternalPublication(
      t.db,
      reference,
      grantInput(fixture, { jobId, expectedPermissionVersion: 2, expectedPostingVersion: 2 }),
    );
    expect(same.changed).toBe(false);
    expect(await series(jobId)).toHaveLength(5);

    const withdrawn = await withdrawJobExternalPublication(t.db, reference, {
      jobId,
      expectedPermissionVersion: 2,
    });
    expect(withdrawn.changed).toBe(true);
    const latest = await latestJobPublicationEvent(t.db, jobId);
    expect(latest).toMatchObject({
      publicVersion: 6,
      kind: "removed",
    });
    // Withdrawal leaves the first publication instant as the first grant left it.
    expect(withdrawn.permission.firstPublishedAt).toBe(granted.permission.firstPublishedAt);
  });

  it("unpublish removes the URL and a re-publish restores it on the same id", async () => {
    const context = { organizationId: fixture.org };
    const { jobId } = await createJobPosting(t.db, context, { posting: READY });
    await publishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 1 });
    await grantJobExternalPublication(
      t.db,
      publicationReference(fixture, "ui"),
      grantInput(fixture, { jobId, expectedPostingVersion: 1 }),
    );
    await unpublishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 1 });
    await publishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 1 });
    expect(await series(jobId)).toEqual(["1:updated", "2:removed", "3:updated"]);
  });

  it("a grant of a job whose content is not externally ready announces nothing, and the chokes still commit", async () => {
    const granted = await grantJobExternalPublication(
      t.db,
      publicationReference(fixture, "ui"),
      grantInput(fixture),
    );
    expect(granted.changed).toBe(true);
    expect(await series(fixture.published)).toEqual([]);
    expect(granted.permission.firstPublishedAt).toBeNull();
  });
});

describe("producers in flight together take one lock order (AC11's producer half)", () => {
  it("reopening races with withdrawal and closing races with a new grant, all finishing with consecutive event versions", async () => {
    const context = { organizationId: fixture.org };
    const reference = publicationReference(fixture, "ui");
    const { jobId } = await createJobPosting(t.db, context, { posting: READY });
    await publishJobPosting(t.db, context, STAFF, { jobId, expectedVersion: 1 });
    await grantJobExternalPublication(
      t.db,
      reference,
      grantInput(fixture, { jobId, expectedPostingVersion: 1 }),
    );
    await transitionRequisition(t.db, context, STAFF, { jobId, to: "closed" });

    for (const round of [0, 1, 2] as const) {
      const permissionVersion = round * 2 + 1;
      // A reopen and a withdrawal in flight at once, in either interleaving.
      const [reopened, withdrawn] = await Promise.all([
        transitionRequisition(t.db, context, STAFF, { jobId, to: "open" }),
        withdrawJobExternalPublication(t.db, reference, {
          jobId,
          expectedPermissionVersion: permissionVersion,
        }),
      ]);
      expect(reopened.state).toBe("open");
      expect(withdrawn.changed).toBe(true);
      // A close and a re-grant in flight at once.
      const [closed, regranted] = await Promise.all([
        transitionRequisition(t.db, context, STAFF, { jobId, to: "closed" }),
        grantJobExternalPublication(
          t.db,
          reference,
          grantInput(fixture, {
            jobId,
            expectedPermissionVersion: permissionVersion + 1,
            expectedPostingVersion: 1,
          }),
        ),
      ]);
      expect(closed.state).toBe("closed");
      expect(regranted.changed).toBe(true);
    }
    const versions = (await series(jobId)).map((line) => Number(line.split(":")[0]));
    expect(versions).toEqual(versions.map((_, index) => index + 1));
    expect(versions.length).toBeGreaterThanOrEqual(2);
  });
});

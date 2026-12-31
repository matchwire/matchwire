import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  lapseMatchDeclinesForJobChange,
  lapseMatchDeclinesForProfileChange,
  latestReturnedDeclines,
  listMatchDeclinesForPerson,
  MatchDeclineRefusedError,
  registerMatchDeclineCore,
  releaseMatchDecline,
} from "./match-declines";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { addOrgMember, removeOrgMember } from "./org";
import { jobs, matchDeclines, organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/** Real-database tests for the reasoned-decline choke points (ADR-0137), as required by ADR-0056. */

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedJob(owner = organizationId, title = "Founding SRE") {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

async function seedPerson(name = "Test Person") {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MatchDeclineRefusedError);
  expect((error as MatchDeclineRefusedError).reason).toBe(reason);
}

const JOB_SEAT_KINDS = [
  "requirements_unmet",
  "timing_not_now",
  "match_passed",
  "company_unfit",
] as const;

/** One active decline of `personId` on the job, with what its kind requires. */
function decline(personId: string, jobId: string, kind: (typeof JOB_SEAT_KINDS)[number]) {
  return withTransaction(t.db, (tx) =>
    registerMatchDeclineCore(tx, context(), {
      personId,
      seat: { kind: "job", jobId },
      kind,
      ...(kind === "company_unfit" && { note: "Decision note" }),
      ...(kind === "timing_not_now" && { resumeAt: new Date(Date.now() + 86_400_000) }),
    }),
  );
}

/** An assignee, a member and an admin, and a seeder of jobs that only the assignee sees. */
async function seedStaff() {
  const add = async (name: string, role: "member" | "admin") =>
    (await addOrgMember(t.db, context(), { email: `${name}@example.com`, name, role })).personId;
  const assigneeId = await add("assignee", "member");
  const colleagueId = await add("colleague", "member");
  const adminId = await add("admin", "admin");
  const seedHiddenJob = async (title: string) => {
    const job = await seedJob(organizationId, title);
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [assigneeId], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      actorPersonId: assigneeId,
      assigneeOnly: true,
    });
    return job;
  };
  return { assigneeId, colleagueId, adminId, seedHiddenJob };
}

describe("registerMatchDeclineCore / releaseMatchDecline", () => {
  it("registers with kind-specific fields and supersedes the same seat: old row released, new row appended", async () => {
    const job = await seedJob();
    const person = await seedPerson();
    const staff = await seedPerson("Assignee");

    const firstRow = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: job.id },
        kind: "requirements_unmet",
        decidedBy: staff.id,
      }),
    );
    expect(firstRow.kind).toBe("requirements_unmet");
    expect(firstRow.note).toBeNull();
    expect(firstRow.decidedBy).toBe(staff.id);
    expect(firstRow.releasedAt).toBeNull();
    expect(firstRow.lapsedAt).toBeNull();

    // Supersede: a second decline on the same (org, person, job) releases
    // the first (released_by = the new actor) and appends a new row.
    const second = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: job.id },
        kind: "company_unfit",
        note: "Cultural mismatch",
        decidedBy: staff.id,
      }),
    );
    expect(second.id).not.toBe(firstRow.id);
    const rows = await t.db.select().from(matchDeclines);
    expect(rows).toHaveLength(2);
    const superseded = rows.find((row) => row.id === firstRow.id);
    expect(superseded?.releasedAt).not.toBeNull();
    expect(superseded?.releasedBy).toBe(staff.id);
    expect(rows.find((row) => row.id === second.id)?.releasedAt).toBeNull();
  });

  it("release stamps once and is idempotent — non-active, cross-organization, and garbage ids are one null no-op", async () => {
    const job = await seedJob();
    const person = await seedPerson();
    const staff = await seedPerson("Releaser");
    const row = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: job.id },
        kind: "requirements_unmet",
      }),
    );

    const released = await releaseMatchDecline(
      t.db,
      context(),
      { personId: staff.id },
      { declineId: row.id },
    );
    expect(released?.id).toBe(row.id);
    expect(released?.releasedAt).toBeInstanceOf(Date);
    expect(released?.releasedBy).toBe(staff.id);

    // Idempotent: re-releasing, a foreign context, and garbage are all null.
    expect(
      await releaseMatchDecline(t.db, context(), { personId: staff.id }, { declineId: row.id }),
    ).toBeNull();
    const again = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: job.id },
        kind: "requirements_unmet",
      }),
    );
    expect(
      await releaseMatchDecline(
        t.db,
        { organizationId: otherOrganizationId },
        { personId: staff.id },
        { declineId: again.id },
      ),
    ).toBeNull();
    expect(
      await releaseMatchDecline(t.db, context(), { personId: staff.id }, { declineId: "garbage" }),
    ).toBeNull();
    // The foreign no-op wrote nothing: the re-registered row is still active.
    const activeRows = (await t.db.select().from(matchDeclines)).filter(
      (candidate) => candidate.releasedAt === null && candidate.lapsedAt === null,
    );
    expect(activeRows.map((candidate) => candidate.id)).toEqual([again.id]);
  });

  it("kind-specific requirements refuse typed with ZERO writes; missing targets carry no existence oracle", async () => {
    const job = await seedJob();
    const person = await seedPerson();

    // company_unfit without (or with blank) note.
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "company_unfit",
        }),
      ),
      "note_required",
    );
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "company_unfit",
          note: "   ",
        }),
      ),
      "note_required",
    );
    // timing_not_now without resume date; a date on a non-timing kind.
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "timing_not_now",
        }),
      ),
      "resume_at_required",
    );
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "requirements_unmet",
          resumeAt: new Date(),
        }),
      ),
      "resume_at_not_allowed",
    );
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "company_unfit",
          note: "a".repeat(501),
        }),
      ),
      "note_too_long",
    );
    // Missing person / job — nonexistent, cross-organization, and garbage are
    // indistinguishable typed refusals.
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: "3b1f4f2e-0000-0000-0000-000000000000",
          seat: { kind: "job", jobId: job.id },
          kind: "requirements_unmet",
        }),
      ),
      "person_not_found",
    );
    const foreignJob = await seedJob(otherOrganizationId, "Other organization job");
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId: foreignJob.id },
          kind: "requirements_unmet",
        }),
      ),
      "job_not_found",
    );
    await expectRefusal(
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context(), {
          personId: person.id,
          seat: { kind: "job", jobId: "garbage" },
          kind: "requirements_unmet",
        }),
      ),
      "job_not_found",
    );

    // ZERO writes across every refusal above.
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });
});

describe("lapse cores — write-time content-change failure of requirements_unmet", () => {
  it("profile change lapses requirements_unmet across organizations; company/timing rows stay", async () => {
    const job = await seedJob();
    const foreignJob = await seedJob(otherOrganizationId, "Other organization seat");
    const foreignJob2 = await seedJob(otherOrganizationId, "Second external seat");
    const person = await seedPerson();
    const requirements = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: job.id },
        kind: "requirements_unmet",
      }),
    );
    const foreignRequirements = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId: otherOrganizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: foreignJob.id },
          kind: "requirements_unmet",
        },
      ),
    );
    const company = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId: otherOrganizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: foreignJob2.id },
          kind: "company_unfit",
          note: "Does not fit",
        },
      ),
    );

    const lapsed = await withTransaction(t.db, (tx) =>
      lapseMatchDeclinesForProfileChange(tx, person.id),
    );
    // The person's content changed for EVERY org that declined on it.
    expect(lapsed.map((row) => row.id).sort()).toEqual(
      [requirements.id, foreignRequirements.id].sort(),
    );
    expect(new Set(lapsed.map((row) => row.lapseCause))).toEqual(new Set(["profile_changed"]));
    const [companyRow] = (await t.db.select().from(matchDeclines)).filter(
      (row) => row.id === company.id,
    );
    expect(companyRow?.lapsedAt).toBeNull();
  });

  it("job change lapses that job's requirements_unmet with cause job_changed; other jobs and kinds stay", async () => {
    const job = await seedJob();
    const otherJob = await seedJob(organizationId, "Different seat");
    const person = await seedPerson();
    const onJob = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: job.id },
        kind: "requirements_unmet",
      }),
    );
    const onOther = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: otherJob.id },
        kind: "requirements_unmet",
      }),
    );
    const otherPerson = await seedPerson("Different user");
    const timing = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: otherPerson.id,
        seat: { kind: "job", jobId: job.id },
        kind: "timing_not_now",
        resumeAt: new Date(Date.now() + 1000),
      }),
    );

    const lapsed = await withTransaction(t.db, (tx) => lapseMatchDeclinesForJobChange(tx, job.id));
    expect(lapsed.map((row) => row.id)).toEqual([onJob.id]);
    expect(lapsed[0]?.lapseCause).toBe("job_changed");
    const rows = await t.db.select().from(matchDeclines);
    expect(rows.find((row) => row.id === onOther.id)?.lapsedAt).toBeNull();
    expect(rows.find((row) => row.id === timing.id)?.lapsedAt).toBeNull();
  });
});

describe("listMatchDeclinesForPerson / latestReturnedDeclines", () => {
  it("lists the org's active declines newest-first with job title and decider name; released rows drop", async () => {
    const job = await seedJob(organizationId, "SRE seat");
    const person = await seedPerson();
    const staff = await seedPerson("Smith Recruiter");
    const kept = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: job.id },
        kind: "company_unfit",
        note: "Decision note",
        decidedBy: staff.id,
      }),
    );
    const otherJob = await seedJob(organizationId, "PM seat");
    const releasedRow = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId: otherJob.id },
        kind: "requirements_unmet",
      }),
    );
    await releaseMatchDecline(t.db, context(), { personId: null }, { declineId: releasedRow.id });

    const entries = await listMatchDeclinesForPerson(
      t.db,
      context(),
      { personId: staff.id },
      person.id,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: kept.id,
      jobTitle: "SRE seat",
      kind: "company_unfit",
      note: "Decision note",
      decidedByName: "Smith Recruiter",
    });
    // Foreign context sees nothing (org-scoped read).
    expect(
      await listMatchDeclinesForPerson(
        t.db,
        { organizationId: otherOrganizationId },
        { personId: staff.id },
        person.id,
      ),
    ).toEqual([]);
    expect(
      await listMatchDeclinesForPerson(t.db, context(), { personId: staff.id }, "garbage"),
    ).toEqual([]);
  });

  it("lists as the staff viewer: a decline on a job the viewer cannot see is not listed, whatever its kind, and the job's people read every row with its job", async () => {
    const { assigneeId, colleagueId, adminId, seedHiddenJob } = await seedStaff();
    const person = await seedPerson();
    const jobOnly = await seedHiddenJob("Restricted seat A");
    const orgWide = await seedHiddenJob("Restricted seat B");
    const open = await seedJob(organizationId, "Public seat");
    const onJobOnly = await decline(person.id, jobOnly.id, "requirements_unmet");
    const onOrgWide = await decline(person.id, orgWide.id, "company_unfit");
    const onOpen = await decline(person.id, open.id, "requirements_unmet");
    const read = async (viewerId: string) =>
      (await listMatchDeclinesForPerson(t.db, context(), { personId: viewerId }, person.id))
        .map((row) => ({ id: row.id, jobId: row.jobId, jobTitle: row.jobTitle, kind: row.kind }))
        .sort((a, b) => a.id.localeCompare(b.id));
    const sorted = <T extends { id: string }>(rows: T[]) =>
      rows.sort((a, b) => a.id.localeCompare(b.id));

    const whole = sorted([
      {
        id: onJobOnly.id,
        jobId: jobOnly.id,
        jobTitle: "Restricted seat A",
        kind: "requirements_unmet",
      },
      { id: onOrgWide.id, jobId: orgWide.id, jobTitle: "Restricted seat B", kind: "company_unfit" },
      { id: onOpen.id, jobId: open.id, jobTitle: "Public seat", kind: "requirements_unmet" },
    ]);
    const narrowed = [
      { id: onOpen.id, jobId: open.id, jobTitle: "Public seat", kind: "requirements_unmet" },
    ];
    expect(await read(assigneeId)).toEqual(whole);
    // While the assignee remains, an admin is not one of the job's people.
    expect(await read(colleagueId)).toEqual(narrowed);
    expect(await read(adminId)).toEqual(narrowed);

    // Once the assignee has left, the jobs come to the admin — and to nobody else.
    await removeOrgMember(t.db, context(), { personId: assigneeId });
    expect(await read(adminId)).toEqual(whole);
    expect(await read(colleagueId)).toEqual(narrowed);
  });

  // A release reads no kind, so the first kind stands for all of them.
  it.each(JOB_SEAT_KINDS.slice(0, 1))(
    "releases as the staff viewer: a %s decline on a job the viewer cannot see answers as an id nothing holds and the row stands; the assignee releases it",
    async (kind) => {
      const { assigneeId, colleagueId, adminId, seedHiddenJob } = await seedStaff();
      const person = await seedPerson();
      const hidden = await seedHiddenJob("Restricted seat");
      const row = await decline(person.id, hidden.id, kind);
      const unheld = await releaseMatchDecline(
        t.db,
        context(),
        { personId: colleagueId },
        { declineId: "00000000-0000-4000-8000-00000000dead" },
      );

      for (const viewerId of [colleagueId, adminId, null]) {
        expect(
          await releaseMatchDecline(t.db, context(), { personId: viewerId }, { declineId: row.id }),
        ).toEqual(unheld);
      }
      expect(await t.db.select().from(matchDeclines)).toEqual([row]);

      const released = await releaseMatchDecline(
        t.db,
        context(),
        { personId: assigneeId },
        { declineId: row.id },
      );
      expect(released?.releasedAt).toBeInstanceOf(Date);
      expect(released?.releasedBy).toBe(assigneeId);
    },
  );

  it("once the assignee has left, the admin releases a decline on the job and a member still does not", async () => {
    const { assigneeId, colleagueId, adminId, seedHiddenJob } = await seedStaff();
    const person = await seedPerson();
    const hidden = await seedHiddenJob("Restricted seat");
    const row = await decline(person.id, hidden.id, "company_unfit");
    await removeOrgMember(t.db, context(), { personId: assigneeId });

    expect(
      await releaseMatchDecline(t.db, context(), { personId: colleagueId }, { declineId: row.id }),
    ).toBeNull();
    expect(await t.db.select().from(matchDeclines)).toEqual([row]);
    const released = await releaseMatchDecline(
      t.db,
      context(),
      { personId: adminId },
      { declineId: row.id },
    );
    expect(released?.releasedBy).toBe(adminId);
  });

  it("a decline on a job every staff member sees is released by a member who is not its assignee, and by a caller bound to no person", async () => {
    const { colleagueId } = await seedStaff();
    const open = await seedJob(organizationId, "Public seat");
    const byMember = await decline((await seedPerson("First person")).id, open.id, "company_unfit");
    const byNobody = await decline(
      (await seedPerson("Second person")).id,
      open.id,
      "requirements_unmet",
    );

    const first = await releaseMatchDecline(
      t.db,
      context(),
      { personId: colleagueId },
      { declineId: byMember.id },
    );
    expect(first?.releasedBy).toBe(colleagueId);
    const second = await releaseMatchDecline(
      t.db,
      context(),
      { personId: null },
      { declineId: byNobody.id },
    );
    expect(second?.releasedAt).toBeInstanceOf(Date);
    expect(second?.releasedBy).toBeNull();
  });

  it("annotates re-entries as the staff viewer: a released decline on a job the viewer cannot see annotates nothing, and the job's people read the prior reason", async () => {
    const { assigneeId, colleagueId, adminId, seedHiddenJob } = await seedStaff();
    const served = await seedJob(organizationId, "Public seat");
    const hidden = await seedHiddenJob("Restricted seat");
    const person = await seedPerson("Returning after organization decline");
    const earlier = await seedPerson("Existing visible job decline");
    // A reason the viewer may be shown, released before the hidden one is recorded.
    const visible = await decline(earlier.id, served.id, "requirements_unmet");
    await releaseMatchDecline(t.db, context(), { personId: assigneeId }, { declineId: visible.id });
    for (const personId of [person.id, earlier.id]) {
      const row = await decline(personId, hidden.id, "company_unfit");
      await releaseMatchDecline(t.db, context(), { personId: assigneeId }, { declineId: row.id });
    }
    const read = async (viewerId: string | null) =>
      [
        ...(
          await latestReturnedDeclines(
            t.db,
            context(),
            { personId: viewerId },
            { jobId: served.id, personIds: [person.id, earlier.id] },
          )
        ).values(),
      ].sort((a, b) => a.kind.localeCompare(b.kind));

    const whole = [
      { personId: person.id, kind: "company_unfit", cause: "released" },
      { personId: earlier.id, kind: "company_unfit", cause: "released" },
    ].sort((a, b) => a.personId.localeCompare(b.personId));
    const narrowed = [{ personId: earlier.id, kind: "requirements_unmet", cause: "released" }];
    const byPerson = (rows: { personId: string }[]) =>
      rows.sort((a, b) => a.personId.localeCompare(b.personId));
    expect(byPerson(await read(assigneeId))).toEqual(whole);
    expect(await read(colleagueId)).toEqual(narrowed);
    expect(await read(adminId)).toEqual(narrowed);
    expect(await read(null)).toEqual(narrowed);

    await removeOrgMember(t.db, context(), { personId: assigneeId });
    expect(byPerson(await read(adminId))).toEqual(whole);
    expect(await read(colleagueId)).toEqual(narrowed);
  });

  it("annotates re-entries: latest non-suppressing row per person with cause released / lapsed / date-arrived", async () => {
    const job = await seedJob();
    const otherJob = await seedJob(organizationId, "Different seat");
    const releasedPerson = await seedPerson("Reappears on release");
    const lapsedPerson = await seedPerson("Reappears on expiry");
    const timingPerson = await seedPerson("Reappears when due");
    const stillSuppressed = await seedPerson("Still suppressed");
    const cleanPerson = await seedPerson("No history");

    const releasedRow = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: releasedPerson.id,
        seat: { kind: "job", jobId: job.id },
        kind: "company_unfit",
        note: "Decision at the time",
      }),
    );
    await releaseMatchDecline(t.db, context(), { personId: null }, { declineId: releasedRow.id });
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: lapsedPerson.id,
        seat: { kind: "job", jobId: job.id },
        kind: "requirements_unmet",
      }),
    );
    await withTransaction(t.db, (tx) => lapseMatchDeclinesForProfileChange(tx, lapsedPerson.id));
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: timingPerson.id,
        seat: { kind: "job", jobId: job.id },
        kind: "timing_not_now",
        resumeAt: new Date(Date.now() - 1000),
      }),
    );
    // An ACTIVE suppression (future timing) and an unrelated-job lapse both
    // yield NO note for this job.
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: stillSuppressed.id,
        seat: { kind: "job", jobId: job.id },
        kind: "timing_not_now",
        resumeAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      }),
    );
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: cleanPerson.id,
        seat: { kind: "job", jobId: otherJob.id },
        kind: "requirements_unmet",
      }),
    );
    await withTransaction(t.db, (tx) => lapseMatchDeclinesForJobChange(tx, otherJob.id));

    const notes = await latestReturnedDeclines(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        personIds: [
          releasedPerson.id,
          lapsedPerson.id,
          timingPerson.id,
          stillSuppressed.id,
          cleanPerson.id,
        ],
      },
    );
    expect(notes.get(releasedPerson.id)).toMatchObject({
      kind: "company_unfit",
      cause: "released",
    });
    expect(notes.get(lapsedPerson.id)).toMatchObject({
      kind: "requirements_unmet",
      cause: "profile_changed",
    });
    expect(notes.get(timingPerson.id)).toMatchObject({
      kind: "timing_not_now",
      cause: "resume_at_arrived",
    });
    expect(notes.has(stillSuppressed.id)).toBe(false);
    expect(notes.has(cleanPerson.id)).toBe(false);
    expect(notes.size).toBe(3);
    // Bounded empty inputs short-circuit.
    expect(
      (
        await latestReturnedDeclines(
          t.db,
          context(),
          { personId: null },
          { jobId: job.id, personIds: [] },
        )
      ).size,
    ).toBe(0);
  });
});

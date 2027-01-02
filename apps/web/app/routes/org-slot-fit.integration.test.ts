import { randomUUID } from "node:crypto";
import {
  addAvailabilitySlot,
  candidacies,
  closeDb,
  threads,
  confirmInterviewSlot,
  proposeInterviewSlot,
  createStaffInvitation,
  getDb,
  jobs,
  openThread,
  organizations,
  persons,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  reachMutualForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  OPEN_THREAD_INPUT_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loadSlotProposalForCandidacy } from "../slot-proposal.server";
import { loader } from "./org-slot-fit";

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
    name: "Owner",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const person = first(
    await t.db.select({ id: persons.id }).from(persons).where(eq(persons.email, email)),
  );
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

async function seedCandidacyAndThread(employerPersonId: string): Promise<{
  candidacyId: string;
  threadId: string;
  jobId: string;
  candidatePersonId: string;
}> {
  const candidate = first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Candidate",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
      })
      .returning(),
  );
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
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: candidate.id, role: "candidate" },
      { personId: employerPersonId, role: "employer" },
    ],
  });
  await reachMutualForTest(t.db, { personId: candidate.id, jobId });
  return { candidacyId: candidacy.id, threadId: thread.id, candidatePersonId: candidate.id, jobId };
}

type Answer = Awaited<ReturnType<typeof loader>>;

async function ask(cookie: string, query: Record<string, string>): Promise<Answer> {
  const search = new URLSearchParams(query).toString();
  const request = new Request(`http://localhost/org/slot-fit?${search}`, { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: Answer | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

const HOUR = 3_600_000;
const anchor = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 6, 16, 1));
const at = (hours: number) => new Date(anchor.getTime() + hours * HOUR).toISOString();

describe("/org/slot-fit", () => {
  it("answers one word through the candidacy or the chat: unknown with nothing registered, within inside, outside beyond; the answer carries the word only", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacyAndThread(staff.personId);
    const byCandidacy = { candidacyId: seeded.candidacyId, startsAt: at(1), endsAt: at(2) };
    expect(await ask(staff.cookie, byCandidacy)).toEqual({ fit: "unknown" });
    await addAvailabilitySlot(getDb(), {
      personId: seeded.candidatePersonId,
      startsAt: new Date(at(0)),
      endsAt: new Date(at(3)),
      source: "manual",
    });
    const within = await ask(staff.cookie, byCandidacy);
    expect(within).toEqual({ fit: "within" });
    expect(Object.keys(within)).toEqual(["fit"]);
    expect(await ask(staff.cookie, { ...byCandidacy, endsAt: at(4) })).toEqual({ fit: "outside" });
    expect(
      await ask(staff.cookie, { threadId: seeded.threadId, startsAt: at(1), endsAt: at(2) }),
    ).toEqual({ fit: "within" });
    expect(await ask(staff.cookie, { threadId: seeded.threadId, startsAt: at(5) })).toEqual({
      fit: "outside",
    });
  });

  it("checks both forms for future times in a shared calendar on an open record", async () => {
    const staff = await staffSession();
    const { candidacyId, threadId, candidatePersonId, jobId } = await seedCandidacyAndThread(
      staff.personId,
    );
    const startsAt = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR);
    const endsAt = new Date(startsAt.getTime() + HOUR);
    const time = { candidacyId, startsAt, endsAt };
    const records: Record<string, string>[] = [{ candidacyId }, { threadId }];
    const read = (start = startsAt, end?: string) =>
      Promise.all(
        records.map((record) =>
          ask(staff.cookie, {
            ...record,
            startsAt: start.toISOString(),
            ...(end && { endsAt: end }),
          }),
        ),
      );
    const unknown = [{ fit: "unknown" }, { fit: "unknown" }];
    expect(await read()).toEqual(unknown);
    const booked = await proposeInterviewSlot(t.db, { organizationId }, time);
    await confirmInterviewSlot(t.db, { organizationId }, { slotId: booked.id });
    expect(await read()).toEqual(unknown);
    for (const personId of [candidatePersonId, staff.personId]) {
      await addAvailabilitySlot(t.db, { personId, startsAt, endsAt, source: "manual" });
    }
    expect(await read()).toEqual([{ fit: "outside" }, { fit: "outside" }]);
    expect(await read(startsAt, "invalid")).toEqual(unknown);
    expect(await read(new Date(Date.now() - HOUR))).toEqual(unknown);
    expect((await proposeInterviewSlot(t.db, { organizationId }, time)).status).toBe("proposed");

    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    await t.db
      .update(candidacies)
      .set({ state: "declined" })
      .where(eq(candidacies.id, candidacyId));
    expect(await read()).toEqual(unknown);
    expect(await read(endsAt)).toEqual(unknown);
    expect(
      await loadSlotProposalForCandidacy({ organizationId }, staff.personId, {
        jobId,
        personId: candidatePersonId,
        state: "declined",
      }),
    ).toEqual({ basis: null, basisNames: [], overlap: [] });
  });

  it("a record the viewer cannot read, a missing or reversed interval, or both records at once is the same unknown", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacyAndThread(staff.personId);
    await addAvailabilitySlot(getDb(), {
      personId: seeded.candidatePersonId,
      startsAt: new Date(at(0)),
      endsAt: new Date(at(3)),
      source: "manual",
    });
    expect(await ask(staff.cookie, { candidacyId: randomUUID(), startsAt: at(1) })).toEqual({
      fit: "unknown",
    });
    expect(await ask(staff.cookie, { candidacyId: seeded.candidacyId, startsAt: "soon" })).toEqual({
      fit: "unknown",
    });
    expect(
      await ask(staff.cookie, { candidacyId: seeded.candidacyId, startsAt: at(2), endsAt: at(1) }),
    ).toEqual({ fit: "unknown" });
    expect(
      await ask(staff.cookie, {
        candidacyId: seeded.candidacyId,
        threadId: seeded.threadId,
        startsAt: at(1),
      }),
    ).toEqual({ fit: "unknown" });
  });
});

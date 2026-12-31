import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  disclosureEvents,
  getDb,
  jobs,
  jobStaffAssignments,
  messages,
  organizations,
  persons,
  setPersonTimeZone,
  threadParticipants,
  threads,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import type { MessageThreadWindow } from "../messages.server";
import { action, loader } from "./message-thread-window";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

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
  organizationId = await seedOrganization("Hiring Company");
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

async function seedOrganization(name: string): Promise<string> {
  return first(
    await t.db.insert(organizations).values({ name, requireStaffTwoFactor: false }).returning(),
  ).id;
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function staffSession(
  name = "Staff member",
  role: "member" | "evaluator" = "member",
): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name,
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after acceptance");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

async function seedCandidate(name: string): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  ).id;
}

async function seedJob(
  owner: string,
  options: { organizationId?: string; assigneeOnly?: boolean } = {},
): Promise<string> {
  const jobOrganizationId = options.organizationId ?? organizationId;
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: jobOrganizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
        assigneeOnly: options.assigneeOnly ?? false,
      })
      .returning(),
  ).id;
  await t.db.insert(jobStaffAssignments).values({
    organizationId: jobOrganizationId,
    jobId,
    personId: owner,
    role: "owner",
  });
  return jobId;
}

/**
 * A job thread (candidate + employer) with ordered messages — strictly
 * increasing instants so the `(created_at, id)` order is the seed order.
 * Returns the thread id and the message ids in seed order.
 */
async function seedThread(input: {
  organizationId?: string;
  jobId: string;
  candidateId: string;
  employerId: string;
  bodies: Array<{ sender: "candidate" | "employer"; body: string; origin?: "human" | "agent" }>;
}): Promise<{ threadId: string; messageIds: string[] }> {
  const threadOrganizationId = input.organizationId ?? organizationId;
  const threadId = first(
    await t.db
      .insert(threads)
      .values({ organizationId: threadOrganizationId, subjectKind: "job", subjectRef: input.jobId })
      .returning(),
  ).id;
  await t.db.insert(threadParticipants).values([
    {
      organizationId: threadOrganizationId,
      threadId,
      personId: input.candidateId,
      role: "candidate",
    },
    {
      organizationId: threadOrganizationId,
      threadId,
      personId: input.employerId,
      role: "employer",
    },
  ]);
  const base = Date.now() - 60 * 60_000;
  const messageIds: string[] = [];
  for (const [index, entry] of input.bodies.entries()) {
    const row = first(
      await t.db
        .insert(messages)
        .values({
          organizationId: threadOrganizationId,
          threadId,
          senderPersonId: entry.sender === "candidate" ? input.candidateId : input.employerId,
          origin: entry.origin ?? "human",
          body: entry.body,
          createdAt: new Date(base + index * 60_000),
        })
        .returning(),
    );
    messageIds.push(row.id);
  }
  return { threadId, messageIds };
}

type LoaderResult = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie: string | null, threadId: string): Promise<LoaderResult> {
  const request = new Request(`http://localhost/messages/${threadId}/window`, {
    headers: cookie === null ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  const params = { threadId };
  let result: LoaderResult | undefined;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, context, params } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
};

/** The returned (never thrown) not-found: `data({ window: null }, { status: 404 })`. */
const NOT_FOUND = { data: { window: null }, init: { status: 404 } };

async function disclosureEventCount(): Promise<number> {
  return (await t.db.select({ id: disclosureEvents.id }).from(disclosureEvents)).length;
}

describe("/messages/:threadId/window", () => {
  it("AC1: five messages → the latest three, oldest first, each exactly the seven window facets; the thread facets and the viewer's zone ride beside them", async () => {
    const me = await staffSession("Me");
    const candidateId = await seedCandidate("Taro Candidate");
    const jobId = await seedJob(me.personId);
    const { threadId, messageIds } = await seedThread({
      jobId,
      candidateId,
      employerId: me.personId,
      bodies: [
        { sender: "candidate", body: "Nice to meet you." },
        { sender: "employer", body: "Thank you for applying." },
        { sender: "employer", body: "Comparing availability.", origin: "agent" },
        { sender: "candidate", body: "Please share your availability next week." },
        { sender: "candidate", body: "I have one question." },
      ],
    });
    const before = await disclosureEventCount();

    const result = (await runLoader(me.cookie, threadId)) as { window: MessageThreadWindow | null };
    const window = result.window;
    if (window === null) throw new Error("expected the window");
    expect(window.threadId).toBe(threadId);
    // No grant on this pair -> the handle (ADR-0200).
    expect(window.candidateName).toMatch(/^[0-9A-Z]{4}$/);
    expect(window.candidatePersonId).toBe(candidateId);
    expect(window.messageCount).toBe(5);
    // No saved zone yet: null, and the display layer falls back to the device zone.
    expect(window.timeZone).toBeNull();
    expect(window.messages.map((message) => message.id)).toEqual(messageIds.slice(-3));
    expect(window.messages.map((message) => message.body)).toEqual([
      "Comparing availability.",
      "Please share your availability next week.",
      "I have one question.",
    ]);
    // Exactly the seven facets — the sender's person id never rides the wire.
    for (const message of window.messages) {
      expect(Object.keys(message).sort()).toEqual(
        ["body", "createdAt", "id", "origin", "senderName", "senderRole"].sort(),
      );
      expect(typeof message.createdAt).toBe("string");
      expect(Number.isNaN(Date.parse(message.createdAt))).toBe(false);
    }
    expect(window.messages[0]).toMatchObject({
      origin: "agent",
      senderName: "Me",
      senderRole: "employer",
    });
    expect(window.messages[2]).toMatchObject({
      origin: "human",
      senderRole: "candidate",
    });
    // A candidate-role sender folds to the handle below full (ADR-0200).
    expect(window.messages[2]?.senderName).toMatch(/^[0-9A-Z]{4}$/);
    expect(JSON.stringify(window)).not.toContain(me.personId);
    expect(await disclosureEventCount()).toBe(before);

    // The viewer's SAVED zone rides once one exists — the thread page's own source.
    await setPersonTimeZone(getDb(), { personId: me.personId, timeZone: "Asia/Tokyo" });
    const zoned = (await runLoader(me.cookie, threadId)) as { window: MessageThreadWindow | null };
    expect(zoned.window?.timeZone).toBe("Asia/Tokyo");
  });

  it("AC1: fewer than three messages is the whole thread; ascending order is kept", async () => {
    const me = await staffSession();
    const candidateId = await seedCandidate("Jiro Candidate");
    const jobId = await seedJob(me.personId);
    const { threadId, messageIds } = await seedThread({
      jobId,
      candidateId,
      employerId: me.personId,
      bodies: [
        { sender: "employer", body: "I read your application." },
        { sender: "candidate", body: "Thank you." },
      ],
    });
    const result = (await runLoader(me.cookie, threadId)) as {
      window: { messages: Array<{ id: string }>; messageCount: number };
    };
    expect(result.window.messageCount).toBe(2);
    expect(result.window.messages.map((message) => message.id)).toEqual(messageIds);
  });

  it("AC2: another organization's thread, a missing id, a malformed id and an assignee-only job's thread for a non-assignee are ONE returned 404 `{ window: null }`; nothing is recorded", async () => {
    const me = await staffSession("Me");
    const colleague = await staffSession("Colleague");
    const candidateId = await seedCandidate("Taro Candidate");
    // Another organization's thread — same shape, other scope.
    const otherOrganizationId = await seedOrganization("Different Company");
    const otherOwner = first(
      await t.db
        .insert(persons)
        .values({
          name: "Other Owner",
          email: `other-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Other Owner" } },
        })
        .returning(),
    ).id;
    const otherJobId = await seedJob(otherOwner, { organizationId: otherOrganizationId });
    const other = await seedThread({
      organizationId: otherOrganizationId,
      jobId: otherJobId,
      candidateId,
      employerId: otherOwner,
      bodies: [{ sender: "candidate", body: "Outside thread" }],
    });
    // An assignee-only job owned by the colleague: visible to the colleague, not to me.
    const hiddenJobId = await seedJob(colleague.personId, { assigneeOnly: true });
    const hidden = await seedThread({
      jobId: hiddenJobId,
      candidateId,
      employerId: colleague.personId,
      bodies: [{ sender: "candidate", body: "Assignee-only thread" }],
    });
    const before = await disclosureEventCount();

    expect(await runLoader(me.cookie, other.threadId)).toMatchObject(NOT_FOUND);
    expect(await runLoader(me.cookie, randomUUID())).toMatchObject(NOT_FOUND);
    expect(await runLoader(me.cookie, "not-a-uuid")).toMatchObject(NOT_FOUND);
    expect(await runLoader(me.cookie, hidden.threadId)).toMatchObject(NOT_FOUND);
    // The assignee reads the same thread: the 404 above was visibility, not existence.
    const visible = (await runLoader(colleague.cookie, hidden.threadId)) as {
      window: { threadId: string } | null;
    };
    expect(visible.window?.threadId).toBe(hidden.threadId);
    expect(await disclosureEventCount()).toBe(before);
  });

  it("AC2: an evaluator is the typed 403, the signed-out the sign-in redirect, POST the 405", async () => {
    const me = await staffSession("Me");
    const candidateId = await seedCandidate("Taro Candidate");
    const jobId = await seedJob(me.personId);
    const { threadId } = await seedThread({
      jobId,
      candidateId,
      employerId: me.personId,
      bodies: [{ sender: "candidate", body: "Nice to meet you." }],
    });
    const evaluator = await staffSession("Evaluator", "evaluator");
    const forbidden = await thrownBy(() => runLoader(evaluator.cookie, threadId));
    expect((forbidden as { init?: { status?: number } }).init?.status).toBe(403);

    const signedOut = await thrownBy(() => runLoader(null, threadId));
    expect(signedOut).toBeInstanceOf(Response);
    expect((signedOut as Response).status).toBe(302);
    expect((signedOut as Response).headers.get("Location")).toContain("/org/signin");

    const posted = await action();
    expect(posted.status).toBe(405);
    expect(posted.headers.get("Allow")).toBe("GET");
  });
});

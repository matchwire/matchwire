import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  openThread,
  organizations,
  persons,
  saveThreadWorkstate,
  setPersonAvatarDisplayRef,
  setPersonAvatarRef,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  JOB_POSTING_VERSION,
  jobPostingSchema,
  OPEN_THREAD_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import { loader as threadLoader } from "./message-thread";
import { loader as inboxLoader } from "./messages";

/**
 * With a real database (ADR-0056), the inbox list and the thread detail hand
 * the assignee's avatar out as a presigned DISPLAY raster only. The storage
 * client is the one seam stubbed here, and it presigns whatever key it is
 * handed: so a client-produced original's key showing up anywhere in a
 * loader payload is the failure this file exists to catch. Four arms —
 * rendered (original + display), render pending (original only), no avatar,
 * storage off.
 */

const storage = vi.hoisted(() => ({ configured: true }));
vi.mock("@matchwire/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/storage")>();
  return {
    ...actual,
    isStorageConfigured: () => storage.configured,
    getDownloadUrl: async (key: string) => `https://signed.example/${key}`,
  };
});

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
} as CandidateProfile;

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
  storage.configured = true;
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
      .values({ name: "Inviter", email: `inviter-${randomUUID()}@example.com`, resume })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one full-staff member; returns their cookie + personId. */
async function staffSession(name: string): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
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

async function runLoader<Loader extends (args: never) => unknown>(
  loader: Loader,
  url: string,
  cookie: string,
  params: Record<string, string> = {},
): Promise<Awaited<ReturnType<Loader>>> {
  const request = new Request(url, { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as never);
    return new Response(null);
  });
  return result as Awaited<ReturnType<Loader>>;
}

const PUBLISHABLE = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Hiring Company" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
});

/**
 * Three assignees in the three avatar states plus the viewer, each on a
 * thread of their own (and one unassigned thread): the keys are what the
 * assertions below look for in each payload.
 */
async function seedWorld() {
  const viewer = await staffSession("Viewer");
  const rendered = await staffSession("Ao Hoshino");
  const pending = await staffSession("Minoru Sato");
  const bare = await staffSession("Shinobu Yaegashi");
  const renderedOriginal = `avatars/${rendered.personId}/avatar-1a2b3c4d.jpg`;
  const renderedDisplay = `avatars/${rendered.personId}/display-2b3c4d5e.jpg`;
  await setPersonAvatarRef(t.db, { personId: rendered.personId, avatarRef: renderedOriginal });
  await setPersonAvatarDisplayRef(t.db, {
    personId: rendered.personId,
    expectedSourceRef: renderedOriginal,
    displayRef: renderedDisplay,
  });
  const pendingOriginal = `avatars/${pending.personId}/avatar-9f8e7d6c.jpg`;
  await setPersonAvatarRef(t.db, { personId: pending.personId, avatarRef: pendingOriginal });

  const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
  const candidate = first(
    await t.db.insert(persons).values({ name: "Hana Smith", resume }).returning(),
  );
  const threadOf = async (assigneePersonId: string | null) => {
    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: viewer.personId, role: "employer" },
      ],
    });
    if (assigneePersonId !== null) {
      await saveThreadWorkstate(
        t.db,
        { organizationId },
        { threadId: thread.id, patch: { assigneePersonId } },
        { personId: viewer.personId },
      );
    }
    return thread.id;
  };
  return {
    viewer,
    keys: { renderedOriginal, renderedDisplay, pendingOriginal },
    threads: {
      rendered: await threadOf(rendered.personId),
      pending: await threadOf(pending.personId),
      bare: await threadOf(bare.personId),
      unassigned: await threadOf(null),
    },
  };
}

const DISPLAY_URL = (key: string) => `https://signed.example/${key}`;

describe("assignee avatars in inbox and thread details", () => {
  it("uses only rendered avatar URLs in the inbox and returns null for pending or missing images without original keys", async () => {
    const world = await seedWorld();
    const data = await runLoader(
      inboxLoader,
      "http://localhost/messages?tab=all",
      world.viewer.cookie,
    );
    const byThread = new Map(data.entries.map((entry) => [entry.threadId, entry.workstate]));
    expect(byThread.get(world.threads.rendered)).toMatchObject({
      assigneeName: "Ao Hoshino",
      assigneeAvatarUrl: DISPLAY_URL(world.keys.renderedDisplay),
    });
    expect(byThread.get(world.threads.pending)).toMatchObject({
      assigneeName: "Minoru Sato",
      assigneeAvatarUrl: null,
    });
    expect(byThread.get(world.threads.bare)).toMatchObject({
      assigneeName: "Shinobu Yaegashi",
      assigneeAvatarUrl: null,
    });
    expect(byThread.get(world.threads.unassigned)).toMatchObject({
      assigneePersonId: null,
      assigneeName: null,
      assigneeAvatarUrl: null,
    });
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(world.keys.renderedOriginal);
    expect(serialized).not.toContain(world.keys.pendingOriginal);
  });

  it("matches thread detail avatars to display URLs without originals or pending images", async () => {
    const world = await seedWorld();
    const rendered = await runLoader(
      threadLoader,
      `http://localhost/messages/${world.threads.rendered}`,
      world.viewer.cookie,
      { threadId: world.threads.rendered },
    );
    expect(rendered.detail.workstate).toMatchObject({
      assigneeName: "Ao Hoshino",
      assigneeAvatarUrl: DISPLAY_URL(world.keys.renderedDisplay),
    });
    const pending = await runLoader(
      threadLoader,
      `http://localhost/messages/${world.threads.pending}`,
      world.viewer.cookie,
      { threadId: world.threads.pending },
    );
    expect(pending.detail.workstate.assigneeAvatarUrl).toBeNull();
    const bare = await runLoader(
      threadLoader,
      `http://localhost/messages/${world.threads.bare}`,
      world.viewer.cookie,
      { threadId: world.threads.bare },
    );
    expect(bare.detail.workstate).toMatchObject({
      assigneeName: "Shinobu Yaegashi",
      assigneeAvatarUrl: null,
    });
    for (const payload of [rendered, pending, bare]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(world.keys.renderedOriginal);
      expect(serialized).not.toContain(world.keys.pendingOriginal);
    }
  });

  it("returns null assigneeAvatarUrl in both views without signed URLs when storage is missing", async () => {
    const world = await seedWorld();
    storage.configured = false;
    const inbox = await runLoader(
      inboxLoader,
      "http://localhost/messages?tab=all",
      world.viewer.cookie,
    );
    const thread = await runLoader(
      threadLoader,
      `http://localhost/messages/${world.threads.rendered}`,
      world.viewer.cookie,
      { threadId: world.threads.rendered },
    );
    expect(inbox.entries.map((entry) => entry.workstate.assigneeAvatarUrl)).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(thread.detail.workstate.assigneeAvatarUrl).toBeNull();
    for (const payload of [inbox, thread]) {
      expect(JSON.stringify(payload)).not.toContain("signed.example");
    }
  });
});

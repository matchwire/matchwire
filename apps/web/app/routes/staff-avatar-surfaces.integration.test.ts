import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  saveJobPeople,
  setPersonAvatarDisplayRef,
  setPersonAvatarRef,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  JOB_POSTING_VERSION,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import { loader as briefLoader } from "./job-brief";
import { loader as calendarLoader } from "./org-calendar";

/**
 * With a real database (ADR-0056), the brief's people picker and the
 * calendar's team rows hand a colleague's avatar out as a presigned DISPLAY
 * raster only (the inbox's arms live in
 * `messages-assignee-avatar.integration.test.ts`). The storage client is the
 * one seam stubbed here, and it presigns whatever key it is handed: so a
 * client-produced original's key showing up anywhere in a loader payload is
 * the failure this file exists to catch. Four arms per surface — rendered
 * (original + display), render pending (original only), no avatar, storage
 * off.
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
 * Three colleagues in the three avatar states, plus the viewer, all on one
 * job's staff: the keys are what the assertions below look for in each
 * payload.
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
  await saveJobPeople(
    getDb(),
    { organizationId },
    {
      jobId,
      people: { owners: [rendered.personId, pending.personId], interviewers: [bare.personId] },
      actorPersonId: null,
    },
  );
  return {
    viewer,
    rendered,
    pending,
    bare,
    jobId,
    keys: { renderedOriginal, renderedDisplay, pendingOriginal },
  };
}

const DISPLAY_URL = (key: string) => `https://signed.example/${key}`;

describe("avatars for the brief picker and team calendar", () => {
  it("brief picker memberOptions include avatarUrl for the whole roster without changing the people contract or exposing original keys", async () => {
    const world = await seedWorld();
    const data = await runLoader(
      briefLoader,
      `http://localhost/jobs/${world.jobId}/brief`,
      world.viewer.cookie,
      { jobId: world.jobId },
    );
    const byPerson = new Map(data.memberOptions.map((option) => [option.personId, option]));
    expect(byPerson.get(world.rendered.personId)).toEqual({
      personId: world.rendered.personId,
      name: "Ao Hoshino",
      avatarUrl: DISPLAY_URL(world.keys.renderedDisplay),
    });
    expect(byPerson.get(world.pending.personId)?.avatarUrl).toBeNull();
    expect(byPerson.get(world.bare.personId)?.avatarUrl).toBeNull();
    expect(byPerson.get(world.viewer.personId)?.avatarUrl).toBeNull();
    // The strict `JobStaffPerson` contract stays as `getJobPeople` returns it.
    expect(data.people.owners.map((owner) => Object.keys(owner).sort())).toEqual([
      ["name", "personId"],
      ["name", "personId"],
    ]);
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(world.keys.renderedOriginal);
    expect(serialized).not.toContain(world.keys.pendingOriginal);
  });

  it("team calendar members include avatarUrl and presign only the display raster", async () => {
    const world = await seedWorld();
    const data = await runLoader(
      calendarLoader,
      "http://localhost/org/calendar",
      world.viewer.cookie,
    );
    const byPerson = new Map(data.team.members.map((member) => [member.personId, member]));
    expect(byPerson.get(world.rendered.personId)).toEqual({
      personId: world.rendered.personId,
      name: "Ao Hoshino",
      avatarUrl: DISPLAY_URL(world.keys.renderedDisplay),
    });
    expect(byPerson.get(world.pending.personId)?.avatarUrl).toBeNull();
    expect(byPerson.get(world.bare.personId)?.avatarUrl).toBeNull();
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(world.keys.renderedOriginal);
    expect(serialized).not.toContain(world.keys.pendingOriginal);
  });

  it("without storage both views return null avatarUrl and expose no presigned URLs", async () => {
    const world = await seedWorld();
    storage.configured = false;
    const brief = await runLoader(
      briefLoader,
      `http://localhost/jobs/${world.jobId}/brief`,
      world.viewer.cookie,
      { jobId: world.jobId },
    );
    const calendar = await runLoader(
      calendarLoader,
      "http://localhost/org/calendar",
      world.viewer.cookie,
    );
    expect(brief.memberOptions.map((option) => option.avatarUrl)).toEqual([null, null, null, null]);
    expect(calendar.team.members.map((member) => member.avatarUrl)).toEqual([
      null,
      null,
      null,
      null,
    ]);
    for (const payload of [brief, calendar]) {
      expect(JSON.stringify(payload)).not.toContain("signed.example");
    }
  });
});

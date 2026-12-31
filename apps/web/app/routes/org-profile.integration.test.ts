import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  getSharingRequestStages,
  materialRequests,
  organizations,
  orgMemberships,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { type EditionRegistry, editionMetadataSlot, loadEdition } from "@matchwire/edition";
import { loadInlineEdition, resetEditionState } from "@matchwire/edition/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./org-profile";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * The /org/profile tab's gate behaviors with a real database (ADR-0056): the
 * no-admin refusal carries the real organization id for the bootstrap
 * guidance, and a non-admin full staff opening /org/profile directly gets the
 * tab's own 403 that asks an admin — even in a build whose module adds a tab
 * they can open (the menu's door leads there; the URL never moves silently).
 */

/**
 * The navigation table and the `visible` functions of the build under test:
 * empty, as the files are in a build without a module, or holding the
 * bundle's usage item, as a build pointed at the EE web bundle answers them.
 */
const tables = vi.hoisted(() => ({
  items: [] as readonly {
    seat: string;
    route: string;
    to: string;
    label: string;
    testId: string;
  }[],
  visibility: {} as Readonly<Record<string, (viewer: unknown) => unknown>>,
}));
vi.mock("../edition-web-nav-table", () => ({
  get editionWebNavItems() {
    return tables.items;
  },
}));
vi.mock("../edition-web-nav-functions.server", () => ({
  get editionWebNavVisibility() {
    return tables.visibility;
  },
}));

/** One item a module adds at the organization settings' seat (the bundle's usage tab has this shape). */
const FAKE_ITEM = {
  seat: "org-settings.nav",
  route: "test-ee-nav",
  to: "/org/test-ee-nav",
  label: "testEeCatalog:word",
  testId: "org-nav-test-ee",
};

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
  resetEditionState();
});
beforeEach(async () => {
  tables.items = [];
  tables.visibility = {};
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
  // Community edition per test; the fallback suite loads a module inline.
  resetEditionState();
  await loadEdition({ env: {} });
});

/** A fake EE that adds nothing to the rail: metadata alone, no navigation item, no gate. */
async function loadModuleEdition(): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
  });
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(role: OrgMemberRole = "member"): Promise<{ cookie: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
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
  return { cookie: cookieOf(signedIn.headers) };
}

async function runLoader(cookie: string): Promise<unknown> {
  const request = new Request("http://localhost/org/profile", { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const dataOf = <T>(result: unknown): T => {
  const wrapped = result as { data?: T };
  return (wrapped.data ?? result) as T;
};

async function runRename(cookie: string, name: string): Promise<unknown> {
  return await runAction(cookie, { intent: "rename", name });
}

async function runSetStage(cookie: string, item: string, stage: string): Promise<unknown> {
  return await runAction(cookie, { intent: "set-request-stage", item, stage });
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const request = new Request("http://localhost/org/profile", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

describe("admin: /org/profile shows the name and the rename persists", () => {
  it("loader returns the organization name; the action renames it", async () => {
    const admin = await staffSession("admin");
    const before = dataOf<{ forbidden: null; org: { name: string } }>(
      await runLoader(admin.cookie),
    );
    expect(before.forbidden).toBeNull();
    expect(before.org).toEqual({ name: "Hiring Company" });

    expect(dataOf<{ ok?: true }>(await runRename(admin.cookie, "Renamed Company"))).toEqual({
      ok: true,
      saved: "name",
    });
    const after = dataOf<{ org: { name: string } }>(await runLoader(admin.cookie));
    expect(after.org).toEqual({ name: "Renamed Company" });
  });
});

describe("admin: /org/profile sets the stages for the organization's sharing requests", () => {
  type Stages = { nameStage: string | null; contactStage: string | null };
  const loadedStages = async (cookie: string): Promise<Stages> =>
    dataOf<{ requestStages: Stages }>(await runLoader(cookie)).requestStages;

  it("the loader returns both stages, empty at first; the action stores one item at a time and clears it", async () => {
    const admin = await staffSession("admin");
    expect(await loadedStages(admin.cookie)).toEqual({ nameStage: null, contactStage: null });

    expect(dataOf(await runSetStage(admin.cookie, "name", "interview_passed"))).toEqual({
      ok: true,
      saved: "stages",
    });
    expect(await loadedStages(admin.cookie)).toEqual({
      nameStage: "interview_passed",
      contactStage: null,
    });
    await runSetStage(admin.cookie, "contact", "match");
    expect(await loadedStages(admin.cookie)).toEqual({
      nameStage: "interview_passed",
      contactStage: "match",
    });
    await runSetStage(admin.cookie, "name", "");
    expect(await loadedStages(admin.cookie)).toEqual({ nameStage: null, contactStage: "match" });
    // Saving the setting asks nobody for anything.
    expect(await t.db.select().from(materialRequests)).toEqual([]);
  });

  it("refuses a stage outside the item's list and an unknown item with a 400, storing nothing", async () => {
    const admin = await staffSession("admin");
    for (const [item, stage] of [
      ["contact", "interview_passed"],
      ["name", "offered"],
      ["name", "application"],
      ["email", "match"],
      ["", "match"],
    ] as const) {
      const result = await runSetStage(admin.cookie, item, stage);
      expect(statusOf(result), `${item}/${stage}`).toBe(400);
      expect(dataOf<{ error: string; saved: string }>(result).saved).toBe("stages");
    }
    expect(await getSharingRequestStages(getDb(), { organizationId })).toEqual({
      nameStage: null,
      contactStage: null,
    });
  });

  it("refuses a member and an evaluator with the 403, storing nothing", async () => {
    await staffSession("admin");
    for (const role of ["member", "evaluator"] as const) {
      const viewer = await staffSession(role);
      const result = await runSetStage(viewer.cookie, "name", "match");
      expect(statusOf(result), role).toBe(403);
    }
    expect(await getSharingRequestStages(getDb(), { organizationId })).toEqual({
      nameStage: null,
      contactStage: null,
    });
  });

  it("an administrator of one organization reads and changes that organization alone", async () => {
    const other = first(
      await t.db
        .insert(organizations)
        .values({ name: "Other Company", requireStaffTwoFactor: false, nameRequestStage: "match" })
        .returning(),
    );
    const admin = await staffSession("admin");
    expect(await loadedStages(admin.cookie)).toEqual({ nameStage: null, contactStage: null });
    await runSetStage(admin.cookie, "contact", "scheduling");
    expect(await getSharingRequestStages(getDb(), { organizationId: other.id })).toEqual({
      nameStage: "match",
      contactStage: null,
    });
    // Once the membership row no longer makes the session's person an administrator here, the page refuses the save.
    await t.db
      .update(orgMemberships)
      .set({ organizationId: other.id })
      .where(eq(orgMemberships.organizationId, organizationId));
    const result = await runSetStage(admin.cookie, "name", "scheduling");
    expect(statusOf(result)).toBe(403);
    expect(await getSharingRequestStages(getDb(), { organizationId })).toEqual({
      nameStage: null,
      contactStage: "scheduling",
    });
  });
});

describe("no_admin: the refusal carries the real organization id (AC8)", () => {
  it("403 payload names the organization for the bootstrap command", async () => {
    // A member exists but no admin does — the bootstrap guidance case.
    const member = await staffSession("member");
    const result = await runLoader(member.cookie);
    expect(statusOf(result)).toBe(403);
    const body = dataOf<{ forbidden: string; organizationId: string }>(result);
    expect(body.forbidden).toBe("no_admin");
    expect(body.organizationId).toBe(organizationId);
  });

  it("shows bootstrap instructions for no_admin without a 302 even with extensions", async () => {
    // With no admin at all, the bootstrap guidance is the face.
    const member = await staffSession("member");
    await loadModuleEdition();
    const result = await runLoader(member.cookie);
    expect(statusOf(result)).toBe(403);
    expect(dataOf<{ forbidden: string }>(result).forbidden).toBe("no_admin");
  });
});

describe("not_admin: the tab's own 403, never a silent move", () => {
  it("community (an empty table): a member is refused with not_admin, whatever module is loaded", async () => {
    await staffSession("admin");
    const member = await staffSession("member");
    const community = await runLoader(member.cookie);
    expect(statusOf(community)).toBe(403);
    expect(dataOf<{ forbidden: string; organizationId: string }>(community)).toMatchObject({
      forbidden: "not_admin",
      organizationId,
    });
    await loadModuleEdition();
    const result = await runLoader(member.cookie);
    expect(statusOf(result)).toBe(403);
    expect(dataOf<{ forbidden: string }>(result).forbidden).toBe("not_admin");
  });

  it("a build whose module adds an item the viewer is shown: member and evaluator still get the 403, never a redirect", async () => {
    await staffSession("admin");
    const member = await staffSession("member");
    const evaluator = await staffSession("evaluator");
    tables.items = [FAKE_ITEM];
    tables.visibility = { "test-ee-nav": () => true };
    for (const viewer of [member, evaluator]) {
      const result = await runLoader(viewer.cookie);
      expect(result).not.toBeInstanceOf(Response);
      expect(statusOf(result)).toBe(403);
      expect(dataOf<{ forbidden: string; metaTitle: string }>(result)).toMatchObject({
        forbidden: "not_admin",
        metaTitle: expect.stringMatching(/ — matchwire$/),
      });
    }
  });
});

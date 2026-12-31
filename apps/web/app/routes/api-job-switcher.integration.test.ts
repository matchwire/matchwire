import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import { derivedFilledJob, PUBLISHABLE_POSTING } from "../testing/derived-filled-job";
import { action, loader } from "./api-job-switcher";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), the switcher resource serves the caller's
 * organization only, behind the same `jobs:view` gate as the ledger page:
 * anonymous callers are redirected to sign-in, evaluators receive the shared
 * 403, rows carry exactly the five switcher facts, and non-GET requests get a
 * machine-readable method refusal. Set/order/marker equalities with the
 * ledger are pinned at the db layer.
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

/** Invite + accept + sign in one staff member of the given role; returns their cookie. */
async function staffCookie(role: OrgMemberRole = "member"): Promise<string> {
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
  return cookieOf(signedIn.headers);
}

type SwitcherLoaderData = { rows: Array<Record<string, unknown>> };

/** Runs the loader inside the i18n middleware so gate refusals can render their catalog copy. */
async function runLoader(cookie?: string): Promise<unknown> {
  const request = new Request("http://localhost/api/job-switcher", {
    headers: { ...(cookie === undefined ? {} : { cookie }), "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, params: {}, context } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  return result;
}

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (thrown) {
    return thrown;
  }
  throw new Error("expected the loader to throw");
}

describe("/api/job-switcher", () => {
  it("unauthenticated → the staff sign-in redirect (the gate's existing refusal shape)", async () => {
    const thrown = await thrownBy(runLoader());
    expect(thrown).toBeInstanceOf(Response);
    const response = thrown as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("signin");
  });

  it("evaluator → 403 (the shared full-staff subtraction)", async () => {
    const cookie = await staffCookie("evaluator");
    const thrown = await thrownBy(runLoader(cookie));
    const status = (thrown as { init?: { status?: number } }).init?.status;
    expect(status).toBe(403);
  });

  it("staff session: rows carry exactly the five switcher facts, nothing more", async () => {
    const cookie = await staffCookie();
    const { jobId } = await createPosting({ organizationId }, PUBLISHABLE_POSTING);

    const result = (await runLoader(cookie)) as SwitcherLoaderData;
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "hasPendingDecisions",
      "jobId",
      "published",
      "requisitionState",
      "title",
    ]);
    expect(row).toMatchObject({
      jobId,
      published: false,
      requisitionState: "open",
      hasPendingDecisions: false,
    });
  });

  it("POST → machine-readable 405 with Allow: GET", async () => {
    const response = await action();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });

  it("shows a job unpublished after one hire as filled despite an open seat, matching the ledger", async () => {
    const cookie = await staffCookie();
    const jobId = await derivedFilledJob(organizationId, "2026-06-01");

    const result = (await runLoader(cookie)) as SwitcherLoaderData;
    expect(result.rows.find((row) => row.jobId === jobId)).toMatchObject({
      published: false,
      // The shared displayRequisitionState projection, same as the ledger route.
      requisitionState: "filled",
    });
  });
});

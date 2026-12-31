import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, jobs, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  type ReportIntentArgs,
  type ReportIntentResult,
  reportIntentSlot,
  reportMarketAsidePoint,
  type RouteIntent,
} from "@matchwire/edition";
import { loadInlineEdition, oneRouteIntent, resetEditionState } from "@matchwire/edition/testing";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "./auth/staff-actions.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { action as reportAction, loader as reportLoader } from "./routes/report";

/**
 * The two seams a module reaches the employer report's market section
 * through, each pinned here at its boundary with a fake, over the real
 * /report loader and action (ADR-0056): the intents it adds to the action
 * (`reportIntentSlot`) and the data its fragment loads (the point
 * `report.market-aside`). Community has neither: no point's key in the
 * loader's data, none of the keys the core's own market-rate reads once
 * shipped, and a module's intent answered EXACTLY like an unknown one, with
 * no subscription row written. What the production entry and `load` answer
 * lives beside them in the EE package.
 */

/**
 * The server-side function tables of a build with a fragment at the point,
 * swapped per test: `loads` for the point that loads. Empty, as a community
 * build's, unless a test fills them.
 */
const fragments = vi.hoisted(() => ({
  loads: {} as Record<string, unknown>,
  texts: {} as Record<string, unknown>,
}));
vi.mock("./edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return fragments.loads;
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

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
  // Default per test: decided COMMUNITY edition (the boot default).
  resetEditionState();
  await loadEdition({ env: {} });
  fragments.loads = {};
  fragments.texts = {};
});

type ReportIntent = RouteIntent<ReportIntentArgs, ReportIntentResult>;

/** An EE edition with one intent bundle — possibly empty. */
async function loadEeIntents(intents: readonly ReportIntent[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(reportIntentSlot, intents);
  });
}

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
    name: "Staff Member",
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

/** /report needs a published posting or the day-one branch short-circuits. */
async function seedPublishedJob(): Promise<void> {
  await t.db.insert(jobs).values({
    organizationId,
    title: "SRE",
    posting: {
      schemaVersion: JOB_POSTING_VERSION,
      title: "SRE",
      description: "A job.",
      hiringOrganization: { name: "Hiring Company" },
    },
    publishedAt: new Date("2026-05-18T00:00:00Z"),
  });
}

async function runLoader(cookie: string): Promise<Record<string, unknown>> {
  const request = new Request("http://localhost/report", { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await reportLoader({ request, context, params: {} } as unknown as Parameters<
      typeof reportLoader
    >[0]);
    return new Response(null);
  });
  return result as Record<string, unknown>;
}

async function runAction(cookie: string, body: Record<string, string>): Promise<unknown> {
  const request = new Request("http://localhost/report", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await reportAction({ request, context, params: {} } as unknown as Parameters<
      typeof reportAction
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** Refusals are `data(...)`-wrapped; the happy path is a plain object — unwrap either. */
const dataOf = <T>(result: unknown): T => {
  const wrapped = result as { data?: T };
  return (wrapped.data ?? result) as T;
};

describe("community — nothing registered, no fragment", () => {
  it("the loader's data is the page's own keys alone: neither the point's key nor any key of a module's reads", async () => {
    await seedPublishedJob();
    const { cookie } = await staffSession();
    const data = await runLoader(cookie);
    expect(data.market).not.toBeNull();
    // Pinned by identity, so a key a module's reads once shipped under cannot
    // come back unnoticed, whatever it is spelled.
    expect(Object.keys(data).sort()).toEqual([
      "asks",
      "dayOne",
      "events",
      "flow",
      "highlight",
      "market",
      "metaTitle",
      "options",
      "selectedJobIds",
      "timeZone",
      "trend",
      "window",
    ]);
    expect(reportMarketAsidePoint.id in data).toBe(false);
  });

  it("a module's subscription intent answers EXACTLY like an unknown intent (400, same body), and the community database has no subscription table to write", async () => {
    await seedPublishedJob();
    const { cookie } = await staffSession();
    const moduleIntent = await runAction(cookie, {
      _action: "benchmark-subscribe",
      subscribed: "true",
    });
    const unknownIntent = await runAction(cookie, { _action: "no-such-intent" });
    expect(moduleIntent).toEqual(unknownIntent);
    expect(statusOf(moduleIntent)).toBe(400);
    // The web lane migrates the core journal alone, so the EE journal's
    // preference table is structurally absent here: there is nowhere for a
    // community process to write the opt-in, not merely no row.
    const absent = await t.db.execute(
      sql`SELECT to_regclass('public.market_benchmark_subscriptions') AS oid`,
    );
    expect(absent.rows).toEqual([{ oid: null }]);
  });
});

describe("EE — a module's intent on reportIntentSlot", () => {
  it("a registered intent's completion is returned as it is, handed the request, the form, the organization and the viewer", async () => {
    await seedPublishedJob();
    const completed = oneRouteIntent<ReportIntentArgs, ReportIntentResult>({
      ok: true,
      intent: "test-ee-intent",
    });
    await loadEeIntents([completed]);
    const { cookie, personId } = await staffSession();
    const result = await runAction(cookie, { _action: "test-ee-intent", extra: "field" });
    expect(result).toEqual({ ok: true, intent: "test-ee-intent" });
    expect(completed.calls).toHaveLength(1);
    const call = completed.calls[0];
    if (call === undefined) throw new Error("the entry was not called");
    expect(Object.keys(call).sort()).toEqual([
      "formData",
      "organizationId",
      "personId",
      "request",
      "t",
    ]);
    expect(call.organizationId).toBe(organizationId);
    expect(call.personId).toBe(personId);
    expect(call.request.method).toBe("POST");
    expect(call.formData.get("extra")).toBe("field");
    expect(call.t("common:error.invalidSubmission")).not.toBe("common:error.invalidSubmission");
    // The page's own branch still answers, beside the module's.
    expect(statusOf(await runAction(cookie, { _action: "no-such-intent" }))).toBe(400);
  });

  it("a registered intent's refusal is this action's 400, with the entry's sentence", async () => {
    await seedPublishedJob();
    await loadEeIntents([
      oneRouteIntent<ReportIntentArgs, ReportIntentResult>({ error: "test ee refused" }),
    ]);
    const { cookie } = await staffSession();
    const result = await runAction(cookie, { _action: "test-ee-intent" });
    expect(statusOf(result)).toBe(400);
    expect(dataOf<{ error: string }>(result)).toEqual({ error: "test ee refused" });
  });

  it("a bundle naming the action's own intent is refused on every post, whichever intent is asked", async () => {
    await seedPublishedJob();
    const shadowed: ReportIntent = {
      intent: "ask-respond",
      handle: async () => ({ ok: true, intent: "ask-respond" }),
    };
    await loadEeIntents([shadowed]);
    const { cookie } = await staffSession();
    await expect(runAction(cookie, { _action: "no-such-intent" })).rejects.toThrow(
      /registers "ask-respond", which the route already handles itself/,
    );
    await expect(runAction(cookie, { _action: "ask-respond" })).rejects.toThrow(
      /already handles itself/,
    );
  });
});

describe("EE — a fragment's load at report.market-aside", () => {
  it("is handed the organization and the viewer, and what it answers rides the loader's data under the point's id", async () => {
    await seedPublishedJob();
    const calls: unknown[] = [];
    fragments.loads = {
      [reportMarketAsidePoint.id]: (args: unknown) => {
        calls.push(args);
        return { marker: "x" };
      },
    };
    const { cookie, personId } = await staffSession();
    const data = await runLoader(cookie);
    expect(calls).toEqual([{ organizationId, personId }]);
    expect(data[reportMarketAsidePoint.id]).toEqual({ marker: "x" });
  });

  it("a load that answers null leaves no key", async () => {
    await seedPublishedJob();
    fragments.loads = { [reportMarketAsidePoint.id]: () => null };
    const { cookie } = await staffSession();
    const data = await runLoader(cookie);
    expect(reportMarketAsidePoint.id in data).toBe(false);
  });

  it("is not asked on the day-one page, which has no market section", async () => {
    const calls: unknown[] = [];
    fragments.loads = {
      [reportMarketAsidePoint.id]: (args: unknown) => {
        calls.push(args);
        return { marker: "x" };
      },
    };
    const { cookie } = await staffSession();
    const data = await runLoader(cookie);
    expect(data.dayOne).not.toBeNull();
    expect(data.market).toBeNull();
    expect(calls).toEqual([]);
    expect(reportMarketAsidePoint.id in data).toBe(false);
  });
});

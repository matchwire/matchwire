import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { indexingPolicy } from "../indexing.server";
import { action, loader } from "./api-favicon";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { UrlGuardError } from "@matchwire/vc";

/**
 * With a real database (ADR-0056), the route rejects unauthenticated and unsafe
 * requests and falls back to the default icon for fetch or content failures.
 * SSRF, size, and redirect logic is covered with injected fetches in the unit
 * suite; the route's outbound fetch (`guardedFetch`) is stubbed here.
 */

const outbound = vi.hoisted(() => ({
  calls: 0,
  respond: (): Response | Promise<Response> => Promise.reject(new Error("no outbound stub")),
}));
vi.mock("@matchwire/vc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/vc")>()),
  guardedFetch: async () => {
    outbound.calls += 1;
    return await outbound.respond();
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
afterEach(() => {
  outbound.respond = () => Promise.reject(new Error("no outbound stub"));
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateCookie(): Promise<string> {
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email: `cand-${randomUUID()}@example.com`,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return cookieOf(result.headers);
}

async function staffCookie(): Promise<string> {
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
  return cookieOf(signedIn.headers);
}

function argsFor(url: string, cookie?: string) {
  return {
    request: new Request(url, cookie === undefined ? undefined : { headers: { cookie } }),
    params: {},
    context: {},
  } as Parameters<typeof loader>[0];
}

/** The loader's answer as the running server sends it: after the outermost indexing policy. */
async function served(url: string, cookie: string): Promise<Response> {
  const args = argsFor(url, cookie);
  return await indexingPolicy(args, async () => (await loader(args)) as Response);
}

async function thrownStatus(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
  } catch (thrown) {
    return (thrown as { init?: { status?: number } }).init?.status;
  }
  throw new Error("expected the loader to throw");
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function stubOutboundFetch(respond: () => Response | Promise<Response>): () => number {
  outbound.calls = 0;
  outbound.respond = respond;
  return () => outbound.calls;
}

describe("/api/favicon", () => {
  it("returns 401 without authentication", async () => {
    stubOutboundFetch(() => new Response(null, { status: 500 }));
    expect(
      await thrownStatus(loader(argsFor("http://localhost/api/favicon?domain=example.com"))),
    ).toBe(401);
  });

  it.each([
    ["missing", "http://localhost/api/favicon"],
    ["private IPv4", "http://localhost/api/favicon?domain=10.0.0.5"],
  ])("candidate: returns 400 without fetching for a %s domain", async (_label, url) => {
    const calls = stubOutboundFetch(() => new Response(PNG_BYTES.slice(), { status: 200 }));
    const cookie = await candidateCookie();
    expect(await thrownStatus(loader(argsFor(url, cookie)))).toBe(400);
    expect(calls()).toBe(0);
  });

  it("candidate: passes images through with nosniff and seven-day browser caching after outer policy", async () => {
    stubOutboundFetch(
      () =>
        new Response(PNG_BYTES.slice(), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    );
    const cookie = await candidateCookie();
    const response = await served("http://localhost/api/favicon?domain=example.com", cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, max-age=604800");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it("staff: allows the same endpoint for employers", async () => {
    stubOutboundFetch(
      () =>
        new Response(PNG_BYTES.slice(), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    );
    const cookie = await staffCookie();
    const response = (await loader(
      argsFor("http://localhost/api/favicon?domain=example.com", cookie),
    )) as Response;
    expect(response.status).toBe(200);
  });

  it("returns the bundled PNG with 200 and one-hour caching for rejected resolved addresses", async () => {
    stubOutboundFetch(
      () =>
        Promise.reject(
          new UrlGuardError("private_address", "https://example.com/favicon.ico"),
        ) as never,
    );
    const cookie = await candidateCookie();
    const response = await served("http://localhost/api/favicon?domain=example.com", cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    // The response contains the bundled PNG bytes.
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("POST → machine-readable 405 with Allow: GET", async () => {
    const response = await action();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });
});

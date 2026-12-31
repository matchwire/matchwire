import { recordProfileCommits } from "../testing/candidate-profile-commits";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  getDb,
  markPersonOnboarded,
  organizations,
  persons,
  saveCandidateProfile,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { loader as candidateShellLoader } from "../layouts/candidate-shell";
import { loader as decisionDetailLoader } from "./decision-detail";
import { loader as decisionsLoader } from "./decisions";
import { loader as homeLoader } from "./home";
import { action as readyAction, loader as readyLoader } from "./ready";

/**
 * With a real database (ADR-0056), the shell and home loaders keep
 * un-onboarded candidates inside the onboarding surfaces, while /ready is
 * reachable and completable without profile evidence: onboarded_at records
 * only that the flow was walked. Completed candidates are not redirected back
 * into onboarding, and any assessable section satisfies the agent guidance.
 * The gates carry the page the person asked for to /profile as `returnTo`
 * (the home gate carries nothing), and the completion lands on it.
 */

const JOB = "/search/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11";

let t: TestDb;
let previousDbUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "organization A" });
});

const jaHeaders = (cookie?: string): HeadersInit => ({
  "accept-language": "en",
  ...(cookie === undefined ? {} : { cookie }),
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{
  cookie: string;
  personId: string;
  organizationId: string;
}> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: jaHeaders() }),
    { email, password: "correct horse battery" },
  );
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  // Persons are service-global; the disclosure organization is the sole seeded org.
  const [org] = await t.db.select({ id: organizations.id }).from(organizations).limit(1);
  if (org === undefined) throw new Error("organization missing");
  return { cookie: cookieOf(result.headers), personId: person.id, organizationId: org.id };
}

/** Give the person one confirmed work entry. */
async function addWorkEntry(personId: string): Promise<void> {
  await saveCandidateProfile(getDb(), {
    personId,
    expectedVersion: 1,
    resume: {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Onboarding Candidate" },
      work: [{ name: "ACME Ltd.", position: "Engineer", provenance: "provided" }],
    },
  });
}

type AnyLoader = (args: { request: Request; context: unknown; params: unknown }) => unknown;

/** Run a loader/action inside the real i18next middleware; return its value or the thrown Response. */
async function runWithI18n(
  fn: AnyLoader,
  url: string,
  cookie: string,
  init?: RequestInit,
): Promise<{ value?: unknown; redirect?: Response }> {
  const request = new Request(url, { ...init, headers: jaHeaders(cookie) });
  const context = new RouterContextProvider();
  const out: { value?: unknown; redirect?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.value = await fn({ request, context, params: {} });
    } catch (error) {
      if (error instanceof Response) out.redirect = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

const locationOf = (r?: Response): string | null => r?.headers.get("Location") ?? null;

describe("shell loader onboarding gate", () => {
  it("redirects candidates before onboarding from /decisions outside the allowed paths to /profile with 302", async () => {
    const { cookie } = await candidateSession();
    const { redirect } = await runWithI18n(
      candidateShellLoader as unknown as AnyLoader,
      "http://localhost/decisions",
      cookie,
    );
    expect(redirect?.status).toBe(302);
    expect(locationOf(redirect)).toBe("/profile?returnTo=%2Fdecisions");
  });

  it("carries the job destination and query to /profile via returnTo before onboarding", async () => {
    const { cookie } = await candidateSession();
    for (const [path, location] of [
      [JOB, `/profile?returnTo=${encodeURIComponent(JOB)}`],
      ["/reports?range=3m", "/profile?returnTo=%2Freports%3Frange%3D3m"],
      // The settings tab opens over /profile and stays out of the destination.
      ["/reports?settings=account", "/profile?settings=account&returnTo=%2Freports"],
    ] as const) {
      const { redirect } = await runWithI18n(
        candidateShellLoader as unknown as AnyLoader,
        `http://localhost${path}`,
        cookie,
      );
      expect(redirect?.status, path).toBe(302);
      expect(locationOf(redirect), path).toBe(location);
    }
  });

  it("preserves the document destination without .data or _routes for single-fetch requests", async () => {
    const { cookie } = await candidateSession();
    const { redirect } = await runWithI18n(
      candidateShellLoader as unknown as AnyLoader,
      `http://localhost${JOB}.data?_routes=layouts%2Fcandidate-shell%2Croutes%2Fsearch-detail`,
      cookie,
    );
    expect(redirect?.status).toBe(302);
    expect(locationOf(redirect)).toBe(`/profile?returnTo=${encodeURIComponent(JOB)}`);
  });

  it("includes only validated destinations in shell data for the three screens", async () => {
    const { cookie, personId } = await candidateSession();
    const read = async (path: string) =>
      (
        (
          await runWithI18n(
            candidateShellLoader as unknown as AnyLoader,
            `http://localhost${path}`,
            cookie,
          )
        ).value as { onboardingReturnTo: string | null }
      ).onboardingReturnTo;
    expect(await read(`/profile?returnTo=${encodeURIComponent(JOB)}`)).toBe(JOB);
    expect(await read(`/conditions?returnTo=${encodeURIComponent(JOB)}`)).toBe(JOB);
    expect(await read("/profile")).toBeNull();
    expect(
      await read(`/profile?returnTo=${encodeURIComponent("https://evil.example")}`),
    ).toBeNull();
    expect(await read(`/conditions?returnTo=${encodeURIComponent("/org/jobs")}`)).toBeNull();
    // Once onboarding is complete the steps hand nothing on.
    await markPersonOnboarded(getDb(), { personId });
    expect(await read(`/profile?returnTo=${encodeURIComponent(JOB)}`)).toBeNull();
  });

  it("allows /profile, /conditions and /ready before onboarding without redirecting", async () => {
    const { cookie } = await candidateSession();
    for (const path of ["/profile", "/conditions", "/ready"]) {
      const { value, redirect } = await runWithI18n(
        candidateShellLoader as unknown as AnyLoader,
        `http://localhost${path}`,
        cookie,
      );
      expect(redirect, `${path} must not redirect`).toBeUndefined();
      expect((value as { shell: { onboarded: boolean } }).shell.onboarded).toBe(false);
    }
  });

  it("prevents a redirect loop on /profile.data single-fetch requests before onboarding", async () => {
    const { cookie } = await candidateSession();
    const { value, redirect } = await runWithI18n(
      candidateShellLoader as unknown as AnyLoader,
      "http://localhost/profile.data?_routes=layouts%2Fcandidate-shell%2Croutes%2Fprofile",
      cookie,
    );
    expect(redirect).toBeUndefined();
    expect((value as { shell: { onboarded: boolean } }).shell.onboarded).toBe(false);
  });

  it("allows /decisions without redirecting after onboarding", async () => {
    const { cookie, personId } = await candidateSession();
    await markPersonOnboarded(getDb(), { personId });
    const { value, redirect } = await runWithI18n(
      candidateShellLoader as unknown as AnyLoader,
      "http://localhost/decisions",
      cookie,
    );
    expect(redirect).toBeUndefined();
    expect((value as { shell: { onboarded: boolean } }).shell.onboarded).toBe(true);
  });
});

describe("home loader onboarding gate", () => {
  it("redirects candidates from / to /profile with 302 before onboarding outside the shell", async () => {
    const { cookie } = await candidateSession();
    const { redirect } = await runWithI18n(
      homeLoader as unknown as AnyLoader,
      "http://localhost/",
      cookie,
    );
    expect(redirect?.status).toBe(302);
    expect(locationOf(redirect)).toBe("/profile");
  });

  it("omits returnTo for the default home destination and preserves only the settings tab", async () => {
    const { cookie } = await candidateSession();
    const settings = await runWithI18n(
      homeLoader as unknown as AnyLoader,
      "http://localhost/?settings=account",
      cookie,
    );
    expect(settings.redirect?.status).toBe(302);
    expect(locationOf(settings.redirect)).toBe("/profile?settings=account");
  });

  it("renders / directly for onboarded candidates", async () => {
    const { cookie, personId } = await candidateSession();
    await markPersonOnboarded(getDb(), { personId });
    const { value, redirect } = await runWithI18n(
      homeLoader as unknown as AnyLoader,
      "http://localhost/",
      cookie,
    );
    expect(redirect).toBeUndefined();
    expect((value as { view: string }).view).toBe("candidate");
  });
});

describe("gates outside the shell at /decisions and /decisions/:kind/:ref", () => {
  it("redirects from /decisions to /profile with the destination and 302 before onboarding", async () => {
    const { cookie } = await candidateSession();
    const { redirect } = await runWithI18n(
      decisionsLoader as unknown as AnyLoader,
      "http://localhost/decisions?tab=log",
      cookie,
    );
    expect(redirect?.status).toBe(302);
    expect(locationOf(redirect)).toBe("/profile?returnTo=%2Fdecisions%3Ftab%3Dlog");
    const data = await runWithI18n(
      decisionsLoader as unknown as AnyLoader,
      "http://localhost/decisions.data?tab=log&_routes=routes%2Fdecisions",
      cookie,
    );
    expect(locationOf(data.redirect)).toBe("/profile?returnTo=%2Fdecisions%3Ftab%3Dlog");
  });

  it("redirects decision details to /profile with 302 before onboarding and exempts _panel=1 reads", async () => {
    const { cookie } = await candidateSession();
    const detail = `/decisions/match/${randomUUID()}`;
    const { redirect } = await runWithI18n(
      decisionDetailLoader as unknown as AnyLoader,
      `http://localhost${detail}`,
      cookie,
    );
    expect(redirect?.status).toBe(302);
    expect(locationOf(redirect)).toBe(`/profile?returnTo=${encodeURIComponent(detail)}`);
    const panel = await runWithI18n(
      decisionDetailLoader as unknown as AnyLoader,
      `http://localhost${detail}?_panel=1`,
      cookie,
    ).catch((error: unknown) => ({ redirect: undefined, error }));
    expect(locationOf(panel.redirect)).toBeNull();
  });
});

describe("/ready loader", () => {
  it("renders without redirecting before onboarding even with no profile data", async () => {
    const { cookie } = await candidateSession();
    const { value, redirect } = await runWithI18n(
      readyLoader as unknown as AnyLoader,
      "http://localhost/ready",
      cookie,
    );
    expect(redirect).toBeUndefined();
    expect((value as { onboarded: boolean }).onboarded).toBe(false);
  });

  it("renders /ready after onboarding even without work entries", async () => {
    const { cookie, personId } = await candidateSession();
    await markPersonOnboarded(getDb(), { personId });
    const { value, redirect } = await runWithI18n(
      readyLoader as unknown as AnyLoader,
      "http://localhost/ready",
      cookie,
    );
    expect(redirect).toBeUndefined();
    expect((value as { onboarded: boolean }).onboarded).toBe(true);
  });
});

describe("/ready header intent derivation", () => {
  it("sets intentActive=true for the self-signup default open_to_move", async () => {
    const { cookie, personId } = await candidateSession();
    // No profile write after sign-up: the loader derives the header branch
    // from the stored default alone.
    await markPersonOnboarded(getDb(), { personId });
    const { value } = await runWithI18n(
      readyLoader as unknown as AnyLoader,
      "http://localhost/ready",
      cookie,
    );
    expect((value as { intentActive: boolean }).intentActive).toBe(true);
  });

  it("sets intentActive=false when mobility is unset", async () => {
    const { cookie, personId } = await candidateSession();
    // The full-document work save carries no mobility, leaving it unset —
    // the derivation must fall back to the closed side.
    await addWorkEntry(personId);
    const { value } = await runWithI18n(
      readyLoader as unknown as AnyLoader,
      "http://localhost/ready",
      cookie,
    );
    expect((value as { intentActive: boolean }).intentActive).toBe(false);
  });
});

describe("/ready action returning home", () => {
  it("records onboarded_at on POST after both steps, redirects to / and allows later home access", async () => {
    const { cookie, personId } = await candidateSession();
    await addWorkEntry(personId);
    // Before: home bounces the un-onboarded candidate to /profile.
    const before = await runWithI18n(
      homeLoader as unknown as AnyLoader,
      "http://localhost/",
      cookie,
    );
    expect(locationOf(before.redirect)).toBe("/profile");
    const { calls, prepared } = await recordProfileCommits();
    const { redirect } = await runWithI18n(
      readyAction as unknown as AnyLoader,
      "http://localhost/ready",
      cookie,
      {
        method: "POST",
      },
    );
    expect(redirect?.status).toBe(302);
    expect(calls).toMatchObject([{ personId, source: "ui", onboardingCompleted: true }]);
    expect(calls[0]?.operation).toBe(prepared.get(personId));
    // The landing reads the candidate home constant, the bare `/` (ADR-0240).
    expect(locationOf(redirect)).toBe(CANDIDATE_HOME_HREF);
    const onboardedAt = (
      await t.db
        .select({ onboardedAt: persons.onboardedAt })
        .from(persons)
        .where(eq(persons.id, personId))
    )[0]?.onboardedAt;
    expect(onboardedAt).toBeInstanceOf(Date);
    // After: home renders the candidate view (guard satisfied).
    const after = await runWithI18n(
      homeLoader as unknown as AnyLoader,
      "http://localhost/",
      cookie,
    );
    expect(after.redirect).toBeUndefined();
    expect((after.value as { view: string }).view).toBe("candidate");
  });

  it("records onboarded_at and redirects to candidate home with 302 even without work entries", async () => {
    const { cookie, personId } = await candidateSession();
    const { redirect } = await runWithI18n(
      readyAction as unknown as AnyLoader,
      "http://localhost/ready",
      cookie,
      { method: "POST" },
    );
    expect(redirect?.status).toBe(302);
    // The landing reads the candidate home constant, the bare `/` (ADR-0240).
    expect(locationOf(redirect)).toBe(CANDIDATE_HOME_HREF);
    const onboardedAt = (
      await t.db
        .select({ onboardedAt: persons.onboardedAt })
        .from(persons)
        .where(eq(persons.id, personId))
    )[0]?.onboardedAt;
    expect(onboardedAt).toBeInstanceOf(Date);
    // Home now renders; the empty-material guidance is the UI's job.
    const after = await runWithI18n(
      homeLoader as unknown as AnyLoader,
      "http://localhost/",
      cookie,
    );
    expect(after.redirect).toBeUndefined();
    expect((after.value as { hasWorkEntry: boolean }).hasWorkEntry).toBe(false);
    expect((after.value as { hasProfileMaterial: boolean }).hasProfileMaterial).toBe(false);
  });
});

describe("/ready completion with a forwarded destination", () => {
  const onboardedAtOf = async (personId: string) =>
    (
      await t.db
        .select({ onboardedAt: persons.onboardedAt })
        .from(persons)
        .where(eq(persons.id, personId))
    )[0]?.onboardedAt;

  it("records onboarded_at and redirects with 302 to the validated POST destination", async () => {
    // The page's form posts to its own URL, query included — as a document
    // POST and as the single-fetch action request.
    for (const url of [
      `http://localhost/ready?returnTo=${encodeURIComponent(JOB)}`,
      `http://localhost/ready.data?returnTo=${encodeURIComponent(JOB)}`,
    ]) {
      const { cookie, personId } = await candidateSession();
      const { redirect } = await runWithI18n(readyAction as unknown as AnyLoader, url, cookie, {
        method: "POST",
      });
      expect(redirect?.status, url).toBe(302);
      expect(locationOf(redirect), url).toBe(JOB);
      expect(await onboardedAtOf(personId), url).toBeInstanceOf(Date);
    }
  });

  it("falls back to home for invalid destinations and still records onboarded_at", async () => {
    for (const value of ["https://evil.example/"]) {
      const { cookie, personId } = await candidateSession();
      const { redirect } = await runWithI18n(
        readyAction as unknown as AnyLoader,
        `http://localhost/ready?returnTo=${encodeURIComponent(value)}`,
        cookie,
        { method: "POST" },
      );
      expect(redirect?.status, value).toBe(302);
      expect(locationOf(redirect), value).toBe(CANDIDATE_HOME_HREF);
      expect(await onboardedAtOf(personId), value).toBeInstanceOf(Date);
    }
  });

  it("uses the same decision for the loader primary button and the action", async () => {
    const { cookie } = await candidateSession();
    const arm = async (query: string) =>
      (
        (
          await runWithI18n(
            readyLoader as unknown as AnyLoader,
            `http://localhost/ready${query}`,
            cookie,
          )
        ).value as { continuesElsewhere: boolean }
      ).continuesElsewhere;
    expect(await arm(`?returnTo=${encodeURIComponent(JOB)}`)).toBe(true);
    expect(await arm("")).toBe(false);
    expect(await arm(`?returnTo=${encodeURIComponent("/org/jobs")}`)).toBe(false);
    expect(await arm(`?returnTo=${encodeURIComponent("/ready")}`)).toBe(false);
  });
});

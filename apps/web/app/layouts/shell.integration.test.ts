import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  markPersonOnboarded,
  markStaffOnboarded,
  organizations,
  orgMemberships,
  persons,
  setStaffTwoFactorRequirement,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader as homeLoader } from "../routes/home";
import { requireStaffSession } from "../staff-session.server";
import { loader as candidateShellLoader } from "./candidate-shell";
import { loader as staffShellLoader } from "./staff-shell";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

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
      .values({ name: "organization A", requireStaffTwoFactor: false })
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

function requestFor(url: string, cookie?: string): Request {
  return new Request(url, cookie === undefined ? undefined : { headers: { cookie } });
}

type LoaderArgsOf<L> = L extends (args: infer A) => unknown ? A : never;

function argsFor<L>(request: Request): LoaderArgsOf<L> {
  return { request, params: {}, context: {} } as LoaderArgsOf<L>;
}

/** The home loader behind the i18n middleware: the candidate home reads its tab title from the request's catalog. */
async function candidateHomeAt(url: string, cookie: string) {
  const request = requestFor(url, cookie);
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof homeLoader>> | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await homeLoader({ request, params: {}, context } as unknown as LoaderArgsOf<
      typeof homeLoader
    >);
    return new Response(null);
  });
  if (result === undefined) throw new Error("the home loader did not run");
  return result;
}

async function candidateCookie(name = "Integrated Candidate"): Promise<string> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  // This candidate exists only to verify realm branching. Mark onboarding complete so the first-run gate does
  // not redirect it to `/profile`. Sign-up creates a NAMELESS profile;
  // the shell name reads the profile, so stamp the fixture name there directly.
  const [person] = await getDb()
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  await getDb()
    .update(persons)
    .set({ name, resume: sql`jsonb_set(resume, '{basics,name}', to_jsonb(${name}::text))` })
    .where(eq(persons.id, person.id));
  await markPersonOnboarded(getDb(), { personId: person.id });
  return cookieOf(result.headers);
}

async function staffCookie(
  role: "admin" | "member" = "member",
  opts: { onboarded?: boolean } = {},
): Promise<string> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    {
      email,
      role,
      invitedByPersonId: inviterId,
    },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  // Most cases exercise the normal onboarded application; pass
  // `{ onboarded: false }` when testing the first-run gate itself.
  if (opts.onboarded !== false) {
    const [person] = await getDb()
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.email, email));
    if (person === undefined) throw new Error("person missing after acceptance");
    await markStaffOnboarded(getDb(), { organizationId }, { personId: person.id });
  }
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return cookieOf(signedIn.headers);
}

/**
 * Unwrap a `data(payload, { headers })` loader result. `DataWithResponseInit.type` is `string`, not a literal, so
 * discriminate by shape.
 */
type LoaderPayload<T> = T extends { data: infer D; init: ResponseInit | null } ? D : T;

function payloadOf<T>(result: T): LoaderPayload<T> {
  const isWrappedData =
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    (result as { type: unknown }).type === "DataWithResponseInit";
  if (isWrappedData) {
    return (result as unknown as { data: LoaderPayload<T> }).data;
  }
  return result as LoaderPayload<T>;
}

async function redirectOf(promise: Promise<unknown>): Promise<Response> {
  try {
    await promise;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
  throw new Error("expected the loader to throw a redirect Response");
}

describe("layout access checks", () => {
  it("redirects unauthenticated candidate routes to /signin with 302", async () => {
    const response = await redirectOf(
      candidateShellLoader(
        argsFor<typeof candidateShellLoader>(requestFor("http://localhost/profile")),
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/signin?returnTo=%2Fprofile");
  });

  it("redirects unauthenticated staff routes to /org/signin with 302", async () => {
    const response = await redirectOf(
      staffShellLoader(argsFor<typeof staffShellLoader>(requestFor("http://localhost/candidates"))),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/org/signin?returnTo=%2Fcandidates");
  });

  it("avoids redirect loops for staff without TOTP in organizations requiring 2FA", async () => {
    const cookie = await staffCookie();
    await setStaffTwoFactorRequirement(getDb(), { organizationId }, { required: true });
    // Prove the premise: the default gate redirects to `/org/onboarding`
    // (shell-less) with the interrupted GET attached; the layout itself must
    // not run that gate — each route under it does.
    const gated = await redirectOf(
      requireStaffSession(requestFor("http://localhost/candidates", cookie)),
    );
    expect(gated.headers.get("Location")).toBe("/org/onboarding?returnTo=%2Fcandidates");
    // The layout loader itself passes without gating the subtree.
    const data = await staffShellLoader(
      argsFor<typeof staffShellLoader>(requestFor("http://localhost/org/security", cookie)),
    );
    expect(data.shell.isEvaluator).toBe(false);
    expect(data.shell.decisionCount).toBe(0);
  });

  it("loads staff role, decision count and organization name (D-262)", async () => {
    const cookie = await staffCookie();
    const data = await staffShellLoader(
      argsFor<typeof staffShellLoader>(requestFor("http://localhost/jobs", cookie)),
    );
    // The menu's identity block reads the organization name (D-262 overwrites D-163's retirement).
    expect(data.shell.orgName).toBe("organization A");
    expect(data.shell.decisionCount).toBe(0);
    // Invitation role is `member`, so admin navigation is hidden.
    expect(data.shell.isAdmin).toBe(false);
    expect(data.shell.email).toContain("staff-");
    expect(data.shell.onboarded).toBe(true);
  });
});

describe("first visit for staff", () => {
  it("redirects new members to /org/ready with their destination and allows that page", async () => {
    const cookie = await staffCookie("member", { onboarded: false });
    const bounced = await redirectOf(
      staffShellLoader(
        argsFor<typeof staffShellLoader>(requestFor("http://localhost/jobs", cookie)),
      ),
    );
    expect(bounced.status).toBe(302);
    expect(bounced.headers.get("Location")).toBe("/org/ready?returnTo=%2Fjobs");
    const job = "/jobs/0b5c0a52-6f0e-4a55-9f4e-0d2f6f3c9a11?tab=pipeline";
    const deep = await redirectOf(
      staffShellLoader(
        argsFor<typeof staffShellLoader>(requestFor(`http://localhost${job}`, cookie)),
      ),
    );
    expect(deep.headers.get("Location")).toBe(`/org/ready?returnTo=${encodeURIComponent(job)}`);
    const requests = await redirectOf(
      staffShellLoader(
        argsFor<typeof staffShellLoader>(
          requestFor("http://localhost/evaluation-requests", cookie),
        ),
      ),
    );
    expect(requests.headers.get("Location")).toBe("/org/ready?returnTo=%2Fevaluation-requests");
    const allowed = await staffShellLoader(
      argsFor<typeof staffShellLoader>(requestFor("http://localhost/org/ready", cookie)),
    );
    expect(allowed.shell.onboarded).toBe(false);
    expect(allowed.onboardingReturnTo).toBeNull();
    // The step's own URL carries the destination; the shell validates it once.
    const carrying = await staffShellLoader(
      argsFor<typeof staffShellLoader>(
        requestFor("http://localhost/org/ready?returnTo=%2Fjobs", cookie),
      ),
    );
    expect(carrying.onboardingReturnTo).toBe("/jobs");
    const refused = await staffShellLoader(
      argsFor<typeof staffShellLoader>(
        requestFor(
          `http://localhost/org/ready?returnTo=${encodeURIComponent("//evil.example")}`,
          cookie,
        ),
      ),
    );
    expect(refused.onboardingReturnTo).toBeNull();
  });

  it("redirects new admins to /company with their destination and allows /company and /org/ready", async () => {
    const cookie = await staffCookie("admin", { onboarded: false });
    const bounced = await redirectOf(
      staffShellLoader(
        argsFor<typeof staffShellLoader>(requestFor("http://localhost/jobs", cookie)),
      ),
    );
    expect(bounced.headers.get("Location")).toBe("/company?returnTo=%2Fjobs");
    for (const path of ["/company", "/company/tell", "/org/ready"]) {
      const allowed = await staffShellLoader(
        argsFor<typeof staffShellLoader>(requestFor(`http://localhost${path}`, cookie)),
      );
      expect(allowed.shell.isAdmin).toBe(true);
    }
  });

  it("redirects new members from /company straight to /org/ready with their destination", async () => {
    const cookie = await staffCookie("member", { onboarded: false });
    const bounced = await redirectOf(
      staffShellLoader(
        argsFor<typeof staffShellLoader>(requestFor("http://localhost/company", cookie)),
      ),
    );
    expect(bounced.headers.get("Location")).toBe("/org/ready?returnTo=%2Fcompany");
    const tell = await redirectOf(
      staffShellLoader(
        argsFor<typeof staffShellLoader>(requestFor("http://localhost/company/tell", cookie)),
      ),
    );
    expect(tell.headers.get("Location")).toBe("/org/ready?returnTo=%2Fcompany%2Ftell");
  });

  it("forwards settings to the first step only and excludes home as a destination", async () => {
    const member = await staffCookie("member", { onboarded: false });
    const at = async (url: string, cookie: string) =>
      (
        await redirectOf(
          staffShellLoader(argsFor<typeof staffShellLoader>(requestFor(url, cookie))),
        )
      ).headers.get("Location");
    expect(await at("http://localhost/jobs?settings=account", member)).toBe(
      "/org/ready?settings=account&returnTo=%2Fjobs",
    );
    expect(await at("http://localhost/org?settings=account", member)).toBe(
      "/org/ready?settings=account",
    );
    const admin = await staffCookie("admin", { onboarded: false });
    expect(await at("http://localhost/jobs?settings=account", admin)).toBe(
      "/company?settings=account&returnTo=%2Fjobs",
    );
  });

  it("omits destinations from onboarded staff shell data", async () => {
    const cookie = await staffCookie("member");
    const data = await staffShellLoader(
      argsFor<typeof staffShellLoader>(
        requestFor("http://localhost/org/ready?returnTo=%2Fjobs", cookie),
      ),
    );
    expect(data.onboardingReturnTo).toBeNull();
  });

  it("allows approved .data paths and redirects others with 302 without loops", async () => {
    const cookie = await staffCookie("member", { onboarded: false });
    const allowed = await staffShellLoader(
      argsFor<typeof staffShellLoader>(requestFor("http://localhost/org/ready.data", cookie)),
    );
    expect(allowed.shell.onboarded).toBe(false);
    const bounced = await redirectOf(
      staffShellLoader(
        argsFor<typeof staffShellLoader>(
          requestFor("http://localhost/jobs.data?page=2&_routes=layouts%2Fstaff-shell", cookie),
        ),
      ),
    );
    // The document behind the data request rides along, never the fetch artifact.
    expect(bounced.headers.get("Location")).toBe("/org/ready?returnTo=%2Fjobs%3Fpage%3D2");
  });

  it("treats sessions without a membership row as onboarded to bypass the first visit", async () => {
    // `requireFullStaff` answers this session 403 (ADR-0185); the layout
    // loader still resolves beneath that ErrorBoundary, and reading the
    // missing row as onboarded keeps the refusal from becoming a redirect.
    const cookie = await staffCookie("member");
    await getDb().delete(orgMemberships).where(eq(orgMemberships.organizationId, organizationId));
    const data = await staffShellLoader(
      argsFor<typeof staffShellLoader>(requestFor("http://localhost/jobs", cookie)),
    );
    expect(data.shell.onboarded).toBe(true);
    expect(data.shell.isAdmin).toBe(false);
  });

  it("redirects new staff from / to /org with 302 and leaves onboarding to its loader", async () => {
    for (const role of ["member", "admin"] as const) {
      const cookie = await staffCookie(role, { onboarded: false });
      const forward = await redirectOf(
        homeLoader(argsFor<typeof homeLoader>(requestFor("http://localhost/", cookie))),
      );
      expect(forward.status, role).toBe(302);
      expect(forward.headers.get("Location"), role).toBe("/org");
    }
  });
});

describe("routing by role at /", () => {
  it("shows the landing page to anonymous visitors", async () => {
    const data = payloadOf(
      await homeLoader(argsFor<typeof homeLoader>(requestFor("http://localhost/"))),
    );
    expect(data).toEqual({ view: "landing", marketingSiteUrl: null });
  });

  it("shows the named candidate home for a candidate session alone", async () => {
    const cookie = await candidateCookie("New Candidate");
    const data = payloadOf(await candidateHomeAt("http://localhost/", cookie));
    // Candidate home returns additional data; assert only the shell name here.
    expect(data).toMatchObject({
      view: "candidate",
      shell: { name: "New Candidate" },
    });
  });

  it("redirects gated staff to /org without rendering the employer page or bypassing its checks", async () => {
    const cookie = await staffCookie();
    await setStaffTwoFactorRequirement(getDb(), { organizationId }, { required: true });
    const response = await redirectOf(
      homeLoader(argsFor<typeof homeLoader>(requestFor("http://localhost/", cookie))),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/org");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("preserves queries on a staff-only 302 no-store redirect to /org and shows candidate home for dual sessions", async () => {
    const staffOnly = await staffCookie();
    for (const [from, to] of [
      ["/", "/org"],
      ["/?a=1&settings=security", "/org?a=1&settings=security"],
      // A candidate-only tab is no candidate deep link on a staff-only visitor's bare `/`.
      ["/?settings=coordinator", "/org?settings=coordinator"],
      ["/?intent=register", "/org?intent=register"],
    ] as const) {
      const response = await redirectOf(
        homeLoader(argsFor<typeof homeLoader>(requestFor(`http://localhost${from}`, staffOnly))),
      );
      expect(response.status, from).toBe(302);
      expect(response.headers.get("Location"), from).toBe(to);
      expect(response.headers.get("Cache-Control"), from).toBe("no-store");
    }

    const both = `${await candidateCookie("Concurrent Candidate")}; ${staffOnly}`;
    const data = payloadOf(await candidateHomeAt("http://localhost/", both));
    expect(data).toMatchObject({ view: "candidate", shell: { name: "Concurrent Candidate" } });
    const withSettings = payloadOf(await candidateHomeAt("http://localhost/?settings=data", both));
    expect(withSettings.view).toBe("candidate");
  });

  it("strips only realm with 301 no-store whenever a candidate session exists", async () => {
    const candidate = await candidateCookie("Switch Candidate");
    const both = `${candidate}; ${await staffCookie()}`;
    for (const cookie of [candidate, both]) {
      for (const [from, to] of [
        ["/?realm=candidate", "/"],
        ["/?realm=candidate&settings=coordinator", "/?settings=coordinator"],
        ["/?a=1&realm=candidate&panel=x", "/?a=1&panel=x"],
        ["/?realm=staff", "/"],
      ] as const) {
        const response = await redirectOf(
          homeLoader(argsFor<typeof homeLoader>(requestFor(`http://localhost${from}`, cookie))),
        );
        expect(response.status, from).toBe(301);
        expect(response.headers.get("Location"), from).toBe(to);
        expect(response.headers.get("Cache-Control"), from).toBe("no-store");
      }
    }
  });

  it("omits _routes from redirects during client loader requests to /_.data", async () => {
    const dataUrl = (query: string) =>
      `http://localhost/_.data?${query}${query === "" ? "" : "&"}_routes=routes%2Fhome`;
    const candidate = await candidateCookie("Transition Candidate");
    for (const [query, to] of [
      ["realm=candidate", "/"],
      ["realm=candidate&settings=data", "/?settings=data"],
    ] as const) {
      const response = await redirectOf(
        homeLoader(argsFor<typeof homeLoader>(requestFor(dataUrl(query), candidate))),
      );
      expect(response.status, query).toBe(301);
      expect(response.headers.get("Location"), query).toBe(to);
    }
    const staffOnly = await staffCookie();
    for (const [query, to] of [
      ["", "/org"],
      ["settings=security", "/org?settings=security"],
    ] as const) {
      const response = await redirectOf(
        homeLoader(argsFor<typeof homeLoader>(requestFor(dataUrl(query), staffOnly))),
      );
      expect(response.status, query).toBe(302);
      expect(response.headers.get("Location"), query).toBe(to);
    }
    // A document request's own `_routes` is the visitor's parameter, not an artifact.
    const document = await redirectOf(
      homeLoader(argsFor<typeof homeLoader>(requestFor("http://localhost/?_routes=x", staffOnly))),
    );
    expect(document.headers.get("Location")).toBe("/org?_routes=x");
    // The register arm and the sign-in arm copy named parameters only.
    const entrance = await redirectOf(
      homeLoader(
        argsFor<typeof homeLoader>(requestFor(dataUrl("realm=candidate&intent=register"))),
      ),
    );
    expect(entrance.headers.get("Location")).toBe("/signin?intent=register");
  });

  it("uses the root page for settings return links on anonymous client loader requests", async () => {
    // The address-bar visitor and the in-app-link visitor land in the same
    // place after sign-in: the data URL's `_.data` and `_routes` are the
    // fetch's artifacts, not the document's.
    for (const [query, to] of [
      [
        "realm=candidate&settings=data&_routes=routes%2Fhome",
        "/signin?returnTo=%2F%3Frealm%3Dcandidate%26settings%3Ddata",
      ],
      [
        "settings=coordinator&_routes=routes%2Fhome",
        "/signin?returnTo=%2F%3Fsettings%3Dcoordinator",
      ],
    ] as const) {
      const response = await redirectOf(
        homeLoader(argsFor<typeof homeLoader>(requestFor(`http://localhost/_.data?${query}`))),
      );
      expect(response.status, query).toBe(302);
      expect(response.headers.get("Location"), query).toBe(to);
    }
  });

  it("redirects realm=candidate to /signin with 301 no-store without a candidate session even for staff", async () => {
    for (const cookie of [undefined, await staffCookie()]) {
      const response = await redirectOf(
        homeLoader(
          argsFor<typeof homeLoader>(requestFor("http://localhost/?realm=candidate", cookie)),
        ),
      );
      expect(response.status).toBe(301);
      expect(response.headers.get("Location")).toBe("/signin");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("redirects anonymous settings links and explicit candidate links without a candidate session to /signin with returnTo", async () => {
    // The settings deep-link rule precedes the bare realm switch: the
    // signed-out visitor gets the returnTo the plain `/?realm=candidate`
    // redirect never carries, so the modal reopens after sign-in.
    const pinned = await redirectOf(
      homeLoader(
        argsFor<typeof homeLoader>(
          requestFor("http://localhost/?realm=candidate&settings=data", await staffCookie()),
        ),
      ),
    );
    expect(pinned.status).toBe(302);
    expect(pinned.headers.get("Location")).toBe(
      "/signin?returnTo=%2F%3Frealm%3Dcandidate%26settings%3Ddata",
    );

    const bare = await redirectOf(
      homeLoader(argsFor<typeof homeLoader>(requestFor("http://localhost/?settings=coordinator"))),
    );
    expect(bare.status).toBe(302);
    expect(bare.headers.get("Location")).toBe("/signin?returnTo=%2F%3Fsettings%3Dcoordinator");
  });

  it("redirects anonymous registration to /signin?intent=register with locale and approved queries only", async () => {
    const response = await redirectOf(
      homeLoader(
        argsFor<typeof homeLoader>(
          requestFor("http://localhost/?intent=register&locale=en&ignored=1"),
        ),
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/signin?intent=register&locale=en");
    // Without the register arm, a locale hint alone keeps the landing page.
    const landing = payloadOf(
      await homeLoader(argsFor<typeof homeLoader>(requestFor("http://localhost/?locale=en"))),
    );
    expect(landing.view).toBe("landing");
  });

  it("preserves canonical locale=en from the candidate registration action", async () => {
    const response = await redirectOf(
      homeLoader(
        argsFor<typeof homeLoader>(
          requestFor(
            "http://localhost/?realm=candidate&intent=register&locale=en&ignored=1",
            await staffCookie(),
          ),
        ),
      ),
    );
    expect(response.status).toBe(301);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Location")).toBe("/signin?intent=register&locale=en");
  });

  it("drops unknown locales and unapproved candidate action parameters", async () => {
    const response = await redirectOf(
      homeLoader(
        argsFor<typeof homeLoader>(
          requestFor(
            "http://localhost/?realm=candidate&intent=register&locale=ko&ignored=1",
            await staffCookie(),
          ),
        ),
      ),
    );
    expect(response.headers.get("Location")).toBe("/signin?intent=register");
  });

  it("preserves only canonical locales for candidate login", async () => {
    const response = await redirectOf(
      homeLoader(
        argsFor<typeof homeLoader>(
          requestFor(
            "http://localhost/?realm=candidate&locale=ja&intent=unknown&ignored=1",
            await staffCookie(),
          ),
        ),
      ),
    );
    expect(response.headers.get("Location")).toBe("/signin?locale=ja");
  });
});

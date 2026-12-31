import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  createOrgSignupRequest,
  createStaffInvitation,
  getDb,
  legalAcceptances,
  listLegalAcceptancesForPerson,
  organizations,
  orgStaffInvitations,
  persons,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { loadEdition } from "@matchwire/edition";
import { resetEditionState } from "@matchwire/edition/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@sentry/react-router", () => sentry);

import * as Sentry from "@sentry/react-router";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as orgInviteAction } from "../routes/org-invite";
import {
  action as orgLegalNoticeAction,
  loader as orgLegalNoticeLoader,
} from "../routes/org-legal-notice";
import { loader as orgOnboardingLoader } from "../routes/org-onboarding";
import { requireStaffSession } from "../staff-session.server";
import { completeOrgSignupSubmission, resetOrgSignupRateLimiters } from "./org-signup.server";
import { acceptInvitation, signInStaff } from "./staff-actions.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * The staff realm's two entrances against the legal-consent ledger
 * (ADR-0201) at the real-DB seam: with documents configured, invitation
 * acceptance and org-signup completion ask for no consent and write no
 * row; the created person's FIRST gated GET stands on the consent face
 * `/org/legal-notice` (ahead of the account-state gates — the founder's
 * organization requires TOTP by default and the face still renders); the
 * face's ceremony appends one `revision_consent` row per document, realm
 * `staff`, and the destination's own gate then walks the person to
 * `/org/onboarding` when a setup step is still due. Unconfigured, nothing
 * of this exists.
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
  resetEditionState();
});
beforeEach(async () => {
  vi.clearAllMocks();
  resetOrgSignupRateLimiters();
  // Community boot — the org-signup completion announces to the edition's
  // after-commit hooks once its transaction has committed.
  resetEditionState();
  await loadEdition({ env: {} });
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Consent Test Ltd.", requireStaffTwoFactor: false })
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
  vi.unstubAllEnvs();
});

const TERMS_URL = "https://legal.example/terms";
const PRIVACY_URL = "https://legal.example/privacy";
const VERSION = "rev-initial";

function stubLegalEnv(): void {
  vi.stubEnv("MW_LEGAL_TERMS_URL", TERMS_URL);
  vi.stubEnv("MW_LEGAL_TERMS_VERSION", VERSION);
  vi.stubEnv("MW_LEGAL_PRIVACY_URL", PRIVACY_URL);
  vi.stubEnv("MW_LEGAL_PRIVACY_VERSION", VERSION);
}

const enRequest = (url: string, cookie?: string) =>
  new Request(url, {
    headers: cookie ? { "accept-language": "en", cookie } : { "accept-language": "en" },
  });

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Run a loader/action inside the real i18n middleware (getInstance(context)). */
async function runWithI18n<T>(
  request: Request,
  fn: (context: RouterContextProvider) => Promise<T>,
): Promise<T> {
  const context = new RouterContextProvider();
  let result!: T;
  await (
    i18nextMiddleware as unknown as (
      args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
  )({ request, context, params: {} }, async () => {
    result = await fn(context);
    return undefined;
  });
  return result;
}

const thrownBy = async (fn: () => Promise<unknown>): Promise<unknown> =>
  fn().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );

const locationOf = async (fn: () => Promise<unknown>): Promise<string | null> => {
  const thrown = await thrownBy(fn);
  expect(thrown).toBeInstanceOf(Response);
  return (thrown as Response).headers.get("location");
};

async function seedInvitation(email = `staff-${randomUUID()}@example.com`): Promise<string> {
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  return created.token;
}

async function personIdOf(email: string): Promise<string> {
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error(`no person for ${email}`);
  return person.id;
}

/** Invite + accept (no consent) + sign in: the invitee's first session. */
async function signedInInvitee(): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const token = await seedInvitation(email);
  const accepted = await acceptInvitation(enRequest("http://localhost/org/invite"), {
    token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return { cookie: cookieOf(signedIn.headers), personId: await personIdOf(email) };
}

/** Org-signup completion (no consent): the founder's first session, org 2FA default (required). */
async function signedInFounder(): Promise<{ cookie: string; personId: string }> {
  const email = `founder-${randomUUID()}@example.com`;
  let token = "";
  await createOrgSignupRequest(
    getDb(),
    { companyName: "Founder Corp", founderName: "Hana Founder", email, locale: "ja" },
    async (mail) => {
      token = mail.token;
    },
  );
  const result = await completeOrgSignupSubmission(
    enRequest("http://localhost/org/signup/verify"),
    {
      token,
      password: "founder-password-1",
      passwordConfirm: "founder-password-1",
    },
  );
  if (result.outcome !== "issued") throw new Error(`signup completion: ${result.outcome}`);
  return { cookie: cookieOf(result.headers), personId: await personIdOf(email) };
}

/** The hidden presented set the face's form carries: both kinds at `version`. */
const presented = (version: string) => [`terms:${version}`, `privacy:${version}`];

const loadOrgLegalNotice = (cookie: string, search = "") => {
  const request = enRequest(`http://localhost/org/legal-notice${search}`, cookie);
  return runWithI18n(request, (context) =>
    orgLegalNoticeLoader({ request, params: {}, context } as never),
  );
};

const postOrgLegalNotice = (
  cookie: string,
  fields: Record<string, string | string[]>,
  search = "",
) => {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const one of Array.isArray(value) ? value : [value]) body.append(key, one);
  }
  const request = new Request(`http://localhost/org/legal-notice${search}`, {
    method: "POST",
    headers: {
      cookie,
      "accept-language": "en",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });
  return runWithI18n(request, (context) =>
    orgLegalNoticeAction({ request, params: {}, context } as never),
  );
};

const loadOrgOnboarding = (cookie: string, search = "") => {
  const request = enRequest(`http://localhost/org/onboarding${search}`, cookie);
  return runWithI18n(request, (context) =>
    orgOnboardingLoader({ request, params: {}, context } as never),
  );
};

describe("creates accounts without requesting or recording consent (AC1)", () => {
  it("accepts an invitation without legalConsent even when configured, creating the account without ledger entries or Sentry calls", async () => {
    stubLegalEnv();
    const token = await seedInvitation();
    const accepted = await acceptInvitation(enRequest("http://localhost/org/invite"), {
      token,
      name: "Staff Member",
      password: "staff password 123",
    });
    expect(accepted.ok).toBe(true);
    expect(first(await t.db.select().from(orgStaffInvitations)).acceptedAt).not.toBeNull();
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("redirects a signed-in org-invite submission without legalConsent to /org for gating, with no 400 or ledger entry", async () => {
    stubLegalEnv();
    const token = await seedInvitation();
    const request = new Request(`http://localhost/org/invite?token=${encodeURIComponent(token)}`, {
      method: "POST",
      body: new URLSearchParams({ name: "Staff Member", password: "staff password 123" }),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "accept-language": "en",
      },
    });
    const result = await runWithI18n(request, (context) =>
      orgInviteAction({
        request,
        context,
        params: {},
      } as unknown as Parameters<typeof orgInviteAction>[0]),
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("location")).toBe("/org");
    // Signed in by the creation itself (D-214): the minted session's first
    // gated GET is what stands on the consent face.
    const cookie = cookieOf((result as Response).headers);
    expect(cookie).not.toBe("");
    const gated = await thrownBy(() =>
      requireStaffSession(enRequest("http://localhost/org", cookie)),
    );
    expect(gated).toBeInstanceOf(Response);
    expect((gated as Response).headers.get("location")).toBe("/org/legal-notice?returnTo=%2Forg");
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
  });

  it("issues a verified application without legalConsent even when configured, with no ledger entries or Sentry calls", async () => {
    stubLegalEnv();
    await signedInFounder();
    expect(await t.db.select().from(organizations)).toHaveLength(2); // seed org + issued org
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });
});

describe("requires initial consent on the first gated GET after creation (AC2)", () => {
  it("routes a new founder with mandatory 2FA to initial consent at /org/legal-notice even from /org/onboarding", async () => {
    stubLegalEnv();
    const { cookie } = await signedInFounder();
    expect(
      await locationOf(() => requireStaffSession(enRequest("http://localhost/org", cookie))),
    ).toBe("/org/legal-notice?returnTo=%2Forg");
    // The setup face keeps the legal gate live and sends the founder to the
    // consent face; its own path is fenced out of returnTo (no loop).
    expect(await locationOf(() => loadOrgOnboarding(cookie, "?returnTo=%2Fcompany"))).toBe(
      "/org/legal-notice",
    );
    // The consent face renders with TOTP registration still pending.
    const view = await loadOrgLegalNotice(cookie, "?returnTo=%2Forg");
    expect(view.mode).toBe("consent");
    expect(view.firstConsent).toBe(true);
    expect(view.metaTitle).toBe("Agreement required — matchwire");
    expect(view.summary).toBeNull();
    expect(view.effectiveDates).toEqual([]);
    expect(view.documents).toEqual([
      { kind: "terms", url: TERMS_URL, version: VERSION },
      { kind: "privacy", url: PRIVACY_URL, version: VERSION },
    ]);
  });

  it("routes an invited member to /org/legal-notice on the first gated GET after acceptance and sign-in", async () => {
    stubLegalEnv();
    const { cookie, personId } = await signedInInvitee();
    expect(await listLegalAcceptancesForPerson(getDb(), personId)).toHaveLength(0);
    expect(
      await locationOf(() => requireStaffSession(enRequest("http://localhost/org", cookie))),
    ).toBe("/org/legal-notice?returnTo=%2Forg");
    const view = await loadOrgLegalNotice(cookie);
    expect(view.mode).toBe("consent");
    expect(view.firstConsent).toBe(true);
  });
});

describe("records one consent per document and continues to the destination (AC3)", () => {
  it("records two staff revision_consent rows once for a founder, redirects to /org and gates access at /org/onboarding?returnTo=%2Fcompany", async () => {
    stubLegalEnv();
    const { cookie, personId } = await signedInFounder();
    const { calls, starts } = await observeAuth();
    const result = await postOrgLegalNotice(
      cookie,
      { legalConsent: "on", presented: presented(VERSION) },
      "?returnTo=%2Forg",
    );
    expect((result as Response).headers.get("location")).toBe("/org");
    const rows = await t.db
      .select({ acceptance: legalAcceptances })
      .from(legalAcceptances)
      .innerJoin(persons, eq(persons.subjectToken, legalAcceptances.personToken))
      .where(eq(persons.id, personId));
    const acceptances = rows.map((row) => row.acceptance);
    expect(acceptances).toHaveLength(2);
    for (const acceptance of acceptances) {
      expect(acceptance.realm).toBe("staff");
      expect(acceptance.entrance).toBe("revision_consent");
      expect(acceptance.documentVersion).toBe(VERSION);
      expect(acceptance.occurredAt).toBeInstanceOf(Date);
    }
    expect(acceptances.map((row) => [row.documentKind, row.documentUrl]).sort()).toEqual([
      ["privacy", PRIVACY_URL],
      ["terms", TERMS_URL],
    ]);
    // Consented: the destination's gate now asks for the TOTP registration.
    expect(
      await locationOf(() => requireStaffSession(enRequest("http://localhost/company", cookie))),
    ).toBe("/org/onboarding?returnTo=%2Fcompany");
    // A second POST records nothing more — the fold reads the person current.
    const again = await postOrgLegalNotice(cookie, {
      legalConsent: "on",
      presented: presented(VERSION),
    });
    expect((again as Response).headers.get("location")).toBe("/org");
    expect(await listLegalAcceptancesForPerson(getDb(), personId)).toHaveLength(2);
    expect(starts).toEqual([]);
    expect(calls).toEqual([]);
    // The consent face itself now redirects out instead of rendering.
    expect(await locationOf(() => loadOrgLegalNotice(cookie, "?returnTo=%2Forg"))).toBe("/org");
  });

  it("lets members proceed directly after consent when the organization does not require 2FA", async () => {
    stubLegalEnv();
    const { cookie, personId } = await signedInInvitee();
    const result = await postOrgLegalNotice(
      cookie,
      { legalConsent: "on", presented: presented(VERSION) },
      "?returnTo=%2Forg%2Fready",
    );
    expect((result as Response).headers.get("location")).toBe("/org/ready");
    expect(
      (await requireStaffSession(enRequest("http://localhost/org/ready", cookie))).personId,
    ).toBe(personId);
  });
});

describe("leaves no trace when unconfigured (AC6)", () => {
  it("accepts invitations without a checkbox, writes no ledger entries and allows the first gated GET", async () => {
    const { cookie, personId } = await signedInInvitee();
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
    expect((await requireStaffSession(enRequest("http://localhost/org", cookie))).personId).toBe(
      personId,
    );
    const face = await thrownBy(() => loadOrgLegalNotice(cookie));
    expect((face as Response).status).toBe(404);
  });
});

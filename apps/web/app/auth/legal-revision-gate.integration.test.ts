import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  interests,
  jobs,
  legalAcceptances,
  organizations,
  persons,
  provisionStaffSsoIdentity,
  recordLegalAcceptance,
  staffAuthAccounts,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Passthrough mock counting the gate's ledger reads: AC3's "zero database
// reads while unconfigured" is a claim about an ABSENCE, so it needs a
// counter, not just a green result.
const ledgerReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  return {
    ...actual,
    listLegalAcceptancesForPerson: (async (
      ...args: Parameters<typeof actual.listLegalAcceptancesForPerson>
    ) => {
      ledgerReads.count += 1;
      return await actual.listLegalAcceptancesForPerson(...args);
    }) satisfies typeof actual.listLegalAcceptancesForPerson,
  };
});

import { listLegalAcceptancesForPerson } from "@matchwire/db";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { requireCandidateSession } from "../session.server";
import { requireStaffSession } from "../staff-session.server";
import { action as legalNoticeAction, loader as legalNoticeLoader } from "../routes/legal-notice";
import { loader as orgLegalNoticeLoader } from "../routes/org-legal-notice";
import { loader as orgOnboardingLoader } from "../routes/org-onboarding";
import { loader as searchJobLoader } from "../routes/search-job";
import { signUpCandidate } from "./candidate-actions.server";
import { legalRevisionActionResult } from "./legal-revision-route.server";
import { pendingLegalRevision } from "./legal-revision.server";
import { acceptInvitation, signInStaff } from "./staff-actions.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const TERMS_URL = "https://legal.example/terms";
const PRIVACY_URL = "https://legal.example/privacy";

let t: TestDb;
let previousUrl: string | undefined;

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
  // Pin the whole contract explicitly empty (ADR-0125), then let each test
  // configure its own slice.
  for (const key of [
    "MW_LEGAL_TERMS_URL",
    "MW_LEGAL_TERMS_VERSION",
    "MW_LEGAL_TERMS_RECONSENT",
    "MW_LEGAL_TERMS_EFFECTIVE_DATE",
    "MW_LEGAL_PRIVACY_URL",
    "MW_LEGAL_PRIVACY_VERSION",
    "MW_LEGAL_PRIVACY_RECONSENT",
    "MW_LEGAL_PRIVACY_EFFECTIVE_DATE",
    "MW_LEGAL_REVISION_SUMMARY",
  ]) {
    vi.stubEnv(key, "");
  }
  ledgerReads.count = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Configure both documents at one version (after the fixtures exist). */
function configureDocuments(version: string): void {
  vi.stubEnv("MW_LEGAL_TERMS_URL", TERMS_URL);
  vi.stubEnv("MW_LEGAL_TERMS_VERSION", version);
  vi.stubEnv("MW_LEGAL_PRIVACY_URL", PRIVACY_URL);
  vi.stubEnv("MW_LEGAL_PRIVACY_VERSION", version);
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Sign up one candidate under the CURRENT env (unconfigured in beforeEach). */
async function signedInCandidate(): Promise<{ cookie: string; personId: string }> {
  const email = `legal-cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password: "correct horse battery" },
  );
  const hasSignUpFailed = !("ok" in result && result.ok);
  if (hasSignUpFailed) throw new Error("sign-up failed");
  const person = (await t.db.select().from(persons).where(eq(persons.email, email))).at(-1);
  if (person === undefined) throw new Error("sign-up anchored no person");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

/** Invite + accept + sign in one staff member (2FA not required unless asked). */
async function signedInStaff(
  requireStaffTwoFactor = false,
): Promise<{ cookie: string; personId: string }> {
  const organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Revision Test Ltd.", requireStaffTwoFactor })
      .returning(),
  ).id;
  const inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
  const email = `legal-staff-${randomUUID()}@example.com`;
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

/**
 * Mirror bootstrap-admin's direct inserts (requirePasswordChange=true), then
 * sign in — the CLI-created account whose first gated GET used to be the
 * password change.
 */
async function signedInBootstrapStaff(): Promise<{ cookie: string; personId: string }> {
  const organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Initial Password Ltd.", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  const email = `legal-bootstrap-${randomUUID()}@example.com`;
  const password = "bootstrap initial 12";
  const personId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Bootstrap Admin",
        email,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Bootstrap Admin" } },
      })
      .returning(),
  ).id;
  const staffUser = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        organizationId,
        personId,
        name: "Bootstrap Admin",
        email,
        emailVerified: true,
        requirePasswordChange: true,
      })
      .returning(),
  );
  await t.db.insert(staffAuthAccounts).values({
    userId: staffUser.id,
    accountId: staffUser.id,
    providerId: "credential",
    password: await hashPassword(password),
  });
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("bootstrap staff sign-in failed");
  return { cookie: cookieOf(signedIn.headers), personId };
}

/** Append a ceremony at `version` the way the entrances would have. */
async function recordAt(personId: string, version: string): Promise<void> {
  await recordLegalAcceptance(getDb(), {
    personId,
    realm: "candidate",
    entrance: "email",
    documents: [
      { kind: "terms", version, url: TERMS_URL },
      { kind: "privacy", version, url: PRIVACY_URL },
    ],
  });
}

/** The person's stored rows: the receipt, with the realm, the entrance and the document URL. */
async function storedAcceptances(personId: string) {
  const rows = await t.db
    .select({ acceptance: legalAcceptances })
    .from(legalAcceptances)
    .innerJoin(persons, eq(persons.subjectToken, legalAcceptances.personToken))
    .where(eq(persons.id, personId));
  return rows.map((row) => row.acceptance);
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

const noticeGet = (cookie: string, search = "") =>
  new Request(`http://localhost/legal-notice${search}`, {
    headers: { cookie, "accept-language": "en" },
  });

/** The hidden presented set the face's form carries (R7): both kinds at `version`. */
const presented = (version: string) => [`terms:${version}`, `privacy:${version}`];

const noticePost = (cookie: string, fields: Record<string, string | string[]>, search = "") => {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const one of Array.isArray(value) ? value : [value]) body.append(key, one);
  }
  return new Request(`http://localhost/legal-notice${search}`, {
    method: "POST",
    headers: {
      cookie,
      "accept-language": "en",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });
};

const loadNotice = (cookie: string, search = "") =>
  runWithI18n(noticeGet(cookie, search), (context) =>
    legalNoticeLoader({ request: noticeGet(cookie, search), params: {}, context } as never),
  );

const postNotice = (cookie: string, fields: Record<string, string | string[]>, search = "") =>
  runWithI18n(noticePost(cookie, fields, search), (context) =>
    legalNoticeAction({
      request: noticePost(cookie, fields, search),
      params: {},
      context,
    } as never),
  );

const thrownBy = async (fn: () => Promise<unknown>): Promise<unknown> =>
  fn().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );

describe("pendingLegalRevision — the gate predicate (AC1/AC3)", () => {
  it("returns null without reading the ledger when unconfigured (AC3a)", async () => {
    const { personId } = await signedInCandidate();
    ledgerReads.count = 0;
    expect(await pendingLegalRevision(personId)).toBeNull();
    expect(ledgerReads.count).toBe(0);
  });

  it("current-version records → null; a version change → stale set + notice mode (AC1a)", async () => {
    const { personId } = await signedInCandidate();
    await recordAt(personId, "rev-1");
    configureDocuments("rev-1");
    expect(await pendingLegalRevision(personId)).toBeNull();
    configureDocuments("rev-2");
    const pending = await pendingLegalRevision(personId);
    expect(pending?.mode).toBe("notice");
    expect(pending?.firstConsent).toBe(false);
    expect(pending?.stale.map((d) => [d.kind, d.version, d.url])).toEqual([
      ["terms", "rev-2", TERMS_URL],
      ["privacy", "rev-2", PRIVACY_URL],
    ]);
  });

  it("no record at all → consent mode + first-consent arm (every fresh creation)", async () => {
    const { personId } = await signedInCandidate();
    configureDocuments("rev-1");
    const pending = await pendingLegalRevision(personId);
    expect(pending?.mode).toBe("consent");
    expect(pending?.firstConsent).toBe(true);
  });

  it("a RECONSENT-flagged revision → consent mode even over an older record", async () => {
    const { personId } = await signedInCandidate();
    await recordAt(personId, "rev-1");
    configureDocuments("rev-2");
    vi.stubEnv("MW_LEGAL_PRIVACY_RECONSENT", "true");
    const pending = await pendingLegalRevision(personId);
    expect(pending?.mode).toBe("consent");
    expect(pending?.firstConsent).toBe(false);
  });
});

describe("session gate redirects (AC1/AC2)", () => {
  it("stops a new candidate with an empty ledger at /legal-notice on the first gated GET until consent", async () => {
    // Created under the CONFIGURED env — the registration form asked for
    // nothing, and the hook wrote nothing.
    configureDocuments("rev-1");
    const { cookie, personId } = await signedInCandidate();
    expect(await listLegalAcceptancesForPerson(getDb(), personId)).toHaveLength(0);
    for (const [path, expected] of [
      ["/", "/legal-notice?returnTo=%2F"],
      ["/profile", "/legal-notice?returnTo=%2Fprofile"],
      ["/conditions", "/legal-notice?returnTo=%2Fconditions"],
      ["/ready", "/legal-notice?returnTo=%2Fready"],
      ["/search", "/legal-notice?returnTo=%2Fsearch"],
      ["/oauth/consent?client_id=x", "/legal-notice?returnTo=%2Foauth%2Fconsent%3Fclient_id%3Dx"],
      // The sheet's own path is restorable (a signed-out arrival comes back
      // to it); the sheet's loader collapses it to /profile after consent.
      ["/security-setup", "/legal-notice?returnTo=%2Fsecurity-setup"],
    ] as const) {
      const thrown = await thrownBy(() =>
        requireCandidateSession(new Request(`http://localhost${path}`, { headers: { cookie } })),
      );
      expect(thrown, path).toBeInstanceOf(Response);
      expect((thrown as Response).headers.get("location"), path).toBe(expected);
    }
    // Unconfigured, the same fresh person walks straight through.
    vi.stubEnv("MW_LEGAL_TERMS_URL", "");
    vi.stubEnv("MW_LEGAL_PRIVACY_URL", "");
    expect(
      (
        await requireCandidateSession(
          new Request("http://localhost/profile", { headers: { cookie } }),
        )
      ).personId,
    ).toBe(personId);
  });

  it("requireCandidateSession bounces a stale person to /legal-notice with returnTo, and skipLegalGate does not", async () => {
    const { cookie, personId } = await signedInCandidate();
    await recordAt(personId, "rev-1");
    configureDocuments("rev-2");
    const request = new Request("http://localhost/profile?tab=x", { headers: { cookie } });
    const thrown = await thrownBy(() => requireCandidateSession(request));
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("location")).toBe(
      "/legal-notice?returnTo=%2Fprofile%3Ftab%3Dx",
    );
    // The face's own gate passes — the redirect loop cannot close on itself.
    const session = await requireCandidateSession(request, { skipLegalGate: true });
    expect(session.personId).toBe(personId);
    // Satisfied person passes the full gate.
    configureDocuments("rev-1");
    expect((await requireCandidateSession(request)).personId).toBe(personId);
  });
});

describe("the notice routes (AC1b/AC2/AC3b)", () => {
  it("returns 404 on both pages when unconfigured (AC3b)", async () => {
    const candidate = await signedInCandidate();
    const staff = await signedInStaff();
    const candidateThrown = await thrownBy(() => loadNotice(candidate.cookie));
    expect((candidateThrown as Response).status).toBe(404);
    const orgRequest = new Request("http://localhost/org/legal-notice", {
      headers: { cookie: staff.cookie },
    });
    const staffThrown = await thrownBy(() =>
      runWithI18n(orgRequest, (context) =>
        orgLegalNoticeLoader({ request: orgRequest, params: {}, context } as never),
      ),
    );
    expect((staffThrown as Response).status).toBe(404);
  });

  it("notice mode: the loader RENDERS (no redirect loop), the confirm POST appends revision_notice rows, the gate opens, and the face redirects out (AC1b)", async () => {
    const { cookie, personId } = await signedInCandidate();
    await recordAt(personId, "rev-1");
    configureDocuments("rev-2");
    vi.stubEnv("MW_LEGAL_TERMS_EFFECTIVE_DATE", "rev-2-effective-note");
    vi.stubEnv("MW_LEGAL_REVISION_SUMMARY", "We revised Article 17.");

    // Loop absence, pinned directly: while stale, the loader renders data.
    const view = await loadNotice(cookie, "?returnTo=%2Fprofile");
    expect(view.mode).toBe("notice");
    expect(view.firstConsent).toBe(false);
    expect(view.documents).toEqual([
      { kind: "terms", url: TERMS_URL, version: "rev-2" },
      { kind: "privacy", url: PRIVACY_URL, version: "rev-2" },
    ]);
    expect(view.metaTitle).toBe("Terms of Service and Privacy Policy revised — matchwire");
    expect(view.effectiveDates).toEqual([{ kind: "terms", date: "rev-2-effective-note" }]);
    expect(view.summary).toBe("We revised Article 17.");

    // Confirm: no checkbox needed in notice mode; returnTo is consumed.
    const result = await postNotice(
      cookie,
      { presented: presented("rev-2") },
      "?returnTo=%2Fprofile",
    );
    expect((result as Response).headers.get("location")).toBe("/profile");
    const events = await storedAcceptances(personId);
    expect(events.filter((e) => e.entrance === "revision_notice")).toHaveLength(2);
    expect(await pendingLegalRevision(personId)).toBeNull();

    // The completion surface now redirects out instead of rendering.
    const after = await thrownBy(() => loadNotice(cookie, "?returnTo=%2Fprofile"));
    expect((after as Response).headers.get("location")).toBe("/profile");
  });

  it("sends first consent through /security-setup with returnTo and records revision_consent per document, while renewed consent goes straight to the destination", async () => {
    const { cookie, personId } = await signedInCandidate();
    configureDocuments("rev-1");
    const { calls, starts } = await observeAuth();
    // Bare (no returnTo): the sheet, which itself defaults to /profile.
    const bare = await postNotice(cookie, { legalConsent: "on", presented: presented("rev-1") });
    expect((bare as Response).headers.get("location")).toBe("/security-setup");
    const events = await storedAcceptances(personId);
    expect(events.map((e) => [e.documentKind, e.entrance]).sort()).toEqual([
      ["privacy", "revision_consent"],
      ["terms", "revision_consent"],
    ]);
    expect(await pendingLegalRevision(personId)).toBeNull();
    // A second POST records nothing more — the fold reads the person current.
    const again = await postNotice(cookie, { legalConsent: "on", presented: presented("rev-1") });
    expect((again as Response).headers.get("location")).toBe(CANDIDATE_HOME_HREF);
    expect(await listLegalAcceptancesForPerson(getDb(), personId)).toHaveLength(2);

    expect(calls).toEqual([]);
    expect(starts).toEqual([]);
    // With a deep link: the sheet CARRIES it — its own path included (the
    // sheet's loader collapses that one); a refused value (another realm's
    // path, a foreign origin) degrades to the bare sheet.
    const deep = await signedInCandidate();
    const jobPath = "/search/00000000-0000-4000-8000-0000000000ab";
    const carried = await postNotice(
      deep.cookie,
      { legalConsent: "on", presented: presented("rev-1") },
      `?returnTo=${encodeURIComponent(jobPath)}`,
    );
    expect((carried as Response).headers.get("location")).toBe(
      `/security-setup?returnTo=${encodeURIComponent(jobPath)}`,
    );
    const self = await signedInCandidate();
    const carriedSelf = await postNotice(
      self.cookie,
      { legalConsent: "on", presented: presented("rev-1") },
      "?returnTo=%2Fsecurity-setup",
    );
    expect((carriedSelf as Response).headers.get("location")).toBe(
      "/security-setup?returnTo=%2Fsecurity-setup",
    );
    for (const refused of ["%2Forg%2Fjobs", "%2F%2Fevil.example"]) {
      const other = await signedInCandidate();
      const result = await postNotice(
        other.cookie,
        { legalConsent: "on", presented: presented("rev-1") },
        `?returnTo=${refused}`,
      );
      expect((result as Response).headers.get("location"), refused).toBe("/security-setup");
    }

    // A REVISION consent (rows exist) resumes the destination directly.
    const revised = await signedInCandidate();
    await recordAt(revised.personId, "rev-0");
    vi.stubEnv("MW_LEGAL_TERMS_RECONSENT", "true");
    const prior = [calls.length, starts.length];
    const direct = await postNotice(
      revised.cookie,
      { legalConsent: "on", presented: presented("rev-1") },
      "?returnTo=%2Fprofile",
    );
    expect((direct as Response).headers.get("location")).toBe("/profile");
    expect([calls.length, starts.length]).toEqual(prior);
  });

  it("first consent: the loader draws the first arm — no summary band and no effective dates even when env has them", async () => {
    const { cookie } = await signedInCandidate();
    configureDocuments("rev-1");
    vi.stubEnv("MW_LEGAL_TERMS_EFFECTIVE_DATE", "rev-1-effective-note");
    vi.stubEnv("MW_LEGAL_REVISION_SUMMARY", "We revised Article 17.");
    const view = await loadNotice(cookie, "?returnTo=%2Fprofile");
    expect(view.firstConsent).toBe(true);
    expect(view.mode).toBe("consent");
    expect(view.metaTitle).toBe("Agreement required — matchwire");
    expect(view.summary).toBeNull();
    expect(view.effectiveDates).toEqual([]);
    expect(view.documents.map((d) => d.version)).toEqual(["rev-1", "rev-1"]);
  });

  it("consent mode: an unchecked POST is a 400 that records NOTHING and the gate still bounces; the checked POST appends revision_consent rows with the receipt shape (AC2)", async () => {
    const { cookie, personId } = await signedInCandidate();
    await recordAt(personId, "rev-1");
    configureDocuments("rev-2");
    vi.stubEnv("MW_LEGAL_TERMS_RECONSENT", "true");

    const before = new Date();
    const refused = await postNotice(cookie, { presented: presented("rev-2") });
    const payload = refused as {
      init?: { status?: number };
      data?: { error?: string; cause?: string };
    };
    expect(payload.init?.status).toBe(400);
    expect(payload.data?.cause).toBe("unchecked");
    expect(payload.data?.error).toBe("Check the box to continue.");
    expect(
      (await storedAcceptances(personId)).filter((e) => e.entrance.startsWith("revision")),
    ).toHaveLength(0);
    // Still gated: a gated GET keeps bouncing to the face (rows unchanged).
    const gated = await thrownBy(() =>
      requireCandidateSession(new Request("http://localhost/profile", { headers: { cookie } })),
    );
    expect((gated as Response).headers.get("location")).toBe("/legal-notice?returnTo=%2Fprofile");

    const accepted = await postNotice(cookie, {
      legalConsent: "on",
      presented: presented("rev-2"),
    });
    expect((accepted as Response).headers.get("location")).toBe(CANDIDATE_HOME_HREF);
    const after = new Date();
    const events = (await storedAcceptances(personId)).filter(
      (e) => e.entrance === "revision_consent",
    );
    // The receipt: who (person join via the read), when, which document.
    expect(events.map((e) => [e.documentKind, e.documentVersion, e.documentUrl]).sort()).toEqual([
      ["privacy", "rev-2", PRIVACY_URL],
      ["terms", "rev-2", TERMS_URL],
    ]);
    for (const event of events) {
      expect(event.occurredAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(event.occurredAt.getTime()).toBeLessThanOrEqual(after.getTime());
    }
    expect(await pendingLegalRevision(personId)).toBeNull();
  });

  it("returns 409 without writing if stale revisions changed since display, otherwise records consent and redirects", async () => {
    const { cookie, personId } = await signedInCandidate();
    await recordAt(personId, "rev-1");
    configureDocuments("rev-2");
    vi.stubEnv("MW_LEGAL_TERMS_RECONSENT", "true");
    const rows = async () =>
      (await storedAcceptances(personId)).filter((e) => e.entrance.startsWith("revision"));

    // The face was drawn at rev-2 … and the operator moved to rev-3 while
    // it was open: the checked POST carries rev-2, the stale set says rev-3.
    configureDocuments("rev-3");
    const raced = (await postNotice(cookie, {
      legalConsent: "on",
      presented: presented("rev-2"),
    })) as { init?: { status?: number }; data?: { error?: string; cause?: string } };
    expect(raced.init?.status).toBe(409);
    expect(raced.data?.cause).toBe("revised");
    expect(raced.data?.error).toBe(
      "The documents were revised while this page was open. Review the latest documents and agree again.",
    );
    expect(await rows()).toHaveLength(0);
    // A POST carrying no presented set at all (a form that never came from
    // this face) is the same refusal, and so is a partial set.
    const bare = (await postNotice(cookie, { legalConsent: "on" })) as {
      init?: { status?: number };
    };
    expect(bare.init?.status).toBe(409);
    const partial = (await postNotice(cookie, {
      legalConsent: "on",
      presented: ["terms:rev-3"],
    })) as { init?: { status?: number } };
    expect(partial.init?.status).toBe(409);
    expect(await rows()).toHaveLength(0);
    // The empty box outranks nothing: a stale presented set is a 409 even
    // with the box empty (the person must see the latest rows first).
    const racedUnchecked = (await postNotice(cookie, { presented: presented("rev-2") })) as {
      init?: { status?: number };
    };
    expect(racedUnchecked.init?.status).toBe(409);
    // Still gated, the loader redraws the latest rows for the redo.
    const redrawn = await loadNotice(cookie);
    expect(redrawn.documents.map((d) => d.version)).toEqual(["rev-3", "rev-3"]);

    // The redo: the presented set now matches → the ceremony records rev-3.
    const accepted = await postNotice(cookie, {
      legalConsent: "on",
      presented: presented("rev-3"),
    });
    expect((accepted as Response).headers.get("location")).toBe(CANDIDATE_HOME_HREF);
    const events = await rows();
    expect(events.map((e) => [e.documentKind, e.documentVersion]).sort()).toEqual([
      ["privacy", "rev-3"],
      ["terms", "rev-3"],
    ]);
    expect(events.every((e) => e.entrance === "revision_consent")).toBe(true);
    expect(await pendingLegalRevision(personId)).toBeNull();
  });
});

describe("passes the inner returnTo to sign-in when a session expires during legal review", () => {
  it("redirects unauthenticated GET and POST to /signin with a valid inner returnTo, drops absent, cross-realm and nested targets and checks configuration first", async () => {
    // Unconfigured: the page does not exist — 404 BEFORE any session reading,
    // signed-out included (the order is unchanged).
    const unconfigured = await thrownBy(() => loadNotice("", "?returnTo=%2Fsearch%2Fx"));
    expect((unconfigured as Response).status).toBe(404);

    configureDocuments("rev-1");
    const get = await thrownBy(() => loadNotice("", "?returnTo=%2Fsearch%2Fx"));
    expect((get as Response).status).toBe(302);
    // The entrance reads the cause too (`error=session_expired`, D-082).
    expect((get as Response).headers.get("location")).toBe(
      "/signin?returnTo=%2Fsearch%2Fx&error=session_expired",
    );
    // The consent form posted after the session expired: the same location
    // (the inner GET destination resumes, never the POST target).
    const post = await thrownBy(() =>
      postNotice("", { legalConsent: "on" }, "?returnTo=%2Fsearch%2Fx"),
    );
    expect((post as Response).status).toBe(302);
    expect((post as Response).headers.get("location")).toBe(
      "/signin?returnTo=%2Fsearch%2Fx&error=session_expired",
    );
    for (const search of [
      "",
      "?returnTo=%2Forg%2Fjobs",
      "?returnTo=%2Flegal-notice%3FreturnTo%3D%252Fsearch%252Fx",
      "?returnTo=%2F%2Fevil.example",
    ]) {
      const refused = await thrownBy(() => loadNotice("", search));
      expect((refused as Response).headers.get("location")).toBe("/signin?error=session_expired");
    }
    // No ceremony was recorded by any of the signed-out requests.
    expect(await t.db.select().from(persons)).toHaveLength(0);
  });

  it("keeps the staff redirect at /org/signin without a session (Q1 default)", async () => {
    configureDocuments("rev-1");
    const orgRequest = new Request("http://localhost/org/legal-notice?returnTo=%2Fjobs");
    const thrown = await thrownBy(() =>
      runWithI18n(orgRequest, (context) =>
        orgLegalNoticeLoader({ request: orgRequest, params: {}, context } as never),
      ),
    );
    expect((thrown as Response).headers.get("location")).toBe("/org/signin");
  });

  it("returns to the same job after renewed consent from /search/<jobId> with one revision_consent event and no interest rows", async () => {
    const { cookie, personId } = await signedInCandidate();
    await recordAt(personId, "rev-1");
    configureDocuments("rev-2");
    vi.stubEnv("MW_LEGAL_TERMS_RECONSENT", "true");
    const organizationId = first(
      await t.db.insert(organizations).values({ name: "Hiring Organization" }).returning(),
    ).id;
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding Engineer",
            description: "Build the marketplace.",
            hiringOrganization: { name: "Hiring Organization" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;

    // The job page's own gate redirects to the page with the job as returnTo.
    const jobRequest = new Request(`http://localhost/search/${jobId}`, {
      headers: { cookie, "accept-language": "en" },
    });
    const gated = await thrownBy(() =>
      runWithI18n(jobRequest, (context) =>
        searchJobLoader({ request: jobRequest, params: { jobId }, context } as never),
      ),
    );
    const encodedJob = encodeURIComponent(`/search/${jobId}`);
    expect((gated as Response).headers.get("location")).toBe(
      `/legal-notice?returnTo=${encodedJob}`,
    );

    // The ceremony is the person's explicit POST; it resumes the same job.
    const accepted = await postNotice(
      cookie,
      { legalConsent: "on", presented: presented("rev-2") },
      `?returnTo=${encodedJob}`,
    );
    expect((accepted as Response).headers.get("location")).toBe(`/search/${jobId}`);
    const events = (await storedAcceptances(personId)).filter(
      (e) => e.entrance === "revision_consent",
    );
    // One ceremony over the two configured documents — exactly one round.
    expect(events.map((e) => e.documentKind).sort()).toEqual(["privacy", "terms"]);
    expect(await pendingLegalRevision(personId)).toBeNull();
    // The walk wrote no interest: the GET restores a page, never a stance.
    expect(await t.db.select().from(interests)).toHaveLength(0);
  });
});

describe("IdP-provisioned first-consent confluence (AC5)", () => {
  it("an SSO-provisioned person has row zero → consent mode; the face's ceremony appends revision_consent and opens the gate", async () => {
    const organizationId = first(
      await t.db.insert(organizations).values({ name: "SSO Ltd." }).returning(),
    ).id;
    const provisioned = await provisionStaffSsoIdentity(getDb(), {
      organizationId,
      email: `sso-${randomUUID()}@example.com`,
      name: "SSO Person",
    });
    configureDocuments("rev-1");
    const pending = await pendingLegalRevision(provisioned.personId);
    expect(pending?.mode).toBe("consent");
    expect(pending?.firstConsent).toBe(true);

    // The staff face's action body over that person (the session cookie is
    // the SSO callback's own; the ceremony below is what it protects).
    const request = new Request("http://localhost/org/legal-notice", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "accept-language": "en" },
      body: new URLSearchParams([
        ["legalConsent", "on"],
        ...presented("rev-1").map((value) => ["presented", value] as [string, string]),
      ]),
    });
    const result = await runWithI18n(request, (context) =>
      legalRevisionActionResult("staff", { personId: provisioned.personId }, request, context),
    );
    expect((result as Response).headers.get("location")).toBe("/org");
    const events = await storedAcceptances(provisioned.personId);
    expect(events.map((e) => e.entrance)).toEqual(["revision_consent", "revision_consent"]);
    expect(events.every((e) => e.realm === "staff")).toBe(true);
    expect(await pendingLegalRevision(provisioned.personId)).toBeNull();
  });
});

describe("staff legal consent precedes initial password and 2FA setup", () => {
  const gated = (cookie: string, path = "/jobs") =>
    new Request(`http://localhost${path}`, { headers: { cookie, "accept-language": "en" } });
  const locationOf = async (fn: () => Promise<unknown>): Promise<string | null> => {
    const thrown = await thrownBy(fn);
    expect(thrown).toBeInstanceOf(Response);
    return (thrown as Response).headers.get("location");
  };
  /** The consent face's own gate options: it renders before any account setup. */
  const FACE_GATE = { skipLegalGate: true, skipPasswordChangeGate: true, skipTwoFactorGate: true };
  /** The staff face's consent POST over `personId` (the IdP-provisioned shape above). */
  async function consentAsStaff(personId: string, version: string): Promise<void> {
    const request = new Request("http://localhost/org/legal-notice", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "accept-language": "en" },
      body: new URLSearchParams([
        ["legalConsent", "on"],
        ...presented(version).map((value) => ["presented", value] as [string, string]),
      ]),
    });
    const result = await runWithI18n(request, (context) =>
      legalRevisionActionResult("staff", { personId }, request, context),
    );
    expect((result as Response).headers.get("location")).toBe("/org");
  }
  const loadOrgOnboarding = (cookie: string, search: string) => {
    const request = new Request(`http://localhost/org/onboarding${search}`, {
      headers: { cookie, "accept-language": "en" },
    });
    return runWithI18n(request, (context) =>
      orgOnboardingLoader({ request, params: {}, context } as never),
    );
  };

  it("(a) requires consent before password setup for new CLI staff, skips the legal gate with skipLegalGate and permits the consent page", async () => {
    const { cookie, personId } = await signedInBootstrapStaff();
    configureDocuments("rev-1");
    expect(await locationOf(() => requireStaffSession(gated(cookie)))).toBe(
      "/org/legal-notice?returnTo=%2Fjobs",
    );
    expect(
      await locationOf(() => requireStaffSession(gated(cookie), { skipLegalGate: true })),
    ).toBe("/org/onboarding?returnTo=%2Fjobs");
    expect((await requireStaffSession(gated(cookie), FACE_GATE)).personId).toBe(personId);
    // /org/onboarding itself keeps the legal gate live: its loader sends the
    // person to the consent face. Its own path is fenced out of returnTo,
    // so the location is the bare face (no loop, no parked continuation).
    expect(await locationOf(() => loadOrgOnboarding(cookie, "?returnTo=%2Fjobs"))).toBe(
      "/org/legal-notice",
    );
    await consentAsStaff(personId, "rev-1");
    expect(await locationOf(() => requireStaffSession(gated(cookie)))).toBe(
      "/org/onboarding?returnTo=%2Fjobs",
    );
  });

  it("(b) shows first consent before setup for non-SSO staff at organizations requiring 2FA", async () => {
    const { cookie, personId } = await signedInStaff(true);
    configureDocuments("rev-1");
    expect(await listLegalAcceptancesForPerson(getDb(), personId)).toHaveLength(0);
    expect(await locationOf(() => requireStaffSession(gated(cookie, "/company")))).toBe(
      "/org/legal-notice?returnTo=%2Fcompany",
    );
    expect(
      await locationOf(() =>
        requireStaffSession(gated(cookie, "/company"), { skipLegalGate: true }),
      ),
    ).toBe("/org/onboarding?returnTo=%2Fcompany");
    expect(await locationOf(() => loadOrgOnboarding(cookie, "?returnTo=%2Fcompany"))).toBe(
      "/org/legal-notice",
    );
    // The face renders (no redirect) with TOTP registration still pending.
    const faceRequest = new Request("http://localhost/org/legal-notice?returnTo=%2Fcompany", {
      headers: { cookie, "accept-language": "en" },
    });
    const view = await runWithI18n(faceRequest, (context) =>
      orgLegalNoticeLoader({ request: faceRequest, params: {}, context } as never),
    );
    expect(view.mode).toBe("consent");
    expect(view.firstConsent).toBe(true);
    expect(view.metaTitle).toBe("Agreement required — matchwire");
    await consentAsStaff(personId, "rev-1");
    const events = await storedAcceptances(personId);
    expect(events.map((e) => [e.documentKind, e.entrance, e.realm]).sort()).toEqual([
      ["privacy", "revision_consent", "staff"],
      ["terms", "revision_consent", "staff"],
    ]);
    // Consented: the destination's gate now asks for the TOTP registration.
    expect(await locationOf(() => requireStaffSession(gated(cookie, "/company")))).toBe(
      "/org/onboarding?returnTo=%2Fcompany",
    );
  });

  it("(c) requires only consent for new SSO staff and delegates 2FA to the IdP when skipLegalGate is set", async () => {
    const organizationId = first(
      await t.db
        .insert(organizations)
        .values({ name: "SSO Order Ltd.", requireStaffTwoFactor: true })
        .returning(),
    ).id;
    const email = `sso-order-${randomUUID()}@example.com`;
    const provisioned = await provisionStaffSsoIdentity(getDb(), {
      organizationId,
      email,
      name: "SSO Person",
    });
    configureDocuments("rev-1");
    // The SSO callback's own session, as the realm-branch loaders hand it in.
    const session = {
      personId: provisioned.personId,
      organizationId,
      authUserId: "sso-auth-user",
      email,
      twoFactorEnabled: false,
      ssoAuthenticated: true,
      requirePasswordChange: false,
    };
    const request = new Request("http://localhost/jobs");
    expect(await locationOf(() => requireStaffSession(request, { session }))).toBe(
      "/org/legal-notice?returnTo=%2Fjobs",
    );
    expect((await requireStaffSession(request, { session, skipLegalGate: true })).personId).toBe(
      provisioned.personId,
    );
    await consentAsStaff(provisioned.personId, "rev-1");
    expect((await requireStaffSession(request, { session })).personId).toBe(provisioned.personId);
  });

  it("requires non-SSO staff with stale consent and no TOTP to visit /org/legal-notice before /org/onboarding (AC5)", async () => {
    const { cookie, personId } = await signedInStaff(true);
    configureDocuments("rev-1");
    await recordLegalAcceptance(getDb(), {
      personId,
      realm: "staff",
      entrance: "revision_consent",
      documents: [
        { kind: "terms", version: "rev-1", url: TERMS_URL },
        { kind: "privacy", version: "rev-1", url: PRIVACY_URL },
      ],
    });
    // Consented at rev-1: only the TOTP gate stands.
    expect(await locationOf(() => requireStaffSession(gated(cookie)))).toBe(
      "/org/onboarding?returnTo=%2Fjobs",
    );
    configureDocuments("rev-2");
    vi.stubEnv("MW_LEGAL_TERMS_RECONSENT", "true");
    expect(await locationOf(() => requireStaffSession(gated(cookie)))).toBe(
      "/org/legal-notice?returnTo=%2Fjobs",
    );
    expect(await locationOf(() => loadOrgOnboarding(cookie, "?returnTo=%2Fjobs"))).toBe(
      "/org/legal-notice",
    );
    await consentAsStaff(personId, "rev-2");
    expect(await locationOf(() => requireStaffSession(gated(cookie)))).toBe(
      "/org/onboarding?returnTo=%2Fjobs",
    );
  });
});

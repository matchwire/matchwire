import { randomUUID } from "node:crypto";
import {
  addCandidateRefusal,
  answerProposalTermsCore,
  candidacies,
  CANDIDATE_VIEWER,
  closeDb,
  createImportSources,
  declineMaterialRequest,
  deleteImportSource,
  disclosureEvents,
  fileMaterialRequest,
  fulfillMaterialRequestByGrant,
  getDb,
  grantConsent,
  grantMaterialShare,
  jobs,
  materialConsentRecords,
  materialRequests,
  organizations,
  orgMemberships,
  persons,
  profileImportSources,
  proposeInterviewSlot,
  recordMaterialAccess,
  recordProposalTermsCore,
  setMaterialDisclosurePolicy,
  staffRecordViewer,
  transitionCandidacy,
  withTransaction,
} from "@matchwire/db";
import {
  createTestDb,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
  seedConversationInterviewSlotForTest,
} from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loadMaterialPrivacy } from "../material-privacy.server";
import type { PrivacyLedgerEntry, PrivacyLedgerPage } from "../privacy-ledger.server";
import { action, loader } from "./privacy";
import { loader as historyLoader } from "./privacy-history";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), the privacy loader composes the v7.1
 * skeleton's read model — ②'s live-share rows (full consent ∪ open material
 * shares, with active-candidacy links), the rail derivation, and the
 * record's served page (the rail's newest three plus the total; the history
 * loader's page of fifty) — and the action multiplexes the remaining verbs,
 * an unknown discriminator answering 400.
 */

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
  // Candidate sign-up requires a seeded organization.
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
    {
      email,
      password: "correct horse battery",
    },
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

/** Whole-profile full toward the employer org (the R3 floor); context borrows a scratch org. */
async function grantFullVisibility(personId: string, toOrganizationId: string): Promise<void> {
  const [scratch] = await t.db
    .insert(organizations)
    .values({ name: `scratch-${randomUUID()}` })
    .returning();
  if (scratch === undefined) throw new Error("scratch org seed failed");
  await grantConsent(getDb(), {
    personId,
    actorPersonId: personId,
    granteeOrganizationId: toOrganizationId,
    level: "full",
  });
}

type Middleware = Parameters<typeof loader>[0];
type HistoryMiddleware = Parameters<typeof historyLoader>[0];

type LedgerRow<T extends PrivacyLedgerEntry["type"]> = Extract<
  PrivacyLedgerEntry,
  { type: T }
>["entry"];

/** The record's rows of one stream, off a served page. */
function rowsOf<T extends PrivacyLedgerEntry["type"]>(
  data: { ledger: PrivacyLedgerPage },
  type: T,
): LedgerRow<T>[] {
  const rows: LedgerRow<T>[] = data.ledger.entries
    .filter((entry) => entry.type === type)
    .map((entry) => entry.entry as LedgerRow<T>);
  return rows;
}

/** The full page's loader — one page of fifty (`?page=N`), where the rail's three would truncate. */
async function runHistoryLoader(
  cookie: string,
  search = "",
): Promise<Awaited<ReturnType<typeof historyLoader>>> {
  const request = new Request(`http://localhost/privacy/history${search}`, {
    headers: jaHeaders(cookie),
  });
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof historyLoader>> | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await historyLoader({ request, context, params: {} } as unknown as HistoryMiddleware);
    return new Response(null);
  });
  if (result === undefined) throw new Error("history loader returned nothing");
  return result;
}

async function runLoader(cookie: string): Promise<Awaited<ReturnType<typeof loader>>> {
  const request = new Request("http://localhost/privacy", { headers: jaHeaders(cookie) });
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof loader>> | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Middleware);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(
  cookie: string,
  fields: Record<string, string>,
): Promise<{ result?: unknown; thrown?: Response }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/privacy", {
    method: "POST",
    body: form,
    headers: jaHeaders(cookie),
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await action({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
describe("privacy loader", () => {
  it("redirects an unauthenticated visitor to /signin", async () => {
    const request = new Request("http://localhost/privacy", { headers: jaHeaders() });
    const context = new RouterContextProvider();
    let thrown: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      try {
        await loader({ request, context, params: {} } as unknown as Middleware);
      } catch (error) {
        thrown = error;
      }
      return new Response(null);
    });
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/signin?returnTo=%2Fprivacy");
  });

  it("aggregates the disclosure read models", async () => {
    const { cookie } = await candidateSession();
    const data = await runLoader(cookie);
    expect(Array.isArray(data.sharedCompanies)).toBe(true);
    expect(Array.isArray(data.autoSharedMaterials)).toBe(true);
    expect(data.ledger).toEqual({ entries: [], total: 0, page: 1, pageCount: 1 });
  });

  it("combines full name and material grants in section 2, excluding anonymous and withdrawn grants", async () => {
    const { cookie, personId } = await candidateSession();
    const granteeId = (
      await t.db.insert(organizations).values({ name: "organization B" }).returning()
    )[0]?.id as string;
    const anonymousId = (
      await t.db.insert(organizations).values({ name: "organization C" }).returning()
    )[0]?.id as string;

    // Deny-by-default: no live share, no rows.
    const before = await runLoader(cookie);
    expect(before.sharedCompanies).toEqual([]);

    // A full grant makes a row; an anonymous-only grant does NOT — the
    // anonymous face is the market's default, not a person-identifying share.
    await grantConsent(getDb(), {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: granteeId,
      level: "full",
    });
    await grantConsent(getDb(), {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: anonymousId,
      level: "anonymous",
    });
    const granted = await runLoader(cookie);
    expect(granted.sharedCompanies).toEqual([
      {
        organizationId: granteeId,
        organizationName: "organization B",
        nameShared: true,
        contacts: [],
        materials: [],
        candidacies: [],
        // No engagement at all, so the pair has no clock.
        shareEnds: null,
      },
    ]);

    // An ACTIVE candidacy at the row's company attaches as a link fact.
    const [job] = await t.db
      .insert(jobs)
      .values({
        organizationId: granteeId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "organization B" },
        },
        publishedAt: new Date(),
      })
      .returning();
    if (job === undefined) throw new Error("job seed failed");
    const applied = await openCandidacyForTest(getDb(), { personId, jobId: job.id });
    const withCandidacy = await runLoader(cookie);
    expect(withCandidacy.sharedCompanies[0]?.candidacies).toEqual([
      { candidacyId: applied.candidacy.id, jobTitle: "Founding Engineer" },
    ]);

    // A TERMINAL candidacy stops linking while the share row itself stays —
    // the negative side of the ACTIVE filter (remove it and this goes red).
    await transitionCandidacy(getDb(), CANDIDATE_VIEWER, {
      candidacyId: applied.candidacy.id,
      to: "withdrawn",
    });
    const afterTerminal = await runLoader(cookie);
    expect(afterTerminal.sharedCompanies[0]?.candidacies).toEqual([]);
    expect(afterTerminal.sharedCompanies[0]?.nameShared).toBe(true);
    // The pair's ONLY engagement just ended, so the clock starts and the row
    // says so — this is the ONE cell allowed to carry a number here (D-035).
    expect(afterTerminal.sharedCompanies[0]?.shareEnds).toEqual({
      daysLeft: 14,
      href: `/engagements/${job?.id}`,
    });
    // The share itself stays: closing is the clock's job, not a row action
    // — the row leaves ② only when the sweep actually closes it.
    expect(afterTerminal.ledger.total).toBeGreaterThanOrEqual(2);
  });

  it("shows active material chips in section 2 and derives the rail from section 1", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "file_document", ref: "imports/test/cv.pdf", label: "Resume" }],
    });
    if (material === undefined) throw new Error("material seed failed");
    await grantFullVisibility(personId, organizationId);
    await grantMaterialShare(getDb(), {
      personId,
      actorPersonId: personId,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    const data = await runLoader(cookie);
    expect(data.sharedCompanies).toEqual([
      {
        organizationId,
        organizationName: "organization A",
        nameShared: true,
        contacts: [],
        materials: [{ materialId: material.id, label: "Resume" }],
        candidacies: [],
        // No engagement at all, so the pair has no clock.
        shareEnds: null,
      },
    ]);
    // The rail derivation mirrors ①'s rows: label + saved policy.
    expect(data.autoSharedMaterials).toEqual([
      { materialId: material.id, label: "Resume", policy: "private" },
    ]);
  });

  it("shows remaining days and the last job link only for fully ended pairs in the section 2 grace period", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    const [older] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Older",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Older",
          description: "d",
          hiringOrganization: { name: "x" },
        },
        publishedAt: new Date(),
      })
      .returning();
    const [newer] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Newer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Newer",
          description: "d",
          hiringOrganization: { name: "x" },
        },
        publishedAt: new Date(),
      })
      .returning();

    // Two engagements at ONE company. The mutual reach opens the full grant
    // (the row), and both are then ended with pinned instants 9 and 2 days back. The
    // interest became mutual before both, or it would be a new interest.
    const day = 24 * 60 * 60 * 1000;
    const mutualAt = new Date(Date.now() - 10 * day);
    const olderApplied = await openCandidacyForTest(getDb(), {
      personId,
      jobId: older?.id as string,
    });
    await reachMutualForTest(getDb(), {
      personId,
      jobId: older?.id as string,
      occurredAt: mutualAt,
    });
    const newerApplied = await openCandidacyForTest(getDb(), {
      personId,
      jobId: newer?.id as string,
    });
    await reachMutualForTest(getDb(), {
      personId,
      jobId: newer?.id as string,
      occurredAt: mutualAt,
    });

    // While ANY engagement is active the row carries no grace wording.
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: olderApplied.candidacy.id,
      to: "withdrawn",
    });
    const partial = await runLoader(cookie);
    expect(partial.sharedCompanies).toHaveLength(1);
    expect(partial.sharedCompanies[0]?.shareEnds).toBeNull();

    // Ending the second one starts the clock for the whole pair.
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: newerApplied.candidacy.id,
      to: "withdrawn",
    });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - 9 * day) })
      .where(eq(candidacies.id, olderApplied.candidacy.id));
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - 2 * day) })
      .where(eq(candidacies.id, newerApplied.candidacy.id));

    const ended = await runLoader(cookie);
    // 14-day grace measured from the LAST ending (2 days ago) → 12 left, and
    // the link points at THAT engagement, not whichever job came first.
    expect(ended.sharedCompanies[0]?.shareEnds).toEqual({
      daysLeft: 12,
      href: `/engagements/${newer?.id}`,
    });
  });

  it("a pair whose only selection was on agreed terms shows the days left and a link to the chat of those terms", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    await grantFullVisibility(personId, organizationId);
    const [employer] = await t.db
      .insert(persons)
      .values({
        name: "Hiring Member",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hiring Member" } },
      })
      .returning();
    if (employer === undefined) throw new Error("employer seed failed");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" });
    const { agreementId } = await withTransaction(getDb(), (tx) =>
      recordProposalTermsCore(tx, {
        organizationId,
        personId,
        actorPersonId: employer.id,
        occurredAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      }),
    );
    const answered = await withTransaction(getDb(), (tx) =>
      answerProposalTermsCore(tx, {
        agreementId,
        personId,
        answer: "interested",
        occurredAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
      }),
    );

    // Agreed, no interview yet: nothing has ended, so the row names no days.
    const agreed = await runLoader(cookie);
    expect(agreed.sharedCompanies).toHaveLength(1);
    expect(agreed.sharedCompanies[0]?.shareEnds).toBeNull();

    const startsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const slot = await seedConversationInterviewSlotForTest(
      getDb(),
      { organizationId },
      {
        topic: { kind: "agreement", agreementId },
        personId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
      },
    );
    const interviewing = await runLoader(cookie);
    expect(interviewing.sharedCompanies[0]?.shareEnds).toBeNull();

    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: slot.candidacyId,
      to: "withdrawn",
    });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000) })
      .where(eq(candidacies.id, slot.candidacyId));

    const ended = await runLoader(cookie);
    expect(ended.sharedCompanies[0]?.shareEnds).toEqual({
      daysLeft: 10,
      href: `/conversations/${answered.threadId}`,
    });
  });
});

describe("privacy action dispatch", () => {
  it("preserves personal wording in section 3 and reflects renames only in the live official name", async () => {
    const { cookie } = await candidateSession();
    const renamedId = (
      await t.db.insert(organizations).values({ name: "Former Name Ltd." }).returning()
    )[0]?.id as string;
    const add = await runAction(cookie, { _action: "add-refusal", refusedOrgId: renamedId });
    expect(add.result).toEqual({ ok: true, surface: "refusals" });
    await t.db
      .update(organizations)
      .set({ name: "New Name Ltd." })
      .where(eq(organizations.id, renamedId));
    const after = await runLoader(cookie);
    expect(after.refusals).toEqual([
      {
        id: expect.any(String),
        companyName: "Former Name Ltd.",
        officialName: "New Name Ltd.",
        suggestions: [],
      },
    ]);
  });

  it("returns only section 3 names derived from saved employment history", async () => {
    // The rule itself (fold, order, ended tenures) is refusals.server.test.ts;
    // here one current and one ended tenure prove the loader reads the
    // person's own history through it rather than listing every employer.
    const { cookie, personId } = await candidateSession();
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Derived" },
          work: [
            { name: "Beta Trading", position: "Engineer", startDate: "2024-01", current: true },
            {
              name: "Former Co.",
              position: "Engineer",
              startDate: "2018-01",
              endDate: "2021-12",
            },
          ],
        } as never,
      })
      .where(eq(persons.id, personId));
    const data = await runLoader(cookie);
    expect(data.derivedRefusals).toEqual(["Beta Trading"]);
  });

  it("returns 400 with surface=consent for an unknown discriminator", async () => {
    const { cookie } = await candidateSession();
    const unknown = await runAction(cookie, { _action: "nope" });
    expect(statusOf(unknown.result)).toBe(400);
    expect(dataOf(unknown.result).surface).toBe("consent");
  });
});

describe("section 1 automatic sharing settings over the wire", () => {
  it("loads defaults for three subjects and changes only the policy without affecting the history rail", async () => {
    const { cookie } = await candidateSession();
    const before = await runLoader(cookie);
    expect(before.identityPolicy).toBe("on_match");
    expect(before.emailPolicy).toBe("on_scheduling");
    expect(before.phonePolicy).toBe("on_scheduling");
    // A fresh sign-up has no contact-use number: the phone row does not exist.
    expect(before.phoneRowVisible).toBe(false);

    const set = await runAction(cookie, {
      _action: "set-disclosure-policy",
      subject: "identity",
      policy: "on_interview_passed",
    });
    expect(set.result).toEqual({ ok: true, surface: "identity" });
    const setEmail = await runAction(cookie, {
      _action: "set-disclosure-policy",
      subject: "email",
      policy: "private",
    });
    expect(setEmail.result).toEqual({ ok: true, surface: "identity" });

    const after = await runLoader(cookie);
    expect(after.identityPolicy).toBe("on_interview_passed");
    expect(after.emailPolicy).toBe("private");
    // The setter appends its stream row and nothing else: the record stays
    // empty — a policy change never lands on the record rail (D-034:
    // records only actual sharing).
    expect(after.ledger).toEqual({ entries: [], total: 0, page: 1, pageCount: 1 });
  });

  it("returns a typed 400 on the identity surface without writes for invalid policies or subjects", async () => {
    const { cookie } = await candidateSession();
    const bad = await runAction(cookie, {
      _action: "set-disclosure-policy",
      subject: "identity",
      policy: "sometimes",
    });
    expect(statusOf(bad.result)).toBe(400);
    expect(dataOf(bad.result).surface).toBe("identity");
    const badSubject = await runAction(cookie, {
      _action: "set-disclosure-policy",
      subject: "address",
      policy: "private",
    });
    expect(statusOf(badSubject.result)).toBe(400);
    expect((await runLoader(cookie)).identityPolicy).toBe("on_match");
  });

  it("shows contact grants in section 2 even alone, with a chip and a history entry", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    await t.db
      .update(persons)
      .set({ phone: "+818012345678", phoneContactUse: true })
      .where(eq(persons.id, personId));
    // The identity stays closed so ②'s row exists on contacts ALONE.
    await runAction(cookie, {
      _action: "set-disclosure-policy",
      subject: "identity",
      policy: "private",
    });
    const [job] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning();
    if (job === undefined) throw new Error("job seed failed");
    // The real scheduling reach: apply → interviewing → slot proposal fires
    // the seam's contact arm for both subjects (default on_scheduling).
    const { candidacy } = await openCandidacyForTest(getDb(), { personId, jobId: job.id });
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await proposeInterviewSlot(
      getDb(),
      { organizationId },
      {
        candidacyId: candidacy.id,
        startsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
      },
    );

    const data = await runLoader(cookie);
    const row = data.sharedCompanies.find((entry) => entry.organizationId === organizationId);
    expect(row?.nameShared).toBe(false);
    expect(row?.contacts.slice().sort()).toEqual(["email", "phone"]);
    expect(data.phoneRowVisible).toBe(true);
    const contacts = rowsOf(data, "contact");
    expect(contacts).toHaveLength(2);
    expect(contacts[0]).toMatchObject({ grantTrigger: "scheduling" });
  });
});

describe("company refusals via two input forms, two-step revocation by row ID and listing", () => {
  it("adds and lists a refusal idempotently and removes it idempotently by row ID", async () => {
    const { cookie } = await candidateSession();
    const refusedId = (
      await t.db.insert(organizations).values({ name: "organization B" }).returning()
    )[0]?.id as string;

    const before = await runLoader(cookie);
    expect(before.refusals).toEqual([]);

    const add = await runAction(cookie, { _action: "add-refusal", refusedOrgId: refusedId });
    expect(add.result).toEqual({ ok: true, surface: "refusals" });
    // Idempotent: re-adding the active org succeeds without a duplicate row.
    const readd = await runAction(cookie, { _action: "add-refusal", refusedOrgId: refusedId });
    expect(readd.result).toEqual({ ok: true, surface: "refusals" });

    const refused = await runLoader(cookie);
    expect(refused.refusals).toEqual([
      {
        id: expect.any(String),
        companyName: "organization B",
        officialName: "organization B",
        suggestions: [],
      },
    ]);
    const rowId = refused.refusals[0]?.id as string;

    const revoke = await runAction(cookie, { _action: "revoke-refusal", refusalId: rowId });
    expect(revoke.result).toEqual({ ok: true, surface: "refusals" });
    // Idempotent: revoking the now-inactive row is a no-op success.
    const rerevoke = await runAction(cookie, { _action: "revoke-refusal", refusalId: rowId });
    expect(rerevoke.result).toEqual({ ok: true, surface: "refusals" });

    const after = await runLoader(cookie);
    expect(after.refusals).toEqual([]);
  });

  it("saves unmatched names as name-only rows removable by row ID", async () => {
    const { cookie } = await candidateSession();
    const add = await runAction(cookie, {
      _action: "add-refusal",
      companyName: "  Unregistered Trading  ",
    });
    expect(add.result).toEqual({ ok: true, surface: "refusals" });

    const listed = await runLoader(cookie);
    // Trimmed on the way in; no registration matched → name-only.
    expect(listed.refusals).toEqual([
      {
        id: expect.any(String),
        companyName: "Unregistered Trading",
        officialName: null,
        suggestions: [],
      },
    ]);
    const rowId = listed.refusals[0]?.id as string;
    const revoke = await runAction(cookie, { _action: "revoke-refusal", refusalId: rowId });
    expect(revoke.result).toEqual({ ok: true, surface: "refusals" });
    expect((await runLoader(cookie)).refusals).toEqual([]);
  });

  it("links a single exact match with user wording in companyName and the official name in officialName", async () => {
    const { cookie } = await candidateSession();
    await t.db.insert(organizations).values({ name: "株式会社Hoge" });
    const add = await runAction(cookie, { _action: "add-refusal", companyName: "Hoge" });
    expect(add.result).toEqual({ ok: true, surface: "refusals" });
    const listed = await runLoader(cookie);
    expect(listed.refusals).toEqual([
      {
        id: expect.any(String),
        companyName: "Hoge",
        officialName: "株式会社Hoge",
        suggestions: [],
      },
    ]);
  });

  it("suggests similar companies, permanently dismisses or links them with {ok, surface} and reports missing inputs or typed refusals as 400", async () => {
    const { cookie } = await candidateSession();
    // Two form-disagreeing twins: the typed add certainly matches both and
    // stays name-only; both are near.
    const [yugen, kabushiki] = (
      await t.db
        .insert(organizations)
        .values([{ name: "有限会社Hoge" }, { name: "株式会社Hoge" }])
        .returning({ id: organizations.id })
    ).map((row) => row.id) as [string, string];
    const add = await runAction(cookie, { _action: "add-refusal", companyName: "Hoge" });
    expect(add.result).toEqual({ ok: true, surface: "refusals" });
    const listed = await runLoader(cookie);
    const rowId = listed.refusals[0]?.id as string;
    expect(listed.refusals[0]).toMatchObject({ companyName: "Hoge", officialName: null });
    expect(
      [...(listed.refusals[0]?.suggestions ?? [])].sort((a, b) =>
        a.organizationId.localeCompare(b.organizationId),
      ),
    ).toEqual(
      [
        { organizationId: yugen, officialName: "有限会社Hoge" },
        { organizationId: kabushiki, officialName: "株式会社Hoge" },
      ].sort((a, b) => a.organizationId.localeCompare(b.organizationId)),
    );

    // “No” to one: gone from the row on the next load.
    const dismiss = await runAction(cookie, {
      _action: "dismiss-suggestion",
      organizationId: yugen,
    });
    expect(dismiss.result).toEqual({ ok: true, surface: "refusals" });
    expect((await runLoader(cookie)).refusals[0]?.suggestions).toEqual([
      { organizationId: kabushiki, officialName: "株式会社Hoge" },
    ]);

    // “Yes” to the other: the row binds, words kept, live name joined, no block left.
    const confirm = await runAction(cookie, {
      _action: "confirm-suggestion",
      refusalId: rowId,
      organizationId: kabushiki,
    });
    expect(confirm.result).toEqual({ ok: true, surface: "refusals" });
    expect((await runLoader(cookie)).refusals).toEqual([
      { id: rowId, companyName: "Hoge", officialName: "株式会社Hoge", suggestions: [] },
    ]);

    // Missing or empty fields: 400 on the refusals surface, nothing written.
    const invalidForms: Array<Record<string, string>> = [
      { _action: "confirm-suggestion" },
      { _action: "confirm-suggestion", refusalId: rowId },
      { _action: "confirm-suggestion", refusalId: "", organizationId: kabushiki },
      { _action: "dismiss-suggestion" },
      { _action: "dismiss-suggestion", organizationId: "" },
    ];
    for (const form of invalidForms) {
      const refused = await runAction(cookie, form);
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result).surface).toBe("refusals");
    }
    // A nonexistent org: the typed refusal's translated label, never a 500.
    const missingOrgForms: Array<Record<string, string>> = [
      { _action: "dismiss-suggestion", organizationId: "99999999-9999-4999-8999-999999999999" },
      {
        _action: "confirm-suggestion",
        refusalId: rowId,
        organizationId: "99999999-9999-4999-8999-999999999999",
      },
    ];
    for (const form of missingOrgForms) {
      const refused = await runAction(cookie, form);
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result).error).toBe("That company could not be found.");
    }
    // An already-bound row, and another person's row: the choke's silent
    // no-op is an ok save, and neither write lands.
    const noop = await runAction(cookie, {
      _action: "confirm-suggestion",
      refusalId: rowId,
      organizationId: yugen,
    });
    expect(noop.result).toEqual({ ok: true, surface: "refusals" });
    const stranger = await candidateSession();
    await runAction(stranger.cookie, { _action: "add-refusal", companyName: "Hoge" });
    const strangerRow = (await runLoader(stranger.cookie)).refusals[0]?.id as string;
    const foreign = await runAction(cookie, {
      _action: "confirm-suggestion",
      refusalId: strangerRow,
      organizationId: yugen,
    });
    expect(foreign.result).toEqual({ ok: true, surface: "refusals" });
    expect((await runLoader(cookie)).refusals[0]?.officialName).toBe("株式会社Hoge");
    expect((await runLoader(stranger.cookie)).refusals[0]?.officialName).toBeNull();
  });

  it("rejects both, neither and empty inputs with 400 and gives a distinct length error without writes", async () => {
    const { cookie } = await candidateSession();
    const orgId = (
      await t.db.insert(organizations).values({ name: "organization X" }).returning()
    )[0]?.id as string;
    const invalidForms: Array<Record<string, string>> = [
      { _action: "add-refusal", refusedOrgId: orgId, companyName: "organization X" },
      { _action: "add-refusal" },
      { _action: "add-refusal", refusedOrgId: "", companyName: "" },
      { _action: "add-refusal", companyName: "   " },
    ];
    for (const form of invalidForms) {
      const refused = await runAction(cookie, form);
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result).surface).toBe("refusals");
    }
    const overCeiling = await runAction(cookie, {
      _action: "add-refusal",
      companyName: "a".repeat(257),
    });
    expect(statusOf(overCeiling.result)).toBe(400);
    expect(dataOf(overCeiling.result).error).toBe("That company name is too long.");
    expect((await runLoader(cookie)).refusals).toEqual([]);
  });

  it("returns 400 with localized refused_org_not_found for an unknown refusedOrgId", async () => {
    const { cookie } = await candidateSession();
    const refused = await runAction(cookie, {
      _action: "add-refusal",
      refusedOrgId: "99999999-9999-4999-8999-999999999999",
    });
    expect(statusOf(refused.result)).toBe(400);
    expect(dataOf(refused.result).surface).toBe("refusals");
    expect(dataOf(refused.result).error).toBe("That company could not be found.");
  });

  it("treats a malformed revoke UUID as a successful no-op", async () => {
    const { cookie } = await candidateSession();
    const revoked = await runAction(cookie, {
      _action: "revoke-refusal",
      refusalId: "not-a-uuid",
    });
    expect(revoked.result).toEqual({ ok: true, surface: "refusals" });
  });
});

describe("material read model over the wire (ADR-0159)", () => {
  it("omits URL rows from the summary; their legacy policy_set history is no record row (R2)", async () => {
    const { cookie, personId } = await candidateSession();
    const [urlRow] = await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "url", ref: "https://portfolio.example/", label: "Public link" }],
    });
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    if (urlRow === undefined || person === undefined) throw new Error("fixture missing");
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken: person.subjectToken,
      materialId: urlRow.id,
      kind: "policy_set",
      policy: "on_match",
    });
    expect((await runLoader(cookie)).materialsSummary).toEqual([]);
    const data = await runHistoryLoader(cookie);
    // The policy row survives in the stream (append-only) and lands nowhere
    // on the record: a change of sharing policy is not a share that happened (D-046).
    expect(rowsOf(data, "material")).toEqual([]);
    expect(data.ledger.total).toBe(0);
  });

  it("summary and the record carry the share acts and every recorded access — the policy move stays off (R2)", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "file_document", ref: "imports/test/portfolio.pdf", label: "Portfolio" }],
    });
    if (material === undefined) throw new Error("material seed failed");
    await grantFullVisibility(personId, organizationId);
    await setMaterialDisclosurePolicy(getDb(), {
      personId,
      actorPersonId: personId,
      materialId: material.id,
      policy: "on_match",
    });
    await grantMaterialShare(getDb(), {
      personId,
      actorPersonId: personId,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    await recordMaterialAccess(
      getDb(),
      { organizationId },
      {
        personId,
        materialId: material.id,
        level: "full",
        action: "viewed",
      },
    );

    const data = await runLoader(cookie);
    expect(data.materialsSummary).toEqual([
      {
        materialId: material.id,
        label: "Portfolio",
        kind: "file_document",
        policy: "on_match",
        openOrganizationCount: 1,
        openOrganizations: [{ organizationId, organizationName: "organization A" }],
        // Storage is unconfigured under the integration lane: no thumbnail,
        // no reachable original.
        thumbnailUrl: null,
        hasFile: false,
      },
    ]);
    expect(data.ledger).toMatchObject({ total: 3, page: 1, pageCount: 1 });
    expect(data.ledger.entries).toHaveLength(3);
    const full = await runHistoryLoader(cookie);
    const materialRows = rowsOf(full, "material");
    expect(materialRows.map((entry) => entry.verb).sort()).toEqual(["company_granted", "viewed"]);
    expect(materialRows.every((entry) => entry.organizationName === "organization A")).toBe(true);
    expect(materialRows.every((entry) => entry.materialLabel === "Portfolio")).toBe(true);
    // The person's own shelf grant carries no reason.
    expect(materialRows.find((entry) => entry.verb === "company_granted")?.grantTrigger).toBeNull();
  });

  it("a deleted material keeps its rows with a null label (the fallback renders downstream)", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId,
      sources: [
        { kind: "file_document", ref: "imports/test/gone.pdf", label: "Disappearing material" },
      ],
    });
    if (material === undefined) throw new Error("material seed failed");
    await grantFullVisibility(personId, organizationId);
    await grantMaterialShare(getDb(), {
      personId,
      actorPersonId: personId,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    await deleteImportSource(getDb(), {
      personId,
      sourceId: material.id,
    });
    const data = await runLoader(cookie);
    // The deleted material leaves the summary (no row to control) …
    expect(data.materialsSummary).toEqual([]);
    // … but its history survives pseudonymously, label null.
    const materialRows = rowsOf(data, "material");
    expect(materialRows.map((entry) => entry.verb)).toEqual(["company_granted"]);
    expect(materialRows.every((entry) => entry.materialLabel === null)).toBe(true);
  });

  it("a share made before the name opened keeps a later open as its own row", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId,
      sources: [
        { kind: "file_document", ref: "imports/test/early.pdf", label: "Earlier material" },
      ],
    });
    if (material === undefined) throw new Error("material seed failed");
    // Below `full` the share appends and its receipt waits for the name …
    await grantMaterialShare(getDb(), {
      personId,
      actorPersonId: personId,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    expect(rowsOf(await runLoader(cookie), "material").map((entry) => entry.verb)).toEqual([
      "company_granted",
    ]);
    // … the name opens, and the pair's mutual fire point completes the
    // deferred receipt at ITS instant: the company can look from here on, a
    // fact the share's sentence does not tell.
    await grantFullVisibility(personId, organizationId);
    const [job] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning();
    if (job === undefined) throw new Error("job seed failed");
    await openCandidacyForTest(getDb(), { personId, jobId: job.id });
    await reachMutualForTest(t.db, { personId, jobId: job.id });
    const materialRows = rowsOf(await runHistoryLoader(cookie), "material");
    expect(materialRows.map((entry) => entry.verb)).toEqual(["opened", "company_granted"]);
    const [openedRow, grantRow] = materialRows;
    expect(openedRow?.occurredAt).not.toBe(grantRow?.occurredAt);
    expect(grantRow?.grantTrigger).toBeNull();
  });

  it("widening a policy after the milestone was reached opens nothing — the summary stays closed", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "file_document", ref: "imports/test/late.pdf", label: "Later material" }],
    });
    if (material === undefined) throw new Error("material seed failed");
    await grantFullVisibility(personId, organizationId);
    // The pair reaches `match` while the material is still private …
    const [job] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning();
    if (job === undefined) throw new Error("job seed failed");
    await openCandidacyForTest(getDb(), { personId, jobId: job.id });
    await setMaterialDisclosurePolicy(getDb(), {
      personId,
      actorPersonId: personId,
      materialId: material.id,
      policy: "on_match",
    });
    const data = await runLoader(cookie);
    expect(data.materialsSummary).toEqual([
      {
        materialId: material.id,
        label: "Later material",
        kind: "file_document",
        policy: "on_match",
        openOrganizationCount: 0,
        openOrganizations: [],
        thumbnailUrl: null,
        hasFile: false,
      },
    ]);
    // The policy move is recorded in the stream and is no record row.
    expect(rowsOf(data, "material")).toEqual([]);
  });
});

describe("section 1 material actions over the wire", () => {
  /** The person's material stream rows by kind, plus every access receipt. */
  async function materialWrites(personId: string, materialId: string) {
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    if (person === undefined) throw new Error("person missing");
    const stream = await t.db
      .select({ kind: materialConsentRecords.kind, policy: materialConsentRecords.policy })
      .from(materialConsentRecords)
      .where(eq(materialConsentRecords.materialId, materialId));
    const receipts = await t.db
      .select({ id: disclosureEvents.id })
      .from(disclosureEvents)
      .where(eq(disclosureEvents.personToken, person.subjectToken));
    return { stream, receipts: receipts.length };
  }

  it("writes only one policy_set without retroactive release, receipt or confirmation", async () => {
    const { cookie, personId } = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "file_document", ref: "imports/test/cv.pdf", label: "Resume" }],
    });
    if (material === undefined) throw new Error("material seed failed");
    const before = await runLoader(cookie);
    expect(before.materialsSummary.map((row) => [row.materialId, row.policy])).toEqual([
      [material.id, "private"],
    ]);

    const set = await runAction(cookie, {
      _action: "set-material-policy",
      sourceId: material.id,
      policy: "on_scheduling",
    });
    expect(set.result).toEqual({ ok: true, surface: "identity" });

    const after = await runLoader(cookie);
    expect(after.materialsSummary.map((row) => [row.materialId, row.policy])).toEqual([
      [material.id, "on_scheduling"],
    ]);
    expect(after.materialsSummary[0]?.openOrganizationCount).toBe(0);
    const writes = await materialWrites(personId, material.id);
    expect(writes.stream).toEqual([{ kind: "policy_set", policy: "on_scheduling" }]);
    expect(writes.receipts).toBe(0);
    // A policy change never lands on the record (D-046).
    expect(after.ledger).toEqual({ entries: [], total: 0, page: 1, pageCount: 1 });
    // The rail derivation seats the material on its new stage.
    expect(after.autoSharedMaterials).toEqual([
      { materialId: material.id, label: "Resume", policy: "on_scheduling" },
    ]);
  });

  it("omits missing originals from section 1 and the rail and returns material_not_found without writing", async () => {
    const { cookie, personId } = await candidateSession();
    const [kept, refused] = await createImportSources(getDb(), {
      personId,
      sources: [
        { kind: "file_document", ref: "imports/test/cv.pdf", label: "Resume" },
        {
          kind: "file_document",
          ref: "inline:rirekisho-noext",
          label: "rirekisho-noext",
          error: "unsupported_format",
        },
      ],
    });
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    if (kept === undefined || refused === undefined || person === undefined) {
      throw new Error("fixture missing");
    }
    expect(refused.status).toBe("failed");
    // A policy as an earlier release recorded it on the refused row.
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken: person.subjectToken,
      materialId: refused.id,
      kind: "policy_set",
      policy: "on_match",
    });
    const set = await runAction(cookie, {
      _action: "set-material-policy",
      sourceId: refused.id,
      policy: "on_scheduling",
    });
    expect(statusOf(set.result)).toBe(400);
    expect(dataOf(set.result).error).toBe("The material could not be found.");
    expect((await materialWrites(personId, refused.id)).stream).toEqual([
      { kind: "policy_set", policy: "on_match" },
    ]);
    await runAction(cookie, {
      _action: "set-material-policy",
      sourceId: kept.id,
      policy: "on_scheduling",
    });
    const data = await runLoader(cookie);
    expect(data.materialsSummary.map((row) => row.materialId)).toEqual([kept.id]);
    expect(data.autoSharedMaterials).toEqual([
      { materialId: kept.id, label: "Resume", policy: "on_scheduling" },
    ]);
  });

  it("uses the shelf formula for thumbnails and original availability only with storage configured (R4)", async () => {
    const { personId } = await candidateSession();
    const [ready, pasted] = await createImportSources(getDb(), {
      personId,
      sources: [
        { kind: "file_document", ref: "imports/test/ready.pdf", label: "With thumbnail" },
        { kind: "pasted_text", ref: "", label: "Pasted", content: "Pasted text" },
      ],
    });
    if (ready === undefined || pasted === undefined) throw new Error("material seed failed");
    await t.db
      .update(profileImportSources)
      .set({ thumbnailStatus: "ready", thumbnailRef: "thumbnails/test/ready.jpg" })
      .where(eq(profileImportSources.id, ready.id));
    const presigned: string[] = [];
    const { summary } = await loadMaterialPrivacy(personId, {
      storageConfigured: () => true,
      presignUrl: async (key) => {
        presigned.push(key);
        return `https://signed.example/${key}`;
      },
    });
    expect(summary.map((row) => [row.label, row.kind, row.thumbnailUrl, row.hasFile])).toEqual([
      ["With thumbnail", "file_document", "https://signed.example/thumbnails/test/ready.jpg", true],
      // An inline paste has no stored original and no thumbnail.
      ["Pasted", "pasted_text", null, false],
    ]);
    // Exactly the ready thumbnail was presigned — the same expression the shelf card uses.
    expect(presigned).toEqual(["thumbnails/test/ready.jpg"]);
    // Storage off: the same rows carry no file facets at all.
    const off = await loadMaterialPrivacy(personId, { storageConfigured: () => false });
    expect(off.summary.map((row) => [row.thumbnailUrl, row.hasFile])).toEqual([
      [null, false],
      [null, false],
    ]);
  });

  it("rejects invalid policies and source IDs with a typed identity 400 without writing and hides other users' materials", async () => {
    const { cookie, personId } = await candidateSession();
    const stranger = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId: stranger.personId,
      sources: [{ kind: "file_document", ref: "imports/test/other.pdf", label: "Other material" }],
    });
    if (material === undefined) throw new Error("material seed failed");

    const badPolicy = await runAction(cookie, {
      _action: "set-material-policy",
      sourceId: material.id,
      policy: "sometimes",
    });
    expect(statusOf(badPolicy.result)).toBe(400);
    expect(dataOf(badPolicy.result).surface).toBe("identity");
    const badId = await runAction(cookie, {
      _action: "set-material-policy",
      sourceId: "not-a-uuid",
      policy: "on_match",
    });
    expect(statusOf(badId.result)).toBe(400);
    expect(dataOf(badId.result).surface).toBe("identity");
    // Another person's material: the choke's typed refusal, in the shelf's words.
    const strangers = await runAction(cookie, {
      _action: "set-material-policy",
      sourceId: material.id,
      policy: "on_match",
    });
    expect(statusOf(strangers.result)).toBe(400);
    expect(dataOf(strangers.result).surface).toBe("identity");
    expect(dataOf(strangers.result).error).toBe("The material could not be found.");
    expect((await materialWrites(personId, material.id)).stream).toEqual([]);
    expect((await runLoader(stranger.cookie)).materialsSummary[0]?.policy).toBe("private");
  });
});

describe("request events over the wire without duplicate answers on grant fulfillment", () => {
  it("renders filed, declined and delegation separately and counts only filed for grant fulfillment", async () => {
    const { cookie, personId, organizationId } = await candidateSession();
    // The requesting staff hand: any persons row serves as the actor.
    const { personId: staffPersonId } = await candidateSession();
    const [material] = await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "file_document", ref: "imports/test/resume.pdf", label: "Resume" }],
    });
    if (material === undefined) throw new Error("material seed failed");
    await grantFullVisibility(personId, organizationId);
    const [job] = await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning();
    if (job === undefined) throw new Error("job seed failed");
    await openCandidacyForTest(getDb(), { personId, jobId: job.id });
    // The asker sits on the organization's roster — the seam refuses anyone
    // else (ADR-0185).
    await getDb()
      .insert(orgMemberships)
      .values({ organizationId, personId: staffPersonId, role: "member" });
    // Make the request before the grant. An open material would suppress a later request.
    const grantRound = await fileMaterialRequest(
      getDb(),
      { organizationId },
      { jobId: job.id, personId, kind: "resume" },
      staffPersonId,
    );
    // Round 2 — declined: the decline's first-ever ledger appearance.
    const declinedRound = await fileMaterialRequest(
      getDb(),
      { organizationId },
      { jobId: job.id, personId, kind: "portfolio" },
      staffPersonId,
    );
    await declineMaterialRequest(getDb(), {
      requestId: declinedRound.request.id,
      actorPersonId: personId,
    });
    await fulfillMaterialRequestByGrant(getDb(), {
      requestId: grantRound.request.id,
      actorPersonId: personId,
      sourceId: material.id,
    });
    // Round 3 — the record now opens the resume to this organization, so
    // the ask is windless: born fulfilled with resolution=delegation.
    await fileMaterialRequest(
      getDb(),
      { organizationId },
      { jobId: job.id, personId, kind: "work_history" },
      staffPersonId,
    );

    // Round 4 — the offer floor's own identity ask: the platform's
    // hand, read as its own verb on the rail.
    await getDb().insert(materialRequests).values({
      organizationId,
      jobId: job.id,
      personId,
      origin: "offer",
      kind: "identity",
    });

    const data = await runHistoryLoader(cookie);
    const requestRows = rowsOf(data, "request");
    const facts = requestRows.map((entry) => [entry.kind, entry.verb]);
    expect(facts).toContainEqual(["identity", "requested_offer"]);
    expect(facts).toContainEqual(["resume", "requested_adhoc"]);
    expect(facts).toContainEqual(["portfolio", "requested_adhoc"]);
    expect(facts).toContainEqual(["portfolio", "declined"]);
    expect(facts).toContainEqual(["work_history", "requested_adhoc"]);
    expect(facts).toContainEqual(["work_history", "auto_answered"]);
    // The grant round contributes exactly ONE sentence (no answered twin) —
    // 5 facts total, and the answer itself is the material series' grant.
    expect(facts.filter(([kind]) => kind === "resume")).toHaveLength(1);
    expect(requestRows).toHaveLength(6);
    // The answer is the material series' grant, and it says WHY (R3):
    // `grant_trigger='request'` from the request choke's answer arm. Its
    // same-instant `opened` receipt folds into it — ONE row.
    expect(rowsOf(data, "material").map((entry) => [entry.verb, entry.grantTrigger])).toEqual([
      ["company_granted", "request"],
    ]);
    // Facets ride every sentence: who asked, under which job.
    expect(
      requestRows.every(
        (entry) =>
          entry.organizationName === "organization A" && entry.jobTitle === "Founding Engineer",
      ),
    ).toBe(true);
  });
});

describe("full /privacy/history loader", () => {
  it("redirects guests to /signin and returns a ledger page and both rail cards for signed-in users", async () => {
    const request = new Request("http://localhost/privacy/history", { headers: jaHeaders() });
    const context = new RouterContextProvider();
    let thrown: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      try {
        await historyLoader({ request, context, params: {} } as unknown as HistoryMiddleware);
      } catch (error) {
        thrown = error;
      }
      return new Response(null);
    });
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);

    const { cookie, personId } = await candidateSession();
    const granteeId = (
      await t.db.insert(organizations).values({ name: "organization B" }).returning()
    )[0]?.id as string;
    await grantConsent(getDb(), {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: granteeId,
      level: "full",
    });
    const data = await runHistoryLoader(cookie);
    expect(data.metaTitle).toBe("Record — matchwire");
    // The record's served page …
    expect(data.ledger).toMatchObject({ total: 1, page: 1, pageCount: 1 });
    expect(rowsOf(data, "consent").map((entry) => entry.kind)).toEqual(["granted"]);
    // … and the rail's present-tense facts beside the past.
    expect(data.sharedCompanies.map((row) => row.organizationId)).toEqual([granteeId]);
    expect(Array.isArray(data.autoSharedMaterials)).toBe(true);
  });

  it("paginates 51 entries as 50 and 1 in descending order, clamps overflow and defaults invalid pages to 1", async () => {
    const { cookie, personId } = await candidateSession();
    // Fifty-one designations by typed name — the cheapest fifty-one facts.
    for (let index = 0; index < 51; index += 1) {
      await addCandidateRefusal(getDb(), { personId, companyName: `Excluded Trading ${index}` });
    }
    const first = await runHistoryLoader(cookie);
    expect(first.ledger).toMatchObject({ total: 51, page: 1, pageCount: 2 });
    expect(first.ledger.entries).toHaveLength(50);
    const second = await runHistoryLoader(cookie, "?page=2");
    expect(second.ledger).toMatchObject({ total: 51, page: 2, pageCount: 2 });
    expect(second.ledger.entries).toHaveLength(1);
    const oldestOnFirst = first.ledger.entries.at(-1)?.entry.occurredAt ?? "";
    const newestOnSecond = second.ledger.entries[0]?.entry.occurredAt ?? "";
    expect(oldestOnFirst >= newestOnSecond).toBe(true);
    // The first designation is the last row of the record.
    expect(second.ledger.entries[0]).toMatchObject({
      type: "refusal",
      entry: { companyName: "Excluded Trading 0" },
    });
    expect((await runHistoryLoader(cookie, "?page=99")).ledger.page).toBe(2);
    expect((await runHistoryLoader(cookie, "?page=abc")).ledger.page).toBe(1);
    // The rail's door says fifty-one, not three.
    expect((await runLoader(cookie)).ledger).toMatchObject({ total: 51, page: 1, pageCount: 17 });
  });
});

import { randomUUID } from "node:crypto";
import {
  candidateEvaluations,
  closeDb,
  createPendingBriefRevisionProposal,
  createStaffInvitation,
  getBriefRevisionProposal,
  getDb,
  getJobBriefRecord,
  jobBriefVersions,
  matchDeclines,
  jobs,
  organizations,
  persons,
  saveJobBrief,
  upsertJobFitReport,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type BriefRevisionProposalPayload,
  JOB_POSTING_VERSION,
  type JobPosting,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./job-brief";

/**
 * With a real database (ADR-0056), the brief-revision decisions are
 * the screen's two route verbs (the employer MCP carries the same pair):
 * approval composes the CHECKED items from the
 * STORED payload through the choke transaction (version + snapshot + lint +
 * atomic re-judgment enqueue; a partial selection's composition is
 * `packages/db`'s job-brief-revision-proposals tests), dismissal decides the
 * row, and every refusal
 * — zero selection, moved brief, drifted lexicon, decided/invisible
 * proposal — answers typed and writes nothing.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let jobId: string;
let inviterId: string;

const posting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding SRE",
  description: "Build the marketplace.",
  hiringOrganization: { name: "Hiring Company" },
} as JobPosting;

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  jobId = first(
    await t.db.insert(jobs).values({ organizationId, title: posting.title, posting }).returning(),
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

async function staffSession(): Promise<{ cookie: string }> {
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
  return { cookie: cookieOf(signedIn.headers) };
}

async function runForm(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, context, params } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;

const context = () => ({ organizationId });

const REF_A = "0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01";
const REF_B = "1b7a4c58-2f6e-4d19-b0a4-3c9e57d2af02";

const BRIEF = {
  meetCriteria: "Meet candidates who can explain design decisions.",
  declineCriteria: "Decline candidates with only contract development experience.",
};

function payloadOf(items?: BriefRevisionProposalPayload["items"]): BriefRevisionProposalPayload {
  return {
    items: items ?? [
      {
        id: "meet_add-1",
        kind: "meet_add",
        currentText: null,
        proposedText: "Meet candidates who have operated SaaS products.",
        rationale: "Repeated declines cite insufficient operations experience.",
        evidenceRefs: [REF_A, REF_B],
      },
      {
        id: "decline_rephrase-1",
        kind: "decline_rephrase",
        currentText: "Decline candidates with only contract development experience.",
        proposedText:
          "Ask candidates with only contract development experience about interest in our product.",
        rationale: "Former contractors always receive declines without follow-up questions.",
        evidenceRefs: [REF_A, REF_B],
      },
    ],
  };
}

async function seedPendingProposal(items?: BriefRevisionProposalPayload["items"]): Promise<string> {
  const { version } = await saveJobBrief(getDb(), context(), { jobId, brief: BRIEF });
  const proposal = await createPendingBriefRevisionProposal(getDb(), context(), {
    jobId,
    briefVersion: version,
    payload: payloadOf(items),
    inputDigest: "digest-1",
    modelId: "test-model",
    generatedAt: new Date(),
  });
  return proposal.id;
}

function decisionForm(actionName: string, proposalId: string, itemIds: string[]): FormData {
  const form = new FormData();
  form.set("_action", actionName);
  form.set("proposalId", proposalId);
  for (const itemId of itemIds) form.append("itemIds", itemId);
  return form;
}

async function enqueuedTasks(): Promise<string[]> {
  const rows = await t.db.execute(sql`SELECT j.task_identifier FROM graphile_worker.jobs j`);
  return (rows.rows as Array<{ task_identifier: string }>).map((row) => row.task_identifier);
}

describe("_action=approve-brief-revision", () => {
  it("composes the checked items into a new version and enqueues the re-judgment atomically", async () => {
    const { cookie } = await staffSession();
    const proposalId = await seedPendingProposal();

    const result = await runForm(
      cookie,
      decisionForm("approve-brief-revision", proposalId, ["meet_add-1", "decline_rephrase-1"]),
    );
    expect(result).toEqual({ ok: true, revisionVersion: 2 });

    const record = await getJobBriefRecord(getDb(), context(), jobId);
    expect(record?.version).toBe(2);
    expect(record?.brief.meetCriteria).toBe(
      "Meet candidates who can explain design decisions.\n\nMeet candidates who have operated SaaS products.",
    );
    expect(record?.brief.declineCriteria).toBe(
      "Ask candidates with only contract development experience about interest in our product.",
    );
    const decided = await getBriefRevisionProposal(getDb(), context(), jobId);
    expect(decided?.status).toBe("approved");
    expect(await enqueuedTasks()).toContain("agent:job_fit_rejudge");
  });

  it("zero selection is a 400 before the choke; unknown/decided proposals map to one invalid answer", async () => {
    const { cookie } = await staffSession();
    const proposalId = await seedPendingProposal();

    const empty = await runForm(cookie, decisionForm("approve-brief-revision", proposalId, []));
    expect(statusOf(empty)).toBe(400);

    const unknown = await runForm(
      cookie,
      decisionForm("approve-brief-revision", randomUUID(), ["meet_add-1"]),
    );
    expect(statusOf(unknown)).toBe(400);

    await runForm(cookie, decisionForm("dismiss-brief-revision", proposalId, []));
    const decided = await runForm(
      cookie,
      decisionForm("approve-brief-revision", proposalId, ["meet_add-1"]),
    );
    expect(statusOf(decided)).toBe(400);
    expect((await getJobBriefRecord(getDb(), context(), jobId))?.version).toBe(1);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });

  it("brief_moved: a manual edit ahead of the approval refuses 409 with the rebuild note, zero writes", async () => {
    const { cookie } = await staffSession();
    const proposalId = await seedPendingProposal();
    await saveJobBrief(getDb(), context(), {
      jobId,
      brief: { ...BRIEF, meetCriteria: "Manually revised meeting criteria." },
    });

    const result = await runForm(
      cookie,
      decisionForm("approve-brief-revision", proposalId, ["meet_add-1"]),
    );
    expect(statusOf(result)).toBe(409);
    expect(dataOf(result)).toEqual({
      error: "The brief was updated, so the next scan will rebuild this proposal.",
    });
    expect((await getBriefRevisionProposal(getDb(), context(), jobId))?.status).toBe("pending");
    expect((await getJobBriefRecord(getDb(), context(), jobId))?.version).toBe(2);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });

  it("a lexicon drifted after generation refuses with the stable ADR-0146 template — proposal stays pending, zero writes", async () => {
    const { cookie } = await staffSession();
    const proposalId = await seedPendingProposal([
      {
        id: "meet_add-1",
        kind: "meet_add",
        currentText: null,
        proposedText: "国籍不問で会う。",
        rationale: "Based on recurring decline reasons.",
        evidenceRefs: [REF_A, REF_B],
      },
    ]);

    const result = await runForm(
      cookie,
      decisionForm("approve-brief-revision", proposalId, ["meet_add-1"]),
    );
    expect(statusOf(result)).toBe(400);
    const body = dataOf(result) as { error: string };
    // The warning quotes the author's text, which can itself contain punctuation.
    expect(body.error).toContain("criteria that must not be used");
    expect(body.error).toContain("国籍");
    expect((await getBriefRevisionProposal(getDb(), context(), jobId))?.status).toBe("pending");
    expect((await getJobBriefRecord(getDb(), context(), jobId))?.version).toBe(1);
    expect(await t.db.select().from(jobBriefVersions)).toHaveLength(1);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });
});

describe("_action=dismiss-brief-revision", () => {
  it("decides the pending row once; a second dismissal answers invalid", async () => {
    const { cookie } = await staffSession();
    const proposalId = await seedPendingProposal();

    const dismissed = await runForm(cookie, decisionForm("dismiss-brief-revision", proposalId, []));
    expect(dismissed).toEqual({ ok: true });
    const record = await getBriefRevisionProposal(getDb(), context(), jobId);
    expect(record?.status).toBe("dismissed");
    expect(record?.decidedAt).not.toBeNull();

    const again = await runForm(cookie, decisionForm("dismiss-brief-revision", proposalId, []));
    expect(statusOf(again)).toBe(400);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });

  it("a garbage proposal id answers invalid without touching anything", async () => {
    const { cookie } = await staffSession();
    await seedPendingProposal();
    const result = await runForm(cookie, decisionForm("dismiss-brief-revision", "garbage", []));
    expect(statusOf(result)).toBe(400);
    expect((await getBriefRevisionProposal(getDb(), context(), jobId))?.status).toBe("pending");
  });
});

async function runLoader(cookie: string): Promise<Awaited<ReturnType<typeof loader>>> {
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof loader>> | undefined;
  await i18nextMiddleware({ request, context, params: { jobId } } as never, async () => {
    result = (await loader({ request, context, params: { jobId } } as unknown as Parameters<
      typeof loader
    >[0])) as Awaited<ReturnType<typeof loader>>;
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

describe("proposal panel loader data", () => {
  it("returns null revision without pending proposals for both panel and room", async () => {
    const { cookie } = await staffSession();
    await saveJobBrief(getDb(), context(), { jobId, brief: BRIEF });
    expect((await runLoader(cookie)).revision).toBeNull();
  });

  it("loads pending changes, resolved evidence, missing references and impact distribution", async () => {
    const { cookie } = await staffSession();
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Candidate",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
        })
        .returning(),
    );
    const otherId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Other Candidate",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Other Candidate" } },
        })
        .returning(),
    ).id;
    const recent = new Date();
    const older = new Date(recent.getTime() - 86_400_000);
    // The oldest row has the lowest ID. The evaluation wins the tie with the newer decline.
    const oldId = "10000000-0000-4000-8000-000000000001";
    const evaluationId = "20000000-0000-4000-8000-000000000002";
    const newId = "30000000-0000-4000-8000-000000000003";
    await t.db.insert(matchDeclines).values([
      {
        id: oldId,
        organizationId,
        personId: person.id,
        jobId,
        kind: "requirements_unmet",
        note: "Lacks operations experience",
        createdAt: older,
      },
      {
        id: newId,
        organizationId,
        personId: otherId,
        jobId,
        kind: "requirements_unmet",
        note: "No production deployments",
        createdAt: recent,
      },
    ]);
    await t.db.insert(candidateEvaluations).values({
      id: evaluationId,
      organizationId,
      personId: person.id,
      grade: "B",
      note: "Superficial design explanation",
      createdAt: older,
      updatedAt: recent,
    });
    const payload = payloadOf();
    const [meet, decline] = payload.items;
    if (!meet || !decline) throw new Error("Expected two proposed changes");
    meet.evidenceRefs = [oldId, REF_A, newId, evaluationId];
    decline.evidenceRefs = [newId, oldId];
    payload.items.push({
      id: "question_add-1",
      kind: "question_add",
      currentText: null,
      proposedText: "Which services did you operate?",
      rationale: "Ask about production experience.",
      evidenceRefs: [REF_A, REF_B],
    });
    await upsertJobFitReport(getDb(), context(), {
      jobId,
      personId: person.id,
      payload: {
        briefVersion: 1,
        profileVersion: null,
        disclosureLevel: "full",
        judgments: [{ criterionId: "meet-1", verdict: "unknown", evidence: null }],
        reading: "even",
      },
      inputDigest: "fit-digest",
      modelId: "test-model",
      generatedAt: new Date(),
    });
    await seedPendingProposal(payload.items);
    const { revision } = await runLoader(cookie);
    expect(revision).not.toBeNull();
    expect(revision?.briefMoved).toBe(false);
    expect(revision?.impact).toEqual({ total: 1, positive: 0, even: 1, weak: 0 });
    expect(revision?.items[0]?.kind).toBe("meet_add");
    const oldDecline = {
      id: oldId,
      source: "decline",
      label: "requirements_unmet",
      note: "Lacks operations experience",
      date: older.toISOString().slice(0, 10),
    };
    const evaluation = {
      id: evaluationId,
      source: "evaluation",
      label: "B",
      note: "Superficial design explanation",
      date: recent.toISOString().slice(0, 10),
    };
    const newDecline = {
      id: newId,
      source: "decline",
      label: "requirements_unmet",
      note: "No production deployments",
      date: recent.toISOString().slice(0, 10),
    };
    expect(revision?.items.map(({ id, evidence }) => ({ id, ...evidence }))).toEqual([
      {
        id: "meet_add-1",
        declineCount: 2,
        evaluationCount: 1,
        missingCount: 1,
        entries: [evaluation, newDecline, oldDecline],
      },
      {
        id: "decline_rephrase-1",
        declineCount: 2,
        evaluationCount: 0,
        missingCount: 0,
        entries: [newDecline, oldDecline],
      },
      { id: "question_add-1", declineCount: 0, evaluationCount: 0, missingCount: 2, entries: [] },
    ]);
    const shown = JSON.stringify(revision);
    expect(shown).not.toContain(REF_A);
    expect(shown).not.toContain(REF_B);
    const stored = await getBriefRevisionProposal(t.db, { organizationId }, jobId);
    expect(stored?.payload.items.map((item) => item.evidenceRefs)).toEqual([
      [oldId, REF_A, newId, evaluationId],
      [newId, oldId],
      [REF_A, REF_B],
    ]);
  });

  it("sets briefMoved after a manual revision and clears the revision after resolution", async () => {
    const { cookie } = await staffSession();
    const proposalId = await seedPendingProposal();
    await saveJobBrief(getDb(), context(), {
      jobId,
      brief: { ...BRIEF, meetCriteria: "Manually revised meeting criteria." },
    });
    expect((await runLoader(cookie)).revision?.briefMoved).toBe(true);

    await runForm(cookie, decisionForm("dismiss-brief-revision", proposalId, []));
    expect((await runLoader(cookie)).revision).toBeNull();
  });
});
